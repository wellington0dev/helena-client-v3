import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { config } from "./config.ts";
import { checkPathAccess } from "./local-api/path-policy.ts";
import { IncrementalTextReader } from "./execution/incremental-reader.ts";

/**
 * Porta de cli/src/exec/shell.ts#runCommand (que por sua vez veio de
 * backend/src/helpers/shell.ts) — sem `emitActivity`. A classificação de comando seguro
 * (allowlist/confirmação) é do backend, não daqui — este módulo só executa o que já foi aprovado.
 *
 * Windows: roda via PowerShell (powershell.exe), não o cmd.exe que exec() usaria por default.
 *
 * stdout/stderr vão pra ARQUIVO temporário, não pra um pipe (`exec`/`execFile` usavam pipe) — dois
 * bugs reais pegos ao vivo com um comando que sobe processo em segundo plano (`comando &`):
 *
 * 1. O processo em segundo plano herda o MESMO stdout/stderr. Um PIPE só sinaliza EOF quando TODO
 *    processo que o segura fecha — nunca, nesse caso. `exec`/`execFile` travavam até o timeout.
 * 2. Mesmo resolvendo via evento `exit`, o processo em segundo plano ainda segura o OUTRO lado do
 *    pipe; toda escrita vira EPIPE/SIGPIPE dele. ARQUIVO não tem esse problema.
 *
 * C02: leitura incremental por offset (sem duplicação de chunk) e cancelamento real por
 * `AbortSignal` — matar o processo (e sua árvore no Windows) em vez de tratar timeout/race como
 * prova de interrupção.
 */

const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_CHARS = 20_000;
/** Teto de LEITURA do arquivo — bem maior que MAX_OUTPUT_CHARS (só o teto de EXIBIÇÃO). */
const MAX_READ_BYTES = 10 * 1024 * 1024;

function truncate(text: string): string {
    return text.length > MAX_OUTPUT_CHARS ? text.slice(0, MAX_OUTPUT_CHARS) + `\n... (saída truncada, ${text.length - MAX_OUTPUT_CHARS} caracteres a mais)` : text;
}

/** Resolve "~" pro home do usuário — cross-platform via os.homedir(). */
export function expandHome(cwd: string | undefined): string | undefined {
    if (!cwd) return cwd;
    if (cwd === "~") return os.homedir();
    const match = /^~[/\\](.*)$/.exec(cwd);
    if (match) return path.join(os.homedir(), match[1]!);
    return cwd;
}

/** Lê no máximo MAX_READ_BYTES do arquivo — "" se o arquivo não existir/não puder ser lido. */
function readCapped(filePath: string): string {
    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, "r");
        const size = fs.fstatSync(fd).size;
        const buffer = Buffer.alloc(Math.min(size, MAX_READ_BYTES));
        fs.readSync(fd, buffer, 0, buffer.length, 0);
        return buffer.toString("utf8");
    } catch {
        return "";
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* já fechado */ }
        }
    }
}

function cleanupFile(filePath: string): void {
    try { fs.unlinkSync(filePath); } catch { /* fd aberto em segundo plano ou já removido */ }
}

export function runCommand(command: string, cwd?: string, timeoutMs: number = TIMEOUT_MS): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return runCommandInternal(command, cwd, timeoutMs);
}

/** Chunk incremental: `offset` é a posição final no arquivo, nunca conteúdo acumulado. */
export interface StreamChunk {
    text: string;
    offset: number;
}

export interface StreamCallbacks {
    onStdoutChunk?: (chunk: StreamChunk) => void;
    onStderrChunk?: (chunk: StreamChunk) => void;
}

function abortError(): Error {
    const error = new Error("Operação cancelada.");
    error.name = "AbortError";
    return error;
}

/** Mata o processo e, no Windows, a árvore inteira (PowerShell costuma deixar filhos órfãos). */
function terminateProcess(child: ReturnType<typeof spawn>): void {
    const pid = child.pid;
    if (!pid) return;
    if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.on("error", () => { try { child.kill(); } catch { /* já morto */ } });
        return;
    }
    try {
        // `detached: true` no spawn POSIX torna o filho líder de grupo; matar -pid alcança netos.
        process.kill(-pid, "SIGTERM");
    } catch {
        try { child.kill("SIGTERM"); } catch { /* já morto */ }
    }
}

/** Versão interna que aceita callbacks de streaming e um sinal de cancelamento real. */
export function runCommandInternal(
    command: string,
    cwd?: string,
    timeoutMs: number = TIMEOUT_MS,
    callbacks?: StreamCallbacks,
    signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
    const spawnOpts = { cwd: expandHome(cwd), detached: process.platform !== "win32" };

    if (signal?.aborted) return Promise.reject(abortError());

    // Diretório de trabalho numa pasta protegida é recusado. Não é política do COMANDO (shell não
    // dá pra checar de forma confiável) — só impede o atalho óbvio de "rodar dentro" dela.
    if (spawnOpts.cwd !== undefined) {
        const check = checkPathAccess(path.resolve(spawnOpts.cwd), { allowedDirs: config.allowedDirs, deniedPaths: config.deniedPaths, extraDeniedDirs: [path.resolve(config.whatsappAuthDir)] });
        if (!check.ok) return Promise.resolve({ stdout: "", stderr: `Acesso negado ao diretório de trabalho: ${check.reason}.`, code: null });
    }

    if (spawnOpts.cwd !== undefined && !fs.existsSync(spawnOpts.cwd)) {
        try {
            fs.mkdirSync(spawnOpts.cwd, { recursive: true });
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            return Promise.resolve({ stdout: "", stderr: `Diretório "${spawnOpts.cwd}" não existe e não foi possível criá-lo: ${reason}`, code: null });
        }
    }

    const tmpBase = path.join(os.tmpdir(), `helena-shell-${randomUUID()}`);
    const stdoutPath = `${tmpBase}.out`;
    const stderrPath = `${tmpBase}.err`;
    const stdoutFd = fs.openSync(stdoutPath, "w");
    const stderrFd = fs.openSync(stderrPath, "w");
    const stdoutReader = new IncrementalTextReader();
    const stderrReader = new IncrementalTextReader();

    return new Promise((resolve, reject) => {
        const child =
            process.platform === "win32"
                ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { ...spawnOpts, stdio: ["ignore", stdoutFd, stderrFd] })
                : spawn(command, { ...spawnOpts, shell: true, stdio: ["ignore", stdoutFd, stderrFd] });

        let systemError = "";
        let settled = false;
        let cancelled = false;

        const timer = setTimeout(() => {
            systemError = `comando excedeu o tempo limite (${timeoutMs / 1000}s)`;
            terminateProcess(child);
        }, timeoutMs);

        const onAbort = () => {
            if (settled || cancelled) return;
            cancelled = true;
            terminateProcess(child);
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        const emitChunk = (reader: IncrementalTextReader, file: string, emit?: (chunk: StreamChunk) => void) => {
            const { text, offset } = reader.read(file);
            if (text && emit) emit({ text, offset });
        };

        const streamInterval = callbacks ? setInterval(() => {
            emitChunk(stdoutReader, stdoutPath, callbacks.onStdoutChunk);
            emitChunk(stderrReader, stderrPath, callbacks.onStderrChunk);
        }, 200) : null;

        function finish(code: number | null): void {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (streamInterval) clearInterval(streamInterval);

            // Fecha NOSSOS fds — um processo em segundo plano que ainda os segura continua
            // escrevendo num arquivo de verdade, nunca quebra por EPIPE só porque paramos de olhar.
            for (const fd of [stdoutFd, stderrFd]) {
                try { fs.closeSync(fd); } catch { /* já fechado */ }
            }

            // Última leitura: offset + flush garante que nenhum byte final seja repetido/perdido.
            if (callbacks) {
                emitChunk(stdoutReader, stdoutPath, callbacks.onStdoutChunk);
                emitChunk(stderrReader, stderrPath, callbacks.onStderrChunk);
                const stdoutTail = stdoutReader.flush();
                const stderrTail = stderrReader.flush();
                if (stdoutTail) callbacks.onStdoutChunk?.({ text: stdoutTail, offset: stdoutReader.currentOffset });
                if (stderrTail) callbacks.onStderrChunk?.({ text: stderrTail, offset: stderrReader.currentOffset });
            }

            const stdout = readCapped(stdoutPath);
            const stderr = readCapped(stderrPath);
            cleanupFile(stdoutPath);
            cleanupFile(stderrPath);

            if (cancelled) {
                reject(abortError());
                return;
            }
            resolve({
                stdout: truncate(stdout),
                stderr: truncate(systemError ? [stderr, `[erro de sistema] ${systemError}`].filter(Boolean).join("\n") : stderr),
                code: systemError && code === null ? 1 : code,
            });
        }

        child.on("exit", (code) => finish(code));
        child.on("error", (err) => {
            systemError = err.message;
            finish(null);
        });
    });
}
