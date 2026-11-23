/**
 * Ferramenta de arquivos da automação local (Stage C04).
 *
 * Fronteira de segurança (nesta ordem, sempre):
 *   1. `resolveGuardedPath(destino, undefined, kind)` — NUNCA se aceita uma
 *      NarrowPolicy vinda de payload; a política é apenas a do proprietário.
 *   2. Rejeição explícita de `..`, links simbólicos, hardlinks e entradas
 *      especiais (lstat no caminho ORIGINAL e novamente no canônico).
 *   3. `context.authorize(caminhoCanonico, action)` antes de QUALQUER mutação.
 *   4. Revalidação imediata do destino logo antes do uso (TOCTOU).
 *
 * `preview()` é estritamente somente-leitura: nunca cria, move ou apaga nada.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Dirent, Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
    MAX_ACTION_ITEMS,
    MAX_RESOURCES_IN_PREVIEW,
    actionMetadata,
    type AutomationAction,
    type FilesDeleteAction,
    type FilesPathAction,
    type FilesTransferAction,
} from "../automation-contracts.ts";
import {
    outcomeError,
    type AutomationTool,
    type ToolContext,
    type ToolOutcome,
    type ToolPreviewData,
} from "../tool-context.ts";
import { resolveGuardedPath } from "../../local-files.ts";

type PathKind = "file" | "dir";
type OperationKind = "mkdir" | "copy" | "move" | "delete";
type ApplyStatus = "done" | "skipped";

interface EntryInfo {
    path: string;
    size: number;
}

interface Operation {
    kind: OperationKind;
    /**-presente em copy/move/delete */
    source?: string;
    /** destino (ou arquivo a excluir), sempre canônico */
    target: string;
    /** recursos que precisam de authorize() antes desta mutação */
    authorizations: string[];
    /** item reprovado ainda no planejamento (link/hardlink/caminho instável) */
    invalid?: boolean;
}

interface Plan {
    checkResource: string;
    operations: Operation[];
    resources: string[];
    itemCount: number;
    summary: string;
    effects: string[];
    result: Record<string, number | string>;
    /** itens que já falharam no planejamento (link/hardlink/fora de escopo) */
    preFailures: number;
}

const HASH_CHUNK_BYTES = 1024 * 1024;
const COPY_CHUNK_BYTES = 256 * 1024;
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".cache", "coverage"]);

/* -------------------------------------------------------------------------- */
/* Falhas internas                                                             */
/* -------------------------------------------------------------------------- */

function fail(code: string, message: string): never {
    const error = new Error(message) as Error & { code?: string };
    error.code = code;
    throw error;
}

function failureCode(error: unknown): string | undefined {
    if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
}

/* -------------------------------------------------------------------------- */
/* Validação de caminho                                                        */
/* -------------------------------------------------------------------------- */

function expandTarget(raw: string): string {
    if (raw === "~") return os.homedir();
    if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
    return path.resolve(raw);
}

/** Travessia é rejeitada no texto recebido, antes mesmo da política de pastas. */
function hasTraversal(raw: string): boolean {
    return raw.split(/[\\/]/).includes("..");
}

function requireGuarded(raw: string, kind: PathKind): string {
    if (hasTraversal(raw)) fail("invalid_action", "Caminho com travessia de pasta não é permitido.");
    const resolved = resolveGuardedPath(raw, undefined, kind);
    if (!resolved.ok) fail("permission_denied", resolved.error);
    // Se o canônico diverge do texto expandido, algum componente era link —
    // fecha a janela mesmo quando o link está num pai, não na folha.
    if (resolved.path !== expandTarget(raw)) fail("invalid_action", "O caminho mudou durante a validação.");
    return resolved.path;
}

async function lstatMaybe(target: string): Promise<Stats | undefined> {
    try {
        return await fsp.lstat(target);
    } catch {
        return undefined;
    }
}

async function safeFile(canonical: string): Promise<Stats | undefined> {
    const stat = await lstatMaybe(canonical);
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return undefined;
    return stat;
}

async function safeDir(canonical: string): Promise<boolean> {
    const stat = await lstatMaybe(canonical);
    return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
}

/** Revalida um ARQUIVO no momento do uso: link, hardlink, troca ou sumiço. */
async function revalidateFile(raw: string): Promise<string> {
    const before = await lstatMaybe(expandTarget(raw));
    if (!before || before.isSymbolicLink() || before.nlink !== 1 || !before.isFile()) {
        fail("invalid_action", "Arquivo indisponível, link simbólico ou hardlink.");
    }
    const canonical = requireGuarded(raw, "file");
    const after = await safeFile(canonical);
    if (!after) fail("invalid_action", "O arquivo mudou durante a validação.");
    return canonical;
}

/** Revalida uma PASTA no momento do uso. `mustExist=false` vale para criação. */
async function revalidateDir(raw: string, mustExist: boolean): Promise<string> {
    const before = await lstatMaybe(expandTarget(raw));
    if (before?.isSymbolicLink()) fail("invalid_action", "Pasta é link simbólico.");
    const canonical = requireGuarded(raw, "dir");
    const after = await lstatMaybe(canonical);
    if (after?.isSymbolicLink()) fail("invalid_action", "A pasta mudou durante a validação.");
    if (mustExist && (!after || !after.isDirectory())) fail("invalid_action", "A pasta informada não existe.");
    if (!mustExist && after && !after.isDirectory()) fail("invalid_action", "O destino já existe e não é uma pasta.");
    return canonical;
}

function isInside(child: string, root: string): boolean {
    const rel = path.relative(root, child);
    return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
}

function unique(items: string[]): string[] {
    return [...new Set(items)];
}

function limited<T>(items: T[]): T[] {
    return items.slice(0, MAX_RESOURCES_IN_PREVIEW);
}

/* -------------------------------------------------------------------------- */
/* Varredura, padrões e hashing                                                */
/* -------------------------------------------------------------------------- */

function patternRegExp(pattern?: string): RegExp | undefined {
    if (!pattern) return undefined;
    // Aceita regex (convenção legada) e glob simples (* e ?) — nunca eval.
    const globLike = /[*?]/.test(pattern) && !/[\\()[\]{}^$|]/.test(pattern);
    const source = globLike
        ? pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
        : pattern;
    try {
        return new RegExp(source);
    } catch {
        return fail("invalid_action", "Padrão de busca inválido.");
    }
}

async function collectEntries(
    root: string,
    options: { recursive: boolean; limit: number; signal: AbortSignal; pattern?: RegExp; includeDirs?: boolean },
): Promise<EntryInfo[]> {
    const out: EntryInfo[] = [];
    const cap = Math.max(1, Math.min(options.limit, MAX_ACTION_ITEMS));
    const queue: string[] = [root];

    while (queue.length > 0 && out.length < cap) {
        if (options.signal.aborted) break;
        const dir = queue.shift() as string;
        let entries: Dirent[];
        try {
            entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
            continue; // pasta sem permissão/removida — ignora, não derruba a varredura
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (out.length >= cap || options.signal.aborted) break;
            if (entry.isSymbolicLink()) continue; // nunca entra nem devolve symlink
            const raw = path.join(dir, entry.name);
            const guarded = requireGuardedOrSkip(raw, entry.isDirectory() ? "dir" : "file");
            if (!guarded) continue;
            const canonical = guarded;
            if (!isInside(canonical, root)) continue;
            if (entry.isDirectory()) {
                if (IGNORED_DIRS.has(entry.name)) continue;
                if (options.includeDirs && (!options.pattern || options.pattern.test(entry.name))) {
                    out.push({ path: canonical, size: 0 });
                }
                if (options.recursive && await safeDir(canonical)) queue.push(canonical);
                continue;
            }
            if (!entry.isFile()) continue; // fifo/socket/dispositivo nunca são candidatos
            const stat = await safeFile(canonical);
            if (!stat) continue;
            if (options.pattern && !options.pattern.test(entry.name)) continue;
            out.push({ path: canonical, size: stat.size });
        }
    }
    return out;
}

/** Variante tolerante usada pela varredura: entradas protegidas apenas são ignoradas. */
function requireGuardedOrSkip(raw: string, kind: PathKind): string | undefined {
    if (hasTraversal(raw)) return undefined;
    const result = resolveGuardedPath(raw, undefined, kind);
    if (!result.ok || result.path !== expandTarget(raw)) return undefined;
    return result.path;
}

/** SHA-256 em blocos de 1 MiB: arquivos grandes nunca cabem inteiros na memória. */
async function hashFile(canonical: string): Promise<string | undefined> {
    if (!await safeFile(canonical)) return undefined;
    let handle: FileHandle | undefined;
    try {
        handle = await fsp.open(canonical, "r");
        const hash = crypto.createHash("sha256");
        const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
        for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            hash.update(buffer.subarray(0, bytesRead));
        }
        await handle.close();
        handle = undefined;
        if (!await safeFile(canonical)) return undefined; // trocado durante a leitura
        return hash.digest("hex");
    } catch {
        return undefined;
    } finally {
        if (handle) {
            try { await handle.close(); } catch { /* best effort */ }
        }
    }
}

interface DuplicateGroup {
    hash: string;
    count: number;
    size: number;
    paths: string[];
}

async function findDuplicates(root: string, signal: AbortSignal, limit: number): Promise<{ groups: DuplicateGroup[]; scanned: number }> {
    const entries = await collectEntries(root, { recursive: true, limit, signal });
    const buckets = new Map<string, DuplicateGroup>();
    for (const entry of entries) {
        if (signal.aborted) break;
        const hash = await hashFile(entry.path);
        if (!hash) continue;
        const group = buckets.get(hash) ?? { hash, count: 0, size: entry.size, paths: [] };
        group.count += 1;
        group.paths.push(entry.path);
        buckets.set(hash, group);
    }
    return {
        groups: [...buckets.values()].filter((group) => group.count > 1),
        scanned: entries.length,
    };
}

/* -------------------------------------------------------------------------- */
/* Organização                                                                 */
/* -------------------------------------------------------------------------- */

function extensionBucket(filePath: string): string {
    const extension = path.extname(filePath).slice(1).toLowerCase();
    return /^[a-z0-9_-]{1,16}$/.test(extension) ? extension : "sem_extensao";
}

function typeBucket(filePath: string): string {
    const extension = path.extname(filePath).toLowerCase();
    const groups: Array<[string, string[]]> = [
        ["imagens", [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".heic"]],
        ["videos", [".mp4", ".mkv", ".mov", ".avi", ".webm"]],
        ["audio", [".mp3", ".wav", ".ogg", ".flac", ".m4a"]],
        ["documentos", [".pdf", ".doc", ".docx", ".odt", ".txt", ".md", ".rtf"]],
        ["planilhas", [".xls", ".xlsx", ".ods", ".csv"]],
        ["apresentacoes", [".ppt", ".pptx", ".odp"]],
        ["compactados", [".zip", ".rar", ".7z", ".tar", ".gz"]],
        ["codigo", [".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rs", ".java", ".c", ".cpp", ".html", ".css", ".json"]],
    ];
    for (const [name, extensions] of groups) {
        if (extensions.includes(extension)) return name;
    }
    return "outros";
}

function bucketFor(filePath: string, stat: Stats, criterion: NonNullable<FilesTransferAction["criterion"]>): string {
    if (criterion === "year") return String(stat.mtime.getFullYear());
    if (criterion === "year-month") {
        const year = stat.mtime.getFullYear();
        const month = String(stat.mtime.getMonth() + 1).padStart(2, "0");
        return `${year}-${month}`;
    }
    if (criterion === "type") return typeBucket(filePath);
    return extensionBucket(filePath);
}

/* -------------------------------------------------------------------------- */
/* Destino de transferência                                                    */
/* -------------------------------------------------------------------------- */

async function planTarget(rawSource: string, rawTarget: string): Promise<string> {
    const sourceStat = await lstatMaybe(expandTarget(rawSource));
    const targetStat = await lstatMaybe(expandTarget(rawTarget));
    if (targetStat?.isSymbolicLink()) fail("invalid_action", "O destino é um link simbólico.");
    if (sourceStat?.isSymbolicLink()) fail("invalid_action", "A origem é um link simbólico.");
    const effective = targetStat?.isDirectory()
        ? path.join(rawTarget, path.basename(expandTarget(rawSource)))
        : rawTarget;
    return requireGuarded(effective, "file");
}

function authorizationsFor(...paths: Array<string | undefined>): string[] {
    const all: string[] = [];
    for (const item of paths) {
        if (!item) continue;
        all.push(item);
        const parent = path.dirname(item);
        if (!all.includes(parent)) all.push(parent);
    }
    return unique(all);
}

/* -------------------------------------------------------------------------- */
/* Planejamento (usado por preview e reutilizado por execute)                  */
/* -------------------------------------------------------------------------- */

async function buildPlan(action: AutomationAction, context: ToolContext): Promise<Plan> {
    const effects = actionMetadata(action).effects;

    switch (action.kind) {
        case "files.list":
        case "files.search":
        case "files.inventory":
        case "files.duplicates": {
            const pathAction: FilesPathAction = action;
            const root = await revalidateDir(pathAction.path, true);
            const pattern = patternRegExp(pathAction.pattern);
            const limit = pathAction.limit ?? MAX_ACTION_ITEMS;
            const recursive = action.kind === "files.inventory" || action.kind === "files.duplicates"
                ? (pathAction.recursive ?? true)
                : (pathAction.recursive ?? false);

            if (action.kind === "files.duplicates") {
                const { groups, scanned } = await findDuplicates(root, context.signal, limit);
                const duplicatePaths = unique(groups.flatMap((group) => group.paths));
                return {
                    checkResource: root,
                    operations: [],
                    resources: limited(duplicatePaths),
                    itemCount: groups.length,
                    summary: `Encontrei ${groups.length} grupo(s) de duplicatas em ${duplicatePaths.length} arquivo(s) de ${scanned} examinados. Nenhum arquivo será excluído automaticamente.`,
                    effects: [...effects, "Apenas leitura e SHA-256 em blocos; nenhuma exclusão automática."],
                    result: { grupos: groups.length, arquivosDuplicados: duplicatePaths.length, arquivosExaminados: scanned },
                    preFailures: 0,
                };
            }

            const entries = await collectEntries(root, {
                recursive,
                limit,
                signal: context.signal,
                pattern,
                includeDirs: action.kind === "files.list",
            });
            const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
            const resources = entries.map((entry) => entry.path);
            const label = action.kind === "files.list" ? "Listagem"
                : action.kind === "files.search" ? "Busca" : "Inventário";
            const suffix = action.kind === "files.inventory" ? ` (${bytes} bytes no total)` : "";
            return {
                checkResource: root,
                operations: [],
                resources: limited(resources),
                itemCount: entries.length,
                summary: `${label}: ${entries.length} item(ns) encontrado(s)${suffix}.`,
                effects,
                result: { itens: entries.length, bytes },
                preFailures: 0,
            };
        }

        case "files.mkdir": {
            const canonical = await revalidateDir(action.path, false);
            const already = await safeDir(canonical);
            return {
                checkResource: canonical,
                operations: already ? [] : [{ kind: "mkdir", target: canonical, authorizations: authorizationsFor(canonical) }],
                resources: [canonical],
                itemCount: 1,
                summary: already ? "A pasta já existe; nada será criado." : "Criar 1 pasta dentro da área autorizada.",
                effects,
                result: { planejados: 1 },
                preFailures: 0,
            };
        }

        case "files.copy":
        case "files.move":
        case "files.rename": {
            const transfer: FilesTransferAction = action;
            let source: string | undefined;
            try {
                source = await revalidateFile(transfer.source);
            } catch {
                // Item inseguro: vira falha de item na execução, não aborta os demais.
            }
            let target: string;
            let targetOk = true;
            try {
                target = await planTarget(transfer.source, transfer.target);
            } catch {
                target = expandTarget(transfer.target);
                targetOk = false;
            }
            const kind: OperationKind = action.kind === "files.copy" ? "copy" : "move";
            const verb = action.kind === "files.copy" ? "Copiar" : action.kind === "files.move" ? "Mover" : "Renomear";
            const checkResource = source ?? expandTarget(transfer.source);
            const invalid = !source || !targetOk;
            return {
                checkResource,
                operations: [{ kind, source, target, invalid, authorizations: authorizationsFor(checkResource, target) }],
                resources: limited(unique([checkResource, target])),
                itemCount: 1,
                summary: `${verb} 1 arquivo dentro da área autorizada.`,
                effects,
                result: { planejados: 1 },
                preFailures: 0,
            };
        }

        case "files.organize": {
            const transfer: FilesTransferAction = action;
            const source = await revalidateDir(transfer.source, true);
            const targetRoot = await revalidateDir(transfer.target, false);
            const criterion = transfer.criterion ?? "extension";
            const entries = await collectEntries(source, { recursive: true, limit: MAX_ACTION_ITEMS, signal: context.signal });
            const operations: Operation[] = [];
            if (!await safeDir(targetRoot)) {
                operations.push({ kind: "mkdir", target: targetRoot, authorizations: authorizationsFor(targetRoot) });
            }
            for (const entry of entries) {
                if (context.signal.aborted) break;
                if (isInside(entry.path, targetRoot)) continue; // nunca reprocessa o próprio destino
                const stat = await safeFile(entry.path);
                if (!stat) continue;
                const bucket = bucketFor(entry.path, stat, criterion);
                const bucketDir = path.join(targetRoot, bucket);
                const destination = path.join(bucketDir, path.basename(entry.path));
                operations.push({
                    kind: "move",
                    source: entry.path,
                    target: destination,
                    authorizations: authorizationsFor(entry.path, bucketDir, destination),
                });
            }
            return {
                checkResource: source,
                operations,
                resources: limited(unique([source, targetRoot, ...operations.flatMap((op) => [op.source, op.target])].filter((x): x is string => Boolean(x)))),
                itemCount: operations.length,
                summary: `Organizar ${operations.length} operação(ões) por ${criterion} dentro da área autorizada.`,
                effects,
                result: { planejados: operations.length },
                preFailures: 0,
            };
        }

        case "files.delete": {
            const deleteAction: FilesDeleteAction = action;
            if (deleteAction.confirmed !== true) fail("invalid_action", "Exclusão exige confirmação.");
            const paths = deleteAction.paths.slice(0, MAX_ACTION_ITEMS);
            const operations: Operation[] = [];
            const canonicalPaths: string[] = [];
            let preFailures = 0;
            for (const raw of paths) {
                if (context.signal.aborted) break;
                const canonical = hasTraversal(raw) ? undefined : await revalidateFile(raw).catch(() => undefined);
                if (!canonical) {
                    preFailures += 1; // item inseguro: falha parcial, sem abortar os demais
                    continue;
                }
                canonicalPaths.push(canonical);
                operations.push({ kind: "delete", target: canonical, authorizations: authorizationsFor(canonical) });
            }
            const root = canonicalPaths.length > 0 ? path.dirname(canonicalPaths[0]) : expandTarget(paths[0] ?? ".");
            return {
                checkResource: root,
                operations,
                resources: limited(canonicalPaths),
                itemCount: paths.length,
                summary: `Excluir ${operations.length} arquivo(s) confirmado(s). Pastas nunca são excluídas.`,
                effects,
                result: { planejados: paths.length },
                preFailures,
            };
        }

        default:
            return fail("invalid_action", "Ação não suportada pela ferramenta de arquivos.");
    }
}

/* -------------------------------------------------------------------------- */
/* Mutação                                                                     */
/* -------------------------------------------------------------------------- */

async function writeCopy(source: string, target: string, overwrite: boolean): Promise<void> {
    const input = await fsp.open(source, "r");
    let output: FileHandle | undefined;
    try {
        //wx + 0600 por padrão: nunca cria um arquivo com permissão herdada nem
        // sobrescreve um destino existente sem overwrite explícito.
        output = await fsp.open(target, overwrite ? "w" : "wx", 0o600);
        const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
        for (;;) {
            const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            await output.write(buffer, 0, bytesRead, null);
        }
    } finally {
        await input.close().catch(() => undefined);
        if (output) await output.close().catch(() => undefined);
    }
}

async function applyOperation(operation: Operation, action: AutomationAction): Promise<ApplyStatus> {
    if (operation.invalid) fail("invalid_action", "Item reprovado pela validação de segurança.");
    const overwrite = "overwrite" in action && action.overwrite === true;

    switch (operation.kind) {
        case "mkdir": {
            const canonical = await revalidateDir(operation.target, false);
            if (await safeDir(canonical)) return "skipped";
            await fsp.mkdir(canonical, { recursive: true });
            return "done";
        }
        case "copy": {
            if (!operation.source) fail("invalid_action", "Origem ausente na cópia.");
            const source = await revalidateFile(operation.source);
            const target = await revalidateFileOrNewTarget(operation.target);
            if (await lstatMaybe(target) && !overwrite) return "skipped";
            await fsp.mkdir(path.dirname(target), { recursive: true });
            await writeCopy(source, target, overwrite);
            return "done";
        }
        case "move": {
            if (!operation.source) fail("invalid_action", "Origem ausente na movimentação.");
            const source = await revalidateFile(operation.source);
            const target = await revalidateFileOrNewTarget(operation.target);
            if (await lstatMaybe(target) && !overwrite) return "skipped";
            const targetStat = await lstatMaybe(target);
            if (overwrite && targetStat?.isFile()) await fsp.unlink(target);
            await fsp.mkdir(path.dirname(target), { recursive: true });
            // rename é atômico na mesma raiz e nunca segue o link no destino
            // (links já foram rejeitados na validação acima).
            await fsp.rename(source, target);
            return "done";
        }
        case "delete": {
            const canonical = await revalidateFile(operation.target);
            await fsp.unlink(canonical); // somente arquivo regular, nunca diretório
            return "done";
        }
        default:
            return fail("invalid_action", "Operação desconhecida.");
    }
}

/** Destino ainda pode não existir; se existir, precisa ser arquivo regular sem link. */
async function revalidateFileOrNewTarget(raw: string): Promise<string> {
    const before = await lstatMaybe(expandTarget(raw));
    if (before?.isSymbolicLink()) fail("invalid_action", "O destino é um link simbólico.");
    const canonical = requireGuarded(raw, "file");
    if (before && (!before.isFile() || before.nlink !== 1)) fail("invalid_action", "O destino não é um arquivo regular.");
    return canonical;
}

/* -------------------------------------------------------------------------- */
/* Ferramenta exportada                                                        */
/* -------------------------------------------------------------------------- */

async function preview(action: AutomationAction, context: ToolContext): Promise<ToolPreviewData> {
    try {
        const plan = await buildPlan(action, context);
        return {
            checkResource: plan.checkResource,
            resources: plan.resources,
            itemCount: plan.itemCount,
            effects: plan.effects,
            summary: context.signal.aborted ? "Prévia cancelada; nada foi alterado." : plan.summary,
            risk: actionMetadata(action).risk,
        };
    } catch (error) {
        if (context.signal.aborted) {
            return {
                checkResource: "",
                resources: [],
                itemCount: 0,
                effects: [],
                summary: "Prévia cancelada; nada foi alterado.",
            };
        }
        return fail(failureCode(error) ?? "invalid_action", error instanceof Error ? error.message : "Prévia inválida.");
    }
}

async function execute(action: AutomationAction, context: ToolContext): Promise<ToolOutcome> {
    if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.");

    try {
        const plan = await buildPlan(action, context);
        const resources = plan.resources;

        // Mesmo para leitura a política central tem a palavra final sobre o recurso raiz.
        const rootAuth = context.authorize(plan.checkResource, action);
        if (!rootAuth.ok) return outcomeError("permission_denied", "Acesso negado pela política.", resources);

        if (action.kind === "files.copy" || action.kind === "files.move"
            || action.kind === "files.rename" || action.kind === "files.organize") {
            if (action.dryRun === true) {
                return {
                    ok: true,
                    result: { ...plan.result, simulado: true },
                    resources,
                    itemCount: plan.itemCount,
                    effects: plan.effects,
                    summary: `Simulação: ${plan.summary}`,
                };
            }
        }

        if (plan.operations.length === 0) {
            if (plan.preFailures > 0) {
                return outcomeError("partial_failure", "Nenhum item era seguro para esta operação.", resources);
            }
            return {
                ok: true,
                result: plan.result,
                resources,
                itemCount: plan.itemCount,
                effects: plan.effects,
                summary: plan.summary,
            };
        }

        let criados = 0;
        let copiados = 0;
        let movidos = 0;
        let excluidos = 0;
        let ignorados = 0;
        let falhas = plan.preFailures;
        let negados = 0;
        let activityCount = 0;
        const activity = (message: string): void => {
            // No máximo três frases curtas e factuais — nunca paths ou raciocínio.
            if (activityCount >= 3 || !context.onActivity) return;
            activityCount += 1;
            context.onActivity(message);
        };
        activity("Iniciando operação de arquivos.");

        for (const operation of plan.operations) {
            if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.", resources);

            let allowed = true;
            for (const resource of operation.authorizations) {
                if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.", resources);
                const auth = context.authorize(resource, action);
                if (!auth.ok) {
                    allowed = false;
                    break;
                }
            }
            if (!allowed) {
                negados += 1;
                falhas += 1;
                continue;
            }

            try {
                const status = await applyOperation(operation, action);
                if (status === "skipped") {
                    ignorados += 1;
                    continue;
                }
                if (operation.kind === "mkdir") criados += 1;
                else if (operation.kind === "copy") copiados += 1;
                else if (operation.kind === "move") movidos += 1;
                else if (operation.kind === "delete") excluidos += 1;
            } catch (error) {
                falhas += 1;
                if (failureCode(error) === "cancelled") return outcomeError("cancelled", "Operação cancelada.", resources);
            }
        }

        if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.", resources);

        const sucessos = criados + copiados + movidos + excluidos;
        if (sucessos === 0) {
            if (negados > 0) return outcomeError("permission_denied", "Nenhuma operação foi autorizada.", resources);
            return outcomeError("partial_failure", "Nenhuma operação pôde ser concluída com segurança.", resources);
        }
        if (falhas > 0) activity(`${falhas} item(ns) não pôde ser concluído.`);
        activity("Operação de arquivos concluída.");

        return {
            ok: true,
            result: { criados, copiados, movidos, excluidos, ignorados, falhas },
            resources,
            itemCount: plan.itemCount,
            effects: plan.effects,
            summary: plan.summary,
            partial: falhas > 0 || ignorados > 0,
        };
    } catch (error) {
        if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.");
        const code = failureCode(error) ?? "invalid_action";
        if (code === "permission_denied") return outcomeError("permission_denied", "Caminho negado pela política de arquivos.");
        return outcomeError(code, error instanceof Error ? error.message : "Falha ao processar arquivos.");
    }
}

export const filesTool: AutomationTool = { preview, execute };
