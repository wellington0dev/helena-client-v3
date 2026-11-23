import { spawn, type ChildProcess } from "node:child_process";
import type { NamedShellCommand } from "../automation-policy.ts";
import type { AutomationAction, ShellAction } from "../automation-contracts.ts";
import { outcomeError, type AutomationTool, type ToolContext, type ToolOutcome, type ToolPreviewData } from "../tool-context.ts";
import { expandHome } from "../../local-shell.ts";
import { redact } from "../../telemetry.ts";

/**
 * Executor de shell para automações — SOMENTE comandos NOMEADOS na política local.
 *
 * Um SKILL.md é dado/instrução: nunca concede argv nem descreve efeitos. O argv vem
 * de `setShellCommandResolver` (injetado pelo runtime a partir do manifesto da
 * política do proprietário); a permissão vem de `context.authorize(commandKey, action)`.
 * Nunca existe string de comando interpretada: `spawn(argv[0], [...], { shell:false })`.
 * `local-shell.ts#runCommandInternal` NÃO é usado aqui de propósito — ele roda com
 * `shell:true` e aceita comando livre, superfície proibida nesta fronteira.
 */

const MAX_OUTPUT_CHARS = 20_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const TRUNCATION_MARKER = "\n... (saída truncada)";
const COMMAND_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
/** argv[0] nunca pode ser interpretado por um shell — nem que um dia alguém troque `shell:false`. */
const SHELL_METACHARS_RE = /[;|&$`\r\n]/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

type ShellCommandResolver = (key: string) => NamedShellCommand | undefined;
let commandResolver: ShellCommandResolver | undefined;

/** Injeção do runtime: resolve uma chave nomeada ao argv/descrição vindos da política local. */
export function setShellCommandResolver(fn: ShellCommandResolver): void {
    commandResolver = fn;
}

function resolveCommand(key: string): NamedShellCommand | undefined {
    const command = commandResolver?.(key);
    if (!command || command.key !== key) return undefined;
    return command;
}

function isShellAction(action: AutomationAction): action is ShellAction {
    return action.kind === "shell.run";
}

/** `preview` não devolve ToolOutcome; o código público viaja na propriedade `code` do erro. */
function previewFailure(code: string, message: string): never {
    const error = new Error(message) as Error & { code: string };
    error.name = "AutomationPreviewError";
    error.code = code;
    throw error;
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function safeArgv(argv: unknown): argv is string[] {
    return Array.isArray(argv) && argv.length > 0 && argv.length <= 16
        && argv.every((arg) => typeof arg === "string" && arg.length > 0 && arg.length <= 256 && !CONTROL_CHARS_RE.test(arg));
}

/**
 * Defesa em profundidade para `action.args`: com `shell:false` um `;`/`$()` é literal,
 * mas um programa que interpreta seus próprios argumentos poderia transformá-lo em
 * script. Argumentos com metacaracteres de shell são recusados antes do spawn.
 */
function safeExtraArgs(args: string[] | undefined): boolean {
    return args === undefined || (Array.isArray(args) && args.length <= 16
        && args.every((arg) => typeof arg === "string" && arg.length > 0 && arg.length <= 256
            && !CONTROL_CHARS_RE.test(arg) && !SHELL_METACHARS_RE.test(arg)));
}

function descriptionOf(command: NamedShellCommand): string {
    return command.description.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
}

function capped(text: string, truncated: boolean): string {
    if (!truncated) return text;
    return text.slice(0, Math.max(0, MAX_OUTPUT_CHARS - TRUNCATION_MARKER.length)) + TRUNCATION_MARKER;
}

/** Mata o processo e o GRUPO no POSIX (spawn detached torna o filho líder de grupo). */
function terminate(child: ChildProcess): void {
    const pid = child.pid;
    if (!pid) {
        try { child.kill("SIGTERM"); } catch { /* já encerrado */ }
        return;
    }
    if (process.platform === "win32") {
        try { child.kill(); } catch { /* já encerrado */ }
        return;
    }
    try {
        process.kill(-pid, "SIGTERM");
    } catch {
        try { child.kill("SIGTERM"); } catch { /* já encerrado */ }
    }
}

function runNamedCommand(
    command: NamedShellCommand,
    args: string[],
    cwd: string | undefined,
    timeoutMs: number,
    signal: AbortSignal,
): Promise<ToolOutcome> {
    const argv = command.argv as string[]; // validado pelo chamador
    const resource = command.key;

    return new Promise((resolve) => {
        let child: ChildProcess;
        try {
            child = spawn(argv[0]!, [...argv.slice(1), ...args], {
                shell: false,
                cwd: expandHome(cwd),
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "pipe"],
            });
        } catch (err) {
            resolve(outcomeError("unavailable", `Falha ao iniciar comando: ${redact(errorText(err))}`, [resource]));
            return;
        }

        let stdout = "";
        let stderr = "";
        let stdoutTruncated = false;
        let stderrTruncated = false;
        let settled = false;
        let timedOut = false;
        let cancelled = false;
        let systemError = "";

        const capture = (stream: "stdout" | "stderr", chunk: Buffer | string): void => {
            const text = String(chunk);
            if (stream === "stdout") {
                if (stdout.length < MAX_OUTPUT_CHARS) stdout = (stdout + text).slice(0, MAX_OUTPUT_CHARS);
                if (stdout.length >= MAX_OUTPUT_CHARS) stdoutTruncated = true;
            } else {
                if (stderr.length < MAX_OUTPUT_CHARS) stderr = (stderr + text).slice(0, MAX_OUTPUT_CHARS);
                if (stderr.length >= MAX_OUTPUT_CHARS) stderrTruncated = true;
            }
        };
        child.stdout?.on("data", (chunk: Buffer | string) => capture("stdout", chunk));
        child.stderr?.on("data", (chunk: Buffer | string) => capture("stderr", chunk));

        const timer = setTimeout(() => {
            timedOut = true;
            terminate(child);
        }, timeoutMs);

        const onAbort = (): void => {
            if (settled || cancelled) return;
            cancelled = true;
            terminate(child);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        // Fecha a janela entre a checagem em execute() e o registro do listener.
        if (signal.aborted) onAbort();

        child.once("error", (err) => {
            systemError = errorText(err);
            terminate(child);
        });
        // `close` (não `exit`) garante que os pipes já foram drenados.
        child.once("close", (code) => finish(code));

        function finish(exitCode: number | null): void {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);

            const result = {
                stdout: redact(capped(stdout, stdoutTruncated)),
                stderr: redact(capped(stderr, stderrTruncated)),
                exitCode,
            };
            if (cancelled) {
                resolve({ ...outcomeError("cancelled", "Operação cancelada.", [resource]), result });
                return;
            }
            if (timedOut) {
                resolve({ ...outcomeError("timeout", `Comando excedeu o tempo limite (${timeoutMs}ms).`, [resource]), result });
                return;
            }
            if (systemError) {
                resolve({ ...outcomeError("unavailable", `Falha ao executar comando: ${redact(systemError)}`, [resource]), result });
                return;
            }
            resolve({
                ok: true,
                result,
                resources: [resource],
                itemCount: 1,
                effects: ["Executa comando nomeado autorizado."],
                summary: `Comando nomeado "${resource}" concluído (código ${exitCode}).`,
            });
        }
    });
}

export const shellTool: AutomationTool = {
    async preview(action, _context): Promise<ToolPreviewData> {
        if (!isShellAction(action)) previewFailure("invalid_action", "Esta ferramenta aceita apenas shell.run.");
        const key = action.commandKey;
        if (!COMMAND_KEY_RE.test(key)) previewFailure("invalid_action", "Chave de comando inválida.");
        const command = resolveCommand(key);
        if (!command) previewFailure("permission_denied", "Comando nomeado não disponível nesta máquina.");

        return {
            checkResource: key,
            resources: [key],
            itemCount: 1,
            effects: ["Executa comando nomeado autorizado."],
            // Descrição do MANIFESTO da política — nunca de SKILL.md.
            summary: `Executar comando nomeado "${key}": ${descriptionOf(command)}.`,
            risk: "high",
        };
    },

    async execute(action, context: ToolContext): Promise<ToolOutcome> {
        if (!isShellAction(action)) return outcomeError("invalid_action", "Esta ferramenta aceita apenas shell.run.");
        const key = action.commandKey;
        if (!COMMAND_KEY_RE.test(key)) return outcomeError("invalid_action", "Chave de comando inválida.");

        // Revalidação imediatamente antes de qualquer efeito.
        const auth = context.authorize(key, action);
        if (!auth.ok) return outcomeError(auth.code, auth.message, [key]);

        const command = resolveCommand(key);
        if (!command) return outcomeError("permission_denied", "Comando nomeado não disponível nesta máquina.", [key]);
        if (!safeArgv(command.argv)) return outcomeError("permission_denied", "Comando nomeado inválido na política local.", [key]);
        if (SHELL_METACHARS_RE.test(command.argv[0]!)) {
            return outcomeError("permission_denied", "Executável do comando contém caracteres não permitidos.", [key]);
        }
        if (!safeExtraArgs(action.args)) {
            return outcomeError("permission_denied", "Argumentos com caracteres não permitidos.", [key]);
        }
        if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.", [key]);

        context.onActivity?.(`Executando comando autorizado: ${key}.`);
        const outcome = await runNamedCommand(
            command,
            action.args ?? [],
            action.cwd ?? command.cwd,
            action.timeoutMs ?? command.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            context.signal,
        );
        context.onActivity?.(outcome.ok ? "Comando concluído." : "Comando interrompido.");
        return outcome;
    },
};
