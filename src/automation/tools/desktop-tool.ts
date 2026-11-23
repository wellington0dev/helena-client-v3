import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { actionMetadata, type AutomationAction } from "../automation-contracts.ts";
import type { NamedDesktopApp } from "../automation-policy.ts";
import { outcomeError, type AutomationTool, type ToolContext, type ToolOutcome, type ToolPreviewData } from "../tool-context.ts";
import { resolveGuardedPath } from "../../local-files.ts";
import { redact } from "../../telemetry.ts";

/**
 * Superfície de desktop para automações. Consultas são somente-leitura; aberturas
 * usam SEMPRE argv (`shell:false`) e um executável nomeado na política local.
 * Nada é instalado e nenhuma plataforma não-Linux é apresentada como suportada.
 */

export interface DesktopPlatformInfo {
    platform: string;
    session: string;
    wayland: boolean;
    x11: boolean;
    capabilities: Record<string, boolean>;
    notes: string[];
}

const APP_QUERY_RE = /^[a-z0-9_.-]{1,64}$/;
const APP_KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const EXECUTABLE_RE = /^[A-Za-z0-9_./\\-]{1,256}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SHELL_METACHARS_RE = /[;|&$`\r\n]/;
const DESKTOP_KINDS = new Set(["desktop.apps", "desktop.processes", "desktop.windows", "desktop.open_app", "desktop.open_file"]);
const WINDOWS_NOTE = "consulta de janelas requer protocolo específico; não homologado nesta etapa";
const UNSUPPORTED_NOTE = "plataforma não homologada; interfaces preparadas, sem declarar suporte";
const MAX_PROCESSES = 200;

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function hasBinary(name: string): boolean {
    const directories = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    return directories.some((directory) => existsSync(path.join(directory, name)));
}

export function desktopPlatformInfo(): DesktopPlatformInfo {
    const platform = process.platform;
    const session = process.env.XDG_SESSION_TYPE ?? "unknown";
    const wayland = Boolean(process.env.WAYLAND_DISPLAY) || session === "wayland";
    const x11 = !wayland && (Boolean(process.env.DISPLAY) || session === "x11");
    const notes: string[] = [];

    let capabilities: Record<string, boolean>;
    if (platform === "linux") {
        const windows = x11 && hasBinary("wmctrl");
        capabilities = {
            "desktop.apps": true,
            "desktop.processes": true,
            "desktop.windows": windows,
            "desktop.open_app": true,
            "desktop.open_file": true,
        };
        if (wayland) notes.push(WINDOWS_NOTE);
        if (!windows && !wayland) notes.push("wmctrl não disponível; consulta de janelas indisponível (nada é instalado)");
    } else {
        capabilities = {
            "desktop.apps": false,
            "desktop.processes": false,
            "desktop.windows": false,
            "desktop.open_app": false,
            "desktop.open_file": false,
        };
        notes.push(`${UNSUPPORTED_NOTE} (${platform})`);
    }
    return { platform, session, wayland, x11, capabilities, notes };
}

type DesktopAppResolver = (key: string) => NamedDesktopApp | undefined;
let appResolver: DesktopAppResolver | undefined;

/** Injeção do runtime: resolve appKey ao executável/descrição vindos da política local. */
export function setDesktopAppResolver(fn: DesktopAppResolver): void {
    appResolver = fn;
}

function resolveApp(key: string): NamedDesktopApp | undefined {
    if (!APP_KEY_RE.test(key)) return undefined;
    const app = appResolver?.(key);
    if (!app || app.key !== key || !EXECUTABLE_RE.test(app.executable)) return undefined;
    if (app.args !== undefined && (!Array.isArray(app.args) || app.args.length > 8
        || !app.args.every((arg) => typeof arg === "string" && arg.length <= 128
            && !CONTROL_CHARS_RE.test(arg) && !SHELL_METACHARS_RE.test(arg)))) return undefined;
    return app;
}

function previewFailure(code: string, message: string): never {
    const error = new Error(message) as Error & { code: string };
    error.name = "AutomationPreviewError";
    error.code = code;
    throw error;
}

function queryResource(kind: string): string {
    return `desktop:${kind.replace(/^desktop\./, "")}`;
}

function descriptionOf(description: string): string {
    return description.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
}

function describeQuery(kind: string, query: string | undefined): string {
    const base = kind === "desktop.apps" ? "Consultar disponibilidade de aplicativo"
        : kind === "desktop.processes" ? "Consultar processos" : "Consultar janelas";
    return query ? `${base} (filtro: ${query.slice(0, 64)}).` : `${base}.`;
}

function unsupported(resource: string, resources: string[] = [resource]): ToolOutcome {
    return {
        ...outcomeError("unavailable", `Operação não homologada nesta plataforma (${process.platform}).`, resources),
        result: { available: false, notes: [`${UNSUPPORTED_NOTE} (${process.platform})`] },
    };
}

interface FixedCommandResult {
    stdout: string;
    stderr: string;
    code: number | null;
    via?: string;
}

/** Executa um binário fixo com argv — sem shell, sem string de comando, com teto e cancelamento. */
function runFixedCommand(
    file: string,
    args: string[],
    signal: AbortSignal,
    timeoutMs = 3_000,
    onMissing?: () => Promise<FixedCommandResult>,
): Promise<FixedCommandResult> {
    return new Promise((resolve) => {
        let child: ChildProcess;
        try {
            child = spawn(file, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
        } catch (err) {
            if (onMissing) { void onMissing().then(resolve); return; }
            resolve({ stdout: "", stderr: errorText(err), code: null, via: file });
            return;
        }

        let stdout = "";
        let stderr = "";
        let settled = false;
        let systemError = "";
        const cap = 4_000;
        child.stdout?.on("data", (chunk: Buffer | string) => { stdout = (stdout + String(chunk)).slice(0, cap); });
        child.stderr?.on("data", (chunk: Buffer | string) => { stderr = (stderr + String(chunk)).slice(0, cap); });

        const timer = setTimeout(() => {
            systemError = "tempo limite";
            try { child.kill(); } catch { /* já encerrado */ }
        }, timeoutMs);
        const onAbort = (): void => { try { child.kill(); } catch { /* já encerrado */ } };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();

        child.once("error", (err) => {
            systemError = (err as NodeJS.ErrnoException).code ?? errorText(err);
        });
        child.once("close", (code) => {
            if (settled) return;
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            // `which` nem sempre existe: cai para `command -v` via /bin/sh com STRING FIXA.
            if (onMissing && code === null && /ENOENT/.test(systemError) && !signal.aborted) {
                void onMissing().then(resolve);
                return;
            }
            settled = true;
            resolve({
                stdout,
                stderr: systemError ? `${stderr} ${systemError}`.trim() : stderr,
                code,
                via: file,
            });
        });
    });
}

/**
 * Fallback para sistemas sem `which`. A query NUNCA é interpolada no script:
 * entra como parâmetro posicional `$1`, e o código do shell é literal/fixo.
 */
function commandV(query: string, signal: AbortSignal): Promise<FixedCommandResult> {
    return runFixedCommand("/bin/sh", ["-c", 'command -v "$1"', "sh", query], signal).then((result) => ({ ...result, via: "command -v" }));
}

function listProcesses(query: string | undefined): { available: boolean; processes: Array<{ pid: number; name: string }>; count: number; truncated: boolean; note?: string } {
    let pids: number[];
    try {
        pids = readdirSync("/proc")
            .filter((entry) => /^\d+$/.test(entry))
            .map(Number)
            // O próprio processo vai primeiro: num host com centenas de pids o teto
            // de 200 leituras não pode esconder a execução que está consultando.
            .sort((a, b) => (a === process.pid ? -1 : b === process.pid ? 1 : a - b))
            .slice(0, MAX_PROCESSES);
    } catch {
        return { available: false, processes: [], count: 0, truncated: false, note: "Não foi possível consultar /proc." };
    }

    const processes: Array<{ pid: number; name: string }> = [];
    for (const pid of pids) {
        try {
            // SOMENTE comm: cmdline pode conter segredos e nunca é lida/devolvida.
            const name = readFileSync(`/proc/${pid}/comm`, "utf8").trim().slice(0, 64);
            if (!name || (query && !name.toLowerCase().includes(query.toLowerCase()))) continue;
            processes.push({ pid, name });
        } catch {
            continue; // processo terminou durante a consulta
        }
    }
    return { available: true, processes, count: processes.length, truncated: pids.length === MAX_PROCESSES };
}

async function queryWindows(signal: AbortSignal): Promise<{ available: boolean; windows: Array<{ id: string; title: string }>; notes: string[] } | undefined> {
    const info = desktopPlatformInfo();
    if (info.wayland) return { available: false, windows: [], notes: [WINDOWS_NOTE] };
    if (!info.x11) return { available: false, windows: [], notes: ["sem sessão X11 detectada; nada é instalado"] };
    if (!hasBinary("wmctrl")) return { available: false, windows: [], notes: ["wmctrl não disponível; nada é instalado"] };

    const result = await runFixedCommand("wmctrl", ["-l"], signal);
    if (signal.aborted) return undefined;
    const windows = result.stdout.split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 100)
        .map((line) => {
            const match = /^(\S+)\s+-?\d+\s+(.*)$/.exec(line);
            return {
                id: redact((match?.[1] ?? line).slice(0, 64)),
                title: redact((match?.[2] ?? "").slice(0, 200)),
            };
        });
    return { available: true, windows, notes: [] };
}

/** Nunca watchdog de entrega: `requested` é só o spawn, `confirmed` permanece false. */
function spawnDetached(file: string, args: string[]): boolean {
    try {
        const child = spawn(file, args, { shell: false, detached: true, stdio: "ignore" });
        // spawn assíncrono pode emitir 'error' depois do retorno — sem handler viraria crash.
        child.once("error", () => { /* falha silenciosa: nunca afirmar entrega visual */ });
        child.unref();
        return true;
    } catch {
        return false;
    }
}

export const desktopTool: AutomationTool = {
    async preview(action, _context): Promise<ToolPreviewData> {
        if (!DESKTOP_KINDS.has(action.kind)) previewFailure("invalid_action", "Ação não suportada por esta ferramenta.");
        const meta = actionMetadata(action);
        let checkResource: string;
        let resources: string[];
        let summary: string;

        switch (action.kind) {
            case "desktop.apps":
            case "desktop.processes":
            case "desktop.windows": {
                checkResource = queryResource(action.kind);
                resources = [checkResource];
                summary = describeQuery(action.kind, action.query);
                break;
            }
            case "desktop.open_app": {
                const key = action.appKey;
                if (!key || !APP_KEY_RE.test(key)) previewFailure("invalid_action", "appKey inválido.");
                const app = resolveApp(key);
                if (!app) previewFailure("permission_denied", "Aplicativo nomeado não disponível nesta máquina.");
                checkResource = key;
                resources = [key];
                summary = `Abrir aplicativo autorizado "${key}": ${descriptionOf(app.description)}.`;
                break;
            }
            case "desktop.open_file": {
                const guarded = resolveGuardedPath(action.path ?? "", undefined, "file");
                if (!guarded.ok) previewFailure("permission_denied", guarded.error);
                checkResource = guarded.path;
                resources = [checkResource];
                let withApp = "";
                if (action.appKey) {
                    const key = action.appKey;
                    if (!APP_KEY_RE.test(key)) previewFailure("invalid_action", "appKey inválido.");
                    const app = resolveApp(key);
                    if (!app) previewFailure("permission_denied", "Aplicativo nomeado não disponível nesta máquina.");
                    resources.push(key);
                    withApp = ` com o aplicativo autorizado "${key}"`;
                }
                summary = `Abrir arquivo${withApp}: ${guarded.path}.`;
                break;
            }
            default:
                previewFailure("invalid_action", "Ação não suportada por esta ferramenta.");
        }
        return {
            checkResource,
            resources,
            itemCount: 1,
            effects: meta.effects,
            summary: summary.slice(0, 512),
            risk: meta.risk,
        };
    },

    async execute(action, context: ToolContext): Promise<ToolOutcome> {
        if (!DESKTOP_KINDS.has(action.kind)) return outcomeError("invalid_action", "Ação não suportada por esta ferramenta.");
        if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.");
        const meta = actionMetadata(action);

        // O recurso da abertura de arquivo é o CAMINHO CANÔNICO — validado antes de autorizar.
        let canonical: string | undefined;
        let resource: string | undefined;
        if (action.kind === "desktop.open_file") {
            const guarded = resolveGuardedPath(action.path ?? "", undefined, "file");
            if (!guarded.ok) return outcomeError("permission_denied", guarded.error);
            canonical = guarded.path;
            resource = canonical;
        } else if (action.kind === "desktop.open_app") {
            resource = action.appKey;
        } else {
            resource = queryResource(action.kind);
        }
        if (!resource) return outcomeError("invalid_action", "Recurso inválido.");

        const auth = context.authorize(resource, action);
        if (!auth.ok) return outcomeError(auth.code, auth.message, [resource]);

        // Validação da query AntES de qualquer checagem de plataforma (recusa explícita).
        if (action.kind === "desktop.apps") {
            const query = action.query;
            if (!query || !APP_QUERY_RE.test(query)) {
                return outcomeError("invalid_action", "Consulta de aplicativo inválida.", [resource]);
            }
        }

        let app: NamedDesktopApp | undefined;
        if (action.kind === "desktop.open_app") {
            app = resolveApp(action.appKey ?? "");
            if (!app) return outcomeError("permission_denied", "Aplicativo nomeado não disponível nesta máquina.", [resource]);
        }

        let fileApp: NamedDesktopApp | undefined;
        let fileResources = [resource];
        if (action.kind === "desktop.open_file" && action.appKey) {
            const key = action.appKey;
            if (!APP_KEY_RE.test(key)) return outcomeError("invalid_action", "appKey inválido.", [resource]);
            const appAuth = context.authorize(key, action);
            if (!appAuth.ok) return outcomeError(appAuth.code, appAuth.message, [resource, key]);
            fileApp = resolveApp(key);
            if (!fileApp) return outcomeError("permission_denied", "Aplicativo nomeado não disponível nesta máquina.", [resource, key]);
            fileResources.push(key);
        }

        const isOpen = action.kind === "desktop.open_app" || action.kind === "desktop.open_file";
        context.onActivity?.(isOpen ? "Solicitando abertura." : "Consultando desktop.");
        const outcome = await dispatch(action, context, canonical, app, fileApp, resource, fileResources, meta.effects);
        context.onActivity?.(outcome.ok
            ? (isOpen ? "Abertura solicitada." : "Consulta concluída.")
            : "Operação não concluída.");
        return outcome;
    },
};

async function queryApps(query: string, signal: AbortSignal) {
    const result = await runFixedCommand("which", [query], signal, 3_000, () => commandV(query, signal));
    if (signal.aborted) return undefined;
    const found = result.stdout.split("\n").map((line) => line.trim()).filter(Boolean)[0];
    return {
        available: true,
        query,
        method: result.via ?? "which",
        apps: found ? [{ name: query, path: redact(found.slice(0, 512)) }] : [],
        ...(found ? {} : { note: "Aplicativo não encontrado no PATH." }),
    };
}

/** Fase de execução separada apenas para manter `execute` legível. */
async function dispatch(
    action: AutomationAction,
    context: ToolContext,
    canonical: string | undefined,
    app: NamedDesktopApp | undefined,
    fileApp: NamedDesktopApp | undefined,
    resource: string,
    resources: string[],
    effects: string[],
): Promise<ToolOutcome> {
    switch (action.kind) {
        case "desktop.apps": {
            if (process.platform !== "linux") return unsupported(resource, resources);
            const result = await queryApps(action.query!, context.signal);
            if (!result) return outcomeError("cancelled", "Operação cancelada.", resources);
            return { ok: true, result, resources, itemCount: 1, effects, summary: "Consulta de aplicativos concluída." };
        }
        case "desktop.processes": {
            if (process.platform !== "linux") return unsupported(resource, resources);
            const result = listProcesses(action.query);
            if (!result.available) {
                return { ...outcomeError("unavailable", result.note ?? "Não foi possível consultar processos.", resources), result };
            }
            return { ok: true, result, resources, itemCount: result.count, effects, summary: "Consulta de processos concluída." };
        }
        case "desktop.windows": {
            if (process.platform !== "linux") return unsupported(resource, resources);
            const result = await queryWindows(context.signal);
            if (!result) return outcomeError("cancelled", "Operação cancelada.", resources);
            if (!result.available) {
                return { ...outcomeError("unavailable", result.notes[0] ?? "Consulta indisponível.", resources), result };
            }
            return { ok: true, result, resources, itemCount: result.windows.length, effects, summary: "Consulta de janelas concluída." };
        }
        case "desktop.open_app": {
            if (process.platform !== "linux") return unsupported(resource, resources);
            if (!spawnDetached(app!.executable, app!.args ?? [])) {
                return outcomeError("unavailable", "Não foi possível solicitar a abertura.", resources);
            }
            return {
                ok: true,
                result: {
                    available: true,
                    requested: true,
                    method: "named_app",
                    appKey: action.appKey,
                    confirmed: false,
                    note: "Abertura solicitada; sem confirmação visual observável.",
                },
                resources,
                itemCount: 1,
                effects,
                summary: "Abertura do aplicativo autorizado solicitada.",
            };
        }
        case "desktop.open_file": {
            if (process.platform !== "linux") return unsupported(resource, resources);
            const info = desktopPlatformInfo();
            const file = fileApp?.executable ?? "xdg-open";
            const args = fileApp ? [...(fileApp.args ?? []), canonical!] : [canonical!];
            const spawned = spawnDetached(file, args);
            const note = !fileApp && info.wayland
                ? "Abertura solicitada via xdg-open (portal Wayland); sem confirmação visual observável."
                : "Abertura solicitada; sem confirmação visual observável.";
            const result = {
                available: true,
                requested: spawned,
                method: fileApp ? "named_app" : "xdg-open",
                path: canonical,
                confirmed: false,
                note,
            };
            if (!spawned) return { ...outcomeError("unavailable", "Não foi possível solicitar a abertura.", resources), result };
            return { ok: true, result, resources, itemCount: 1, effects, summary: "Abertura de arquivo solicitada." };
        }
        default:
            return outcomeError("invalid_action", "Ação não suportada por esta ferramenta.");
    }
}
