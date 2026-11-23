import fs from "fs";
import path from "path";
import os from "node:os";
import { config } from "./config.ts";
import { checkPathAccess, realResolve, type PathPolicy } from "./local-api/path-policy.ts";
import { expandHome } from "./local-shell.ts";

/**
 * Capacidades `list_files`/`read_file`/`search_files`/`write_file`/`grep`/`glob` — Fase 0
 * do plano de agentes de dev (backend-v2 `docs/agent-team-architecture.md`
 * §1.2). Mesmo protocolo genérico de `exec`/`exec-result` que `shell` já
 * usa (`agent-protocol.ts` não amarra `capability` a um valor fixo) — só
 * capabilities e payloads novos, nenhuma mensagem nova.
 *
 * Edição estruturada por linha (não heredoc via shell) — evita reabrir a
 * superfície de "string de comando interpretada" que `shell.ts` já aceita
 * conscientemente só pra comando de terminal de verdade.
 */

const IGNORED_DIR_NAMES = new Set(["node_modules", ".git", "dist", "build", ".next", ".cache", "coverage"]);
/** Arquivo de código nunca deveria passar disso — evita carregar um binário gigante na memória sem querer. */
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_PLAN_DOWNLOAD_BYTES = 25 * 1024 * 1024;
/** Teto de resultados de busca — evita devolver uma lista gigante (ou nunca terminar de escanear um projeto enorme). */
const MAX_SEARCH_RESULTS = 500;
/** Teto de resultados do grep — evita output explosivo. */
const MAX_GREP_RESULTS = 1000;

function resolvePath(target: string): string {
    return expandHome(target) ?? target;
}

/** Política de acesso (allowedDirs/deniedPaths + arquivos sensíveis) — ver local-api/path-policy.ts. */
function policy(allowAllDirs = false): PathPolicy {
    return { allowedDirs: allowAllDirs ? [] : config.allowedDirs, deniedPaths: config.deniedPaths, extraDeniedDirs: [path.resolve(config.whatsappAuthDir)] };
}

/**
 * Política EXTRA mandada pelo backend quando quem pede é um CONTATO (regra de atendimento, 2026-09-24). Só RESTRINGE
 * — a política base do dono (config.json) continua valendo por cima. Atenção: aqui `allowedDirs` vazio NEGA tudo
 * (na política base, vazio = sem restrição; herdar esse sentido faria "restringir" virar "liberar").
 */
export interface NarrowPolicy {
    allowedDirs: string[];
    allowedFiles?: string[];
    deniedPaths: string[];
    /** Interno do client; jamais aceito diretamente de um argumento do modelo. */
    allowAllDirs?: boolean;
    /** Tipos de arquivo liberados (sem ponto, minúsculo). Vale pra arquivo, não pra pasta. */
    allowedExtensions?: string[];
}

function extensionOk(target: string, narrow: NarrowPolicy): boolean {
    if (!narrow.allowedExtensions?.length) return true;
    const ext = path.extname(target).slice(1).toLowerCase();
    return !!ext && narrow.allowedExtensions.map((e) => e.toLowerCase().replace(/^\./, "")).includes(ext);
}

type GuardedPath = { ok: true; path: string } | { ok: false; error: string };

/**
 * Valida o caminho e devolve o CAMINHO CANÔNICO (realResolve, links já
 * resolvidos) — não o `resolvePath()` original. Antes, `guard()` só devolvia
 * um erro e as operações abriam `resolvePath(target)` (que apenas expande
 * `~`), então o que era checado não era necessariamente o que era aberto:
 * um link simbólico trocado entre a checagem e o `readFileSync` furava a
 * política. Aqui a operação usa SEMPRE o caminho validado, e revalidamos
 * logo antes do uso para fechar a janela TOCTOU.
 */
/**
 * C04: exportação aditiva da mesma validação usada pelas capabilities legadas.
 * Automações passam SOMENTE a política local do proprietário aqui — nunca uma
 * `NarrowPolicy` vinda de payload remoto (`allowAllDirs` continua interno).
 */
export function resolveGuardedPath(target: string, narrow?: NarrowPolicy, kind: "file" | "dir" = "dir"): GuardedPath {
    return guardPath(target, narrow, kind);
}

function guardPath(target: string, narrow?: NarrowPolicy, kind: "file" | "dir" = "dir"): GuardedPath {
    const base = checkPathAccess(target, policy(narrow?.allowAllDirs));
    if (!base.ok) return { ok: false, error: `Acesso negado: ${base.reason}.` };
    let resolved = base.resolved;
    if (narrow) {
        if (narrow.allowAllDirs) {
            // allowAllDirs só libera pastas; a base ainda barra arquivos sensíveis (checkPathAccess acima).
        } else {
            const exactFile = kind === "file" && (narrow.allowedFiles ?? []).some((file) => realResolve(file) === resolved);
            if (!exactFile && narrow.allowedDirs.length === 0) return { ok: false, error: "Acesso negado: nenhuma pasta liberada para esta conversa." };
            const extra = checkPathAccess(resolved, { allowedDirs: exactFile ? [] : narrow.allowedDirs, deniedPaths: narrow.deniedPaths });
            if (!extra.ok) return { ok: false, error: `Acesso negado: ${extra.reason}.` };
            resolved = extra.resolved;
        }
        // A extensão é avaliada no CAMINHO CANÔNICO: um link .txt para um .pdf não
        // deve herdar a extensão permissiva do nome do link.
        if (kind === "file" && !extensionOk(resolved, narrow)) return { ok: false, error: "Acesso negado: tipo de arquivo não liberado." };
    }
    // Revalidação imediata: se o alvo mudou (symlink trocado) desde a checagem,
    // NUNCA usa o caminho — falha fechada em vez de ler/escrever o novo alvo.
    if (realResolve(resolved) !== resolved) return { ok: false, error: "Acesso negado: o caminho mudou durante a validação." };
    return { ok: true, path: resolved };
}

/** Versão só-erro, para filtros onde o caminho canônico não é necessário. */
function guard(target: string, narrow?: NarrowPolicy, kind: "file" | "dir" = "dir"): string | undefined {
    const result = guardPath(target, narrow, kind);
    return result.ok ? undefined : result.error;
}

function describe(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function safeRegex(pattern: string): RegExp | undefined {
    try {
        return new RegExp(pattern);
    } catch {
        return undefined;
    }
}

function formatMb(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(1);
}

export interface FileEntry {
    name: string;
    path: string;
    isDirectory: boolean;
    size: number;
}

export interface ListFilesResult {
    files: FileEntry[];
    error?: string;
}

export interface BrowseDirectoriesResult {
    path: string;
    parentPath?: string;
    directories: { name: string; path: string }[];
    error?: string;
}

/** Navegação remota de pastas: retorna nomes de diretórios, nunca arquivos ou conteúdo. */
export function browseDirectories(dirPath: string): BrowseDirectoriesResult {
    const resolved = resolvePath(dirPath);
    const browsingPolicy: PathPolicy = {
        allowedDirs: [],
        deniedPaths: config.deniedPaths,
        extraDeniedDirs: [path.resolve(config.whatsappAuthDir)],
    };
    const access = checkPathAccess(resolved, browsingPolicy);
    if (!access.ok) return { path: resolved, directories: [], error: `Acesso negado: ${access.reason}.` };
    try {
        const directories = fs.readdirSync(access.resolved, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => ({ name: entry.name, path: path.join(access.resolved, entry.name) }))
            .filter((entry) => checkPathAccess(entry.path, browsingPolicy).ok)
            .sort((a, b) => a.name.localeCompare(b.name));
        const root = path.parse(access.resolved).root;
        return {
            path: access.resolved,
            ...(access.resolved !== root && { parentPath: path.dirname(access.resolved) }),
            directories,
        };
    } catch (err) {
        return { path: access.resolved, directories: [], error: `Não consegui listar as pastas: ${describe(err)}` };
    }
}

export function machineFileRoots(): string[] {
    if (process.platform !== "win32") return [path.parse(os.homedir()).root];
    return Array.from({ length: 26 }, (_, index) => `${String.fromCharCode(65 + index)}:\\`)
        .filter((root) => fs.existsSync(root));
}

/** `pattern` é regex sobre o NOME (não glob) — mesma convenção de `namePattern` em `searchFiles`, só uma forma de casar em todo o módulo. */
export function listFiles(dirPath: string, pattern?: string, narrow?: NarrowPolicy): ListFilesResult {
    const guarded = guardPath(dirPath, narrow);
    if (!guarded.ok) return { files: [], error: guarded.error };
    const resolved = guarded.path;

    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch (err) {
        return { files: [], error: `Não consegui listar "${dirPath}": ${describe(err)}` };
    }

    const regex = pattern ? safeRegex(pattern) : undefined;
    if (pattern && !regex) return { files: [], error: `Padrão de nome inválido: "${pattern}"` };

    const files = entries
        .filter((entry) => !regex || regex.test(entry.name))
        .filter((entry) => !guard(path.join(resolved, entry.name), narrow, entry.isDirectory() ? "dir" : "file")) // não revela nem lista o que a política protege
        .map((entry) => {
            const fullPath = path.join(resolved, entry.name);
            let size = 0;
            try {
                size = fs.statSync(fullPath).size;
            } catch {
                // Arquivo pode ter sumido entre o readdir e o stat (raro, ex: link simbólico quebrado) — 0 é aceitável, nunca derruba a listagem inteira por isso.
            }
            return { name: entry.name, path: fullPath, isDirectory: entry.isDirectory(), size };
        });

    return { files };
}

export interface ReadFileResult {
    content: string;
    error?: string;
}

export function readFile(filePath: string, narrow?: NarrowPolicy): ReadFileResult {
    const guarded = guardPath(filePath, narrow, "file");
    if (!guarded.ok) return { content: "", error: guarded.error };
    const resolved = guarded.path;

    let stat: fs.Stats;
    try {
        stat = fs.statSync(resolved);
    } catch (err) {
        return { content: "", error: `Não consegui ler "${filePath}": ${describe(err)}` };
    }

    if (stat.isDirectory()) return { content: "", error: `"${filePath}" é um diretório, não um arquivo.` };
    if (stat.size > MAX_READ_BYTES) return { content: "", error: `arquivo tem ${formatMb(stat.size)} MB, limite pra leitura é ${formatMb(MAX_READ_BYTES)} MB.` };

    try {
        return { content: fs.readFileSync(resolved, "utf8") };
    } catch (err) {
        return { content: "", error: `Não consegui ler "${filePath}": ${describe(err)}` };
    }
}

export interface LocalFileInspection {
    available: boolean;
    size?: number;
    mimeType?: string;
    error?: string;
}

const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".gif": "image/gif",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".txt": "text/plain",
    ".webp": "image/webp",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

function mimeTypeFor(filePath: string): string {
    return MIME_TYPES_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/** Verifica referências locais persistidas sem ler o conteúdo do arquivo. */
export function inspectFile(filePath: string, narrow?: NarrowPolicy): LocalFileInspection {
    const guarded = guardPath(filePath, narrow, "file");
    if (!guarded.ok) return { available: false, error: guarded.error };
    const resolved = guarded.path;
    try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) return { available: false, error: "O caminho não é um arquivo." };
        return { available: true, size: stat.size, mimeType: mimeTypeFor(resolved) };
    } catch (err) {
        return { available: false, error: `Arquivo não disponível: ${describe(err)}` };
    }
}

export function inspectFiles(filePaths: string[], narrow?: NarrowPolicy): LocalFileInspection[] {
    if (filePaths.length > 200) {
        return filePaths.map(() => ({ available: false, error: "Máximo de 200 arquivos por consulta." }));
    }
    return filePaths.map((filePath) => inspectFile(filePath, narrow));
}

/** Lê bytes respeitando a política local e o limite do protocolo de transferência. */
export function downloadFile(filePath: string, narrow?: NarrowPolicy): LocalFileInspection & { base64?: string } {
    const guarded = guardPath(filePath, narrow, "file");
    if (!guarded.ok) return { available: false, error: guarded.error };
    const resolved = guarded.path;
    try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) return { available: false, error: "O caminho não é um arquivo." };
        if (stat.size > MAX_PLAN_DOWNLOAD_BYTES) {
            return { available: false, error: "O arquivo excede o limite de download de 25 MB." };
        }
        const bytes = fs.readFileSync(resolved);
        if (bytes.length > MAX_PLAN_DOWNLOAD_BYTES) {
            return { available: false, error: "O arquivo excede o limite de download de 25 MB." };
        }
        return { available: true, size: bytes.length, mimeType: mimeTypeFor(resolved), base64: bytes.toString("base64") };
    } catch (err) {
        return { available: false, error: `Não consegui baixar "${filePath}": ${describe(err)}` };
    }
}

export interface SearchFilesResult {
    paths: string[];
    error?: string;
}

function walk(dir: string, nameRegex: RegExp | undefined, contentRegex: RegExp | undefined, results: string[], narrow?: NarrowPolicy): void {
    if (results.length >= MAX_SEARCH_RESULTS) return;

    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return; // Diretório sem permissão/removido no meio da busca — ignora, não derruba a busca inteira.
    }

    for (const entry of entries) {
        if (results.length >= MAX_SEARCH_RESULTS) return;
        if (guard(path.join(dir, entry.name), narrow)) continue; // política de arquivos: nunca entra nem devolve o que é protegido

        if (entry.isDirectory()) {
            if (IGNORED_DIR_NAMES.has(entry.name)) continue;
            walk(path.join(dir, entry.name), nameRegex, contentRegex, results, narrow);
            continue;
        }

        if (nameRegex && !nameRegex.test(entry.name)) continue;

        const fullPath = path.join(dir, entry.name);
        if (contentRegex) {
            let content: string;
            try {
                content = fs.readFileSync(fullPath, "utf8");
            } catch {
                continue; // binário/sem permissão de leitura — nunca é candidato de busca por conteúdo.
            }
            if (!contentRegex.test(content)) continue;
        }

        results.push(fullPath);
    }
}

export function searchFiles(dirPath: string, namePattern?: string, contentPattern?: string, narrow?: NarrowPolicy): SearchFilesResult {
    if (!namePattern && !contentPattern) return { paths: [], error: "Informe namePattern e/ou contentPattern." };

    const nameRegex = namePattern ? safeRegex(namePattern) : undefined;
    if (namePattern && !nameRegex) return { paths: [], error: `Padrão de nome inválido: "${namePattern}"` };

    const contentRegex = contentPattern ? safeRegex(contentPattern) : undefined;
    if (contentPattern && !contentRegex) return { paths: [], error: `Padrão de conteúdo inválido: "${contentPattern}"` };

    const guarded = guardPath(dirPath, narrow);
    if (!guarded.ok) return { paths: [], error: guarded.error };
    const results: string[] = [];
    walk(guarded.path, nameRegex, contentRegex, results, narrow);
    return { paths: results };
}

export interface GrepMatch {
    file: string;
    lineNumber: number;
    line: string;
    match: string;
}

export interface GrepResult {
    matches: GrepMatch[];
    error?: string;
}

function isTextFile(filePath: string): boolean {
    try {
        const buffer = Buffer.alloc(8192);
        const fd = fs.openSync(filePath, "r");
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
        fs.closeSync(fd);
        // Check for null bytes (binary indicator)
        return !buffer.subarray(0, bytesRead).includes(0);
    } catch {
        return false;
    }
}

export function grepFiles(dirPath: string, pattern: string, filePattern?: string, narrow?: NarrowPolicy): GrepResult {
    const regex = safeRegex(pattern);
    if (!regex) return { matches: [], error: `Padrão de regex inválido: "${pattern}"` };

    const fileRegex = filePattern ? safeRegex(filePattern) : undefined;
    if (filePattern && !fileRegex) return { matches: [], error: `Padrão de arquivo inválido: "${filePattern}"` };

    // Política de arquivos (2026-09-24): antes grep NÃO passava pelo guard — `grep_files` em "~" devolvia linhas de
    // `~/.ssh/*` e `.env` sem confirmação nenhuma (grep é comando "seguro"). Raiz e cada entrada passam pelo guard.
    const guarded = guardPath(dirPath, narrow);
    if (!guarded.ok) return { matches: [], error: guarded.error };
    const root = guarded.path;

    const matches: GrepMatch[] = [];

    function walkGrep(dir: string): void {
        if (matches.length >= MAX_GREP_RESULTS) return;

        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            if (matches.length >= MAX_GREP_RESULTS) return;
            if (guard(path.join(dir, entry.name), narrow)) continue; // nunca entra nem lê o que a política protege

            if (entry.isDirectory()) {
                if (IGNORED_DIR_NAMES.has(entry.name)) continue;
                walkGrep(path.join(dir, entry.name));
                continue;
            }

            if (fileRegex && !fileRegex.test(entry.name)) continue;

            const fullPath = path.join(dir, entry.name);
            if (!isTextFile(fullPath)) continue;

            let content: string;
            try {
                content = fs.readFileSync(fullPath, "utf8");
            } catch {
                continue;
            }

            const lines = content.split("\n");
            for (let i = 0; i < lines.length && matches.length < MAX_GREP_RESULTS; i++) {
                const line = lines[i];
                let match: RegExpExecArray | null;
                // regex is guaranteed non-null here (checked at function entry)
                while ((match = regex!.exec(line)) !== null) {
                    matches.push({
                        file: fullPath,
                        lineNumber: i + 1,
                        line: line.trim(),
                        match: match[0],
                    });
                    if (!regex!.global) break;
                }
            }
        }
    }

    walkGrep(root);
    return { matches };
}

export interface GlobResult {
    paths: string[];
    error?: string;
}

export function globFiles(dirPath: string, pattern: string, narrow?: NarrowPolicy): GlobResult {
    // Convert glob pattern to regex
    const regexPattern = pattern
        .replace(/\./g, "\\.")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".");
    const regex = safeRegex(regexPattern);
    if (!regex) return { paths: [], error: `Padrão glob inválido: "${pattern}"` };

    // Mesmo furo do grep (2026-09-24): glob listava nomes dentro de pastas protegidas.
    const guarded = guardPath(dirPath, narrow);
    if (!guarded.ok) return { paths: [], error: guarded.error };
    const root = guarded.path;

    const results: string[] = [];

    function walkGlob(dir: string): void {
        if (results.length >= MAX_SEARCH_RESULTS) return;

        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            if (results.length >= MAX_SEARCH_RESULTS) return;
            if (guard(path.join(dir, entry.name), narrow)) continue;

            if (entry.isDirectory()) {
                if (IGNORED_DIR_NAMES.has(entry.name)) continue;
                walkGlob(path.join(dir, entry.name));
                continue;
            }

            const fullPath = path.join(dir, entry.name);
            // regex is guaranteed non-null here (checked at function entry)
            if (regex!.test(entry.name) || regex!.test(fullPath)) {
                results.push(fullPath);
            }
        }
    }

    walkGlob(root);
    return { paths: results };
}

/**
 * `startLine`/`endLine` são 1-indexados e sempre se referem ao arquivo
 * ORIGINAL (antes de qualquer edit deste mesmo pedido) — ver doc do tipo
 * espelhado em backend-v2 `machines.service.ts#FileEdit`. A ORDEM deste
 * array nunca importa: `writeFile` sempre aplica de baixo pra cima.
 */
export type FileEdit = { type: "add"; startLine: number; content: string } | { type: "remove"; startLine: number; endLine: number } | { type: "replace_all"; content: string };

export interface WriteFileResult {
    ok: boolean;
    bytesWritten?: number;
    error?: string;
}

function editPosition(edit: FileEdit): number {
    return edit.type === "replace_all" ? 0 : edit.startLine;
}

function writeWhole(resolvedPath: string, originalPath: string, content: string): WriteFileResult {
    try {
        // Diretório-pai pode não existir ainda (ex: criar um arquivo numa pasta nova) — mesmo tratamento do file-transfer legado.
        fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
        fs.writeFileSync(resolvedPath, content, "utf8");
        return { ok: true, bytesWritten: Buffer.byteLength(content, "utf8") };
    } catch (err) {
        return { ok: false, error: `Não consegui escrever em "${originalPath}": ${describe(err)}` };
    }
}

export function writeFile(filePath: string, edits: FileEdit[], narrow?: NarrowPolicy): WriteFileResult {
    if (edits.length === 0) return { ok: false, error: "Nenhuma edição informada." };
    const guarded = guardPath(filePath, narrow, "file");
    if (!guarded.ok) return { ok: false, error: guarded.error };
    const resolved = guarded.path;

    const replaceAll = edits.find((edit) => edit.type === "replace_all");
    if (replaceAll) {
        if (edits.length > 1) return { ok: false, error: "replace_all não pode ser combinado com outras edições." };
        return writeWhole(resolved, filePath, replaceAll.content);
    }
    let original: string;
    try {
        original = fs.readFileSync(resolved, "utf8");
    } catch (err) {
        // Arquivo pode não existir ainda — só é aceitável se todos os edits forem "add" (criando do zero); "remove" num arquivo inexistente é erro real.
        if (edits.some((edit) => edit.type === "remove")) return { ok: false, error: `Não consegui ler "${filePath}" pra aplicar as edições: ${describe(err)}` };
        original = "";
    }

    const lines = original.split("\n");
    // Ordena por posição DECRESCENTE (maior linha primeiro) — aplicar de baixo pra cima preserva os números de linha dos edits acima, que sempre se referem ao arquivo ORIGINAL.
    const ordered = [...edits].sort((a, b) => editPosition(b) - editPosition(a));

    for (const edit of ordered) {
        if (edit.type === "add") {
            const insertAt = Math.max(0, Math.min(lines.length, edit.startLine - 1));
            lines.splice(insertAt, 0, ...edit.content.split("\n"));
        } else if (edit.type === "remove") {
            const start = Math.max(0, edit.startLine - 1);
            const count = Math.max(0, edit.endLine - edit.startLine + 1);
            lines.splice(start, count);
        }
    }

    return writeWhole(resolved, filePath, lines.join("\n"));
}

/** Criação atômica e sem sobrescrever um arquivo existente. */
export function createFile(filePath: string, content: string, narrow?: NarrowPolicy): WriteFileResult {
    const guarded = guardPath(filePath, narrow, "file");
    if (!guarded.ok) return { ok: false, error: guarded.error };
    const resolved = guarded.path;
    if (Buffer.byteLength(content, "utf8") > MAX_READ_BYTES) {
        return { ok: false, error: "O conteúdo excede o limite de 2 MB." };
    }
    let fd: number | undefined;
    try {
        fd = fs.openSync(resolved, "wx", 0o600);
        fs.writeFileSync(fd, content, "utf8");
        fs.closeSync(fd);
        return { ok: true, bytesWritten: Buffer.byteLength(content, "utf8") };
    } catch (err) {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* best effort */ }
        }
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            return { ok: false, error: "O arquivo já existe; use a operação de edição para alterá-lo." };
        }
        return { ok: false, error: `Não consegui criar "${filePath}": ${describe(err)}` };
    }
}

/**
 * Gera um diff unificado (estilo git diff) entre o conteúdo original e o resultado
 * das edições — sem aplicar as edições. Útil pra preview antes de confirmar.
 */
export function previewDiff(filePath: string, edits: FileEdit[], narrow?: NarrowPolicy): { diff: string; error?: string } {
    // O diff MOSTRA o conteúdo original — sem guard, previewDiff lia qualquer arquivo protegido (2026-09-24).
    const guarded = guardPath(filePath, narrow, "file");
    if (!guarded.ok) return { diff: "", error: guarded.error };
    const resolved = guarded.path;
    const replaceAll = edits.find((edit) => edit.type === "replace_all");
    if (replaceAll) {
        if (edits.length > 1) return { diff: "", error: "replace_all não pode ser combinado com outras edições." };

        let original: string;
        try {
            original = fs.readFileSync(resolved, "utf8");
        } catch {
            original = "";
        }
        const newContent = replaceAll.content;
        return { diff: generateUnifiedDiff(original, newContent, filePath) };
    }

    let original: string;
    try {
        original = fs.readFileSync(resolved, "utf8");
    } catch (err) {
        if (edits.some((edit) => edit.type === "remove")) return { diff: "", error: `Não consegui ler "${filePath}" pra gerar diff: ${describe(err)}` };
        original = "";
    }

    const lines = original.split("\n");
    const ordered = [...edits].sort((a, b) => editPosition(b) - editPosition(a));

    for (const edit of ordered) {
        if (edit.type === "add") {
            const insertAt = Math.max(0, Math.min(lines.length, edit.startLine - 1));
            lines.splice(insertAt, 0, ...edit.content.split("\n"));
        } else if (edit.type === "remove") {
            const start = Math.max(0, edit.startLine - 1);
            const count = Math.max(0, edit.endLine - edit.startLine + 1);
            lines.splice(start, count);
        }
    }

    const newContent = lines.join("\n");
    return { diff: generateUnifiedDiff(original, newContent, filePath) };
}

/**
 * Gera diff unificado simples (estilo `diff -u`).
 */
function generateUnifiedDiff(original: string, modified: string, filePath: string): string {
    const origLines = original.split("\n");
    const modLines = modified.split("\n");
    
    // Simple LCS-based diff for small files
    const diff = computeDiff(origLines, modLines);
    
    const header = `--- a/${filePath}\n+++ b/${filePath}`;
    if (diff.length === 0) return `${header}\n`;
    
    return `${header}\n${diff.join("\n")}`;
}

/**
 * Computa diff estilo unified (simplificado, não LCS completo mas funcional).
 */
function computeDiff(orig: string[], mod: string[]): string[] {
    const result: string[] = [];
    let i = 0, j = 0;
    const context = 3;
    
    while (i < orig.length || j < mod.length) {
        if (i < orig.length && j < mod.length && orig[i] === mod[j]) {
            i++; j++;
            continue;
        }
        
        // Find next match
        let matchI = -1, matchJ = -1;
        for (let ii = i; ii < Math.min(orig.length, i + 20); ii++) {
            for (let jj = j; jj < Math.min(mod.length, j + 20); jj++) {
                if (orig[ii] === mod[jj]) {
                    matchI = ii; matchJ = jj;
                    break;
                }
            }
            if (matchI !== -1) break;
        }
        
        if (matchI === -1) {
            // No more matches, show remaining as changes
            if (i < orig.length) {
                result.push(`@@ -${i+1},${orig.length - i} +${j+1},${mod.length - j} @@`);
                for (let k = i; k < orig.length; k++) result.push(`-${orig[k]}`);
                for (let k = j; k < mod.length; k++) result.push(`+${mod[k]}`);
            }
            break;
        }
        
        const beforeOrig = matchI - i;
        const beforeMod = matchJ - j;
        const chunkStartOrig = Math.max(0, i - context);
        const chunkStartMod = Math.max(0, j - context);
        
        result.push(`@@ -${chunkStartOrig + 1},${matchI - chunkStartOrig + context} +${chunkStartMod + 1},${matchJ - chunkStartMod + context} @@`);
        
        // Context before
        for (let k = chunkStartOrig; k < i; k++) result.push(` ${orig[k]}`);
        for (let k = chunkStartMod; k < j; k++) result.push(` ${mod[k]}`);
        
        // Removed lines
        for (let k = i; k < matchI; k++) result.push(`-${orig[k]}`);
        // Added lines
        for (let k = j; k < matchJ; k++) result.push(`+${mod[k]}`);
        
        // Context after
        const afterOrig = Math.min(orig.length, matchI + context);
        const afterMod = Math.min(mod.length, matchJ + context);
        for (let k = matchI; k < afterOrig; k++) result.push(` ${orig[k]}`);
        for (let k = matchJ; k < afterMod; k++) result.push(` ${mod[k]}`);
        
        i = matchI; j = matchJ;
    }
    
    return result;
}

export interface DeleteFileResult {
    ok: boolean;
    error?: string;
}

/**
 * Capability nova, só pra `undo_last_write` (backend-v2
 * dev-team-write.tools.ts) desfazer um `write_file` que CRIOU um arquivo
 * novo (sem pré-imagem pra restaurar, a única saída é apagar) — nunca
 * exposta como tool solta pro modelo, de propósito: um `delete_file`
 * genérico dado direto ao agente de dev seria uma superfície de risco à
 * toa que ninguém pediu.
 */
export function deleteFile(filePath: string, narrow?: NarrowPolicy): DeleteFileResult {
    const guarded = guardPath(filePath, narrow, "file");
    if (!guarded.ok) return { ok: false, error: guarded.error };
    const resolved = guarded.path;
    try {
        fs.unlinkSync(resolved);
        return { ok: true };
    } catch (err) {
        return { ok: false, error: `Não consegui apagar "${filePath}": ${describe(err)}` };
    }
}
