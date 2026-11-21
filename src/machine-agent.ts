import fs from "node:fs";
import os from "node:os";
import { WebSocket } from "ws";
import { config } from "./config.ts";
import { emitLocalActivity, localActivityEvent, type LocalActivityEvent } from "./machine-activity.ts";
import { loadDeviceIdentity } from "./device-identity.ts";
import { browseDirectories, createFile, deleteFile, downloadFile, globFiles, grepFiles, inspectFiles, listFiles, machineFileRoots, previewDiff, readFile, searchFiles, writeFile, type FileEdit, type NarrowPolicy } from "./local-files.ts";
import { runCommand, runCommandInternal, type StreamCallbacks } from "./local-shell.ts";
import { discoverMcpServers } from "./mcp-discovery.ts";
import { mcpCallTool, mcpListTools } from "./mcp-connection-client.ts";
import { updateMachineAgent } from "./local-api/status-bus.ts";
import { patchFileConfig, DEFAULT_WHATSAPP_FILE_ACCESS, type WhatsappFileAccessSettings } from "./local-api/config-store.ts";
import { reportTelemetry } from "./telemetry.ts";
import {
    LOCAL_SKILLS_CAPABILITY,
    LOCAL_SKILLS_PROTOCOL_VERSION,
    handleLocalSkillsExec,
    type LocalSkillsManagementProvider,
} from "./local-skills-protocol.ts";
import {
    DOCUMENT_WORKSPACE_CAPABILITIES,
    dispatchDocumentCapability,
} from "./local-documents/local-document-capabilities.ts";

/**
 * Protocolo de `/ws/agent` no backend-v2 — mesmo shape de
 * backend-v2/src/machines/agent-protocol.ts. Cópia própria de propósito
 * (contrato comum é docs/client-protocol.md, não um módulo TS
 * compartilhado — client/ e backend-v2 são repositórios separados agora).
 */
const PROTOCOL_VERSION = 1;

interface AgentRegisterMessage {
    type: "register";
    protocolVersion: number;
    machineName: string;
    capabilities: string[];
    platform?: NodeJS.Platform;
    skills?: { version: 1; operations: Array<"list" | "load" | "inspect" | "create" | "edit" | "preview_file" | "install_file" | "preview_git" | "install_git" | "enable" | "disable" | "delete"> };
}

interface AgentExecResultMessage {
    type: "exec-result";
    requestId: string;
    ok: boolean;
    result?: unknown;
    error?: string;
}

interface AgentExecProgressMessage {
    type: "exec-progress";
    requestId: string;
    stdoutChunk?: string;
    stderrChunk?: string;
    /** Correlação aditiva com a atividade aberta no backend — nunca carrega command/payload/saída. */
    activityId?: string;
}

interface AgentExecBackgroundResultMessage {
    type: "exec-background-result";
    jobId: string;
    ok: boolean;
    result?: unknown;
    error?: string;
}

type AgentClientMessage = AgentRegisterMessage | AgentExecResultMessage | AgentExecProgressMessage | LocalActivityEvent | AgentExecBackgroundResultMessage;

interface AgentExecRequest {
    type: "exec";
    requestId: string;
    capability: string;
    payload: unknown;
    /** Se true, o cliente DEVE emitir `exec-progress` eventos durante a execução (streaming). */
    stream?: boolean;
    /** Id estável da atividade já aberta no backend; o cliente apenas devolve este valor nos eventos. */
    activityId?: string;
}

/**
 * Fire-and-forget — tratado SEM `await` no loop de mensagem principal
 * (ver o listener "message" abaixo), senão travaria o socket pra
 * qualquer outra coisa (inclusive um `exec` síncrono normal) enquanto o
 * comando em segundo plano roda, potencialmente minutos.
 */
interface AgentExecBackgroundRequest {
    type: "exec-background";
    jobId: string;
    capability: string;
    payload: unknown;
    /** Id estável da atividade aberta no backend (ausente em backend antigo). */
    activityId?: string;
}

/** Keepalive do gateway (machines.gateway.ts) — respondido com `{type: "pong"}`. */
interface AgentPingMessage {
    type: "ping";
}

type AgentServerEvent = AgentExecRequest | AgentExecBackgroundRequest | AgentPingMessage;

const RECONNECT_DELAY_MS = 5_000;
const TIMEOUT_MS = 30_000;

/**
 * `shell`/`exec-background` são do backend-v2 desde o início; `list_files`/
 * `read_file`/`search_files`/`write_file`/`grep_files`/`glob_files` são a Fase 0 do plano de agentes
 * de dev (backend-v2 `docs/agent-team-architecture.md` §1.2) — leitura/
 * escrita estruturada, nunca via heredoc de shell. `device`/`network`/`gh`/
 * `browser`/`file-transfer` eram do backend single-owner, não portadas
 * (ver docs/architecture-v2.md §6) — `git`/`gh` não precisam de capability
 * própria, já rodam via `shell` (ver o mesmo §1.2). `delete_file` é só pra
 * `undo_last_write` desfazer um write que CRIOU um arquivo (sem pré-imagem
 * pra restaurar) — nunca uma tool exposta direto ao modelo (ver
 * local-files.ts). Fixa, sem env var pra configurar — YAGNI enquanto o
 * conjunto não mudar por tenant.
 */
const CAPABILITIES = ["shell", "list_files", "read_file", "search_files", "write_file", "delete_file", "grep_files", "glob_files", "preview_diff", "inspect_files", "download_file", "send_whatsapp_file", "manage_whatsapp_files", "manage_whatsapp_file_access", "mcp_list_tools", "mcp_call_tool", "mcp_discover", "path_policy_v1", ...DOCUMENT_WORKSPACE_CAPABILITIES];

/** As capabilities de arquivo são síncronas e locais (sem I/O de rede); `mcp_list_tools`/`mcp_call_tool` são assíncronas (rede até o servidor MCP local) — `handleExec` faz `await` no resultado dos dois casos (await num valor que não é Promise é inofensivo). */
function dispatchCapability(capability: string, payload: unknown): unknown | Promise<unknown> {
    // Document Workspace: capabilities declaradas acima, mesmo envelope
    // documental nos dois executores; falhas voltam como { ok:false, error, code }.
    if ((DOCUMENT_WORKSPACE_CAPABILITIES as readonly string[]).includes(capability)) {
        return dispatchDocumentCapability(capability, payload);
    }
    switch (capability) {
        case "mcp_discover": return discoverMcpServers();
        case "mcp_list_tools": {
            const { serverUrl, authToken } = payload as { serverUrl: string; authToken?: string };
            return mcpListTools(serverUrl, authToken);
        }
        case "mcp_call_tool": {
            const { serverUrl, authToken, toolName, args } = payload as { serverUrl: string; authToken?: string; toolName: string; args: Record<string, unknown> };
            return mcpCallTool(serverUrl, authToken, toolName, args);
        }
        case "list_files": {
            const { path, pattern, policy } = payload as { path: string; pattern?: string; policy?: NarrowPolicy };
            return listFiles(path, pattern, policy);
        }
        case "read_file": {
            const { path, policy } = payload as { path: string; policy?: NarrowPolicy };
            return readFile(path, policy);
        }
        case "inspect_files": {
            const { paths, policy } = payload as { paths: string[]; policy?: NarrowPolicy };
            return inspectFiles(paths, policy);
        }
        case "download_file": {
            const { path, policy } = payload as { path: string; policy?: NarrowPolicy };
            return downloadFile(path, policy);
        }
        case "send_whatsapp_file": {
            const { path } = payload as { path: string };
            const access = config.whatsappFileAccess ?? structuredClone(DEFAULT_WHATSAPP_FILE_ACCESS);
            if (!access.permissions.send) return { available: false, error: "O envio de arquivos está desativado nas permissões desta máquina." };
            const policy: NarrowPolicy = access.mode === "all"
                ? { allowedDirs: [], deniedPaths: config.deniedPaths, allowAllDirs: true }
                : { allowedDirs: access.allowedDirs, deniedPaths: config.deniedPaths };
            return downloadFile(path, policy);
        }
        case "manage_whatsapp_files": {
            const input = payload as {
                operation: "list" | "search" | "read" | "create" | "edit";
                path: string;
                pattern?: string;
                namePattern?: string;
                contentPattern?: string;
                content?: string;
                edits?: FileEdit[];
            };
            const fileAccess = config.whatsappFileAccess ?? structuredClone(DEFAULT_WHATSAPP_FILE_ACCESS);
            const permission = input.operation === "list" || input.operation === "search"
                ? "list"
                : input.operation === "read" ? "read"
                    : input.operation === "create" ? "create" : "edit";
            if (!fileAccess.permissions[permission]) {
                return { error: `A operação "${permission}" está desativada nas permissões desta máquina.` };
            }
            const policy: NarrowPolicy = fileAccess.mode === "all"
                ? { allowedDirs: [], deniedPaths: config.deniedPaths, allowAllDirs: true }
                : { allowedDirs: fileAccess.allowedDirs, deniedPaths: config.deniedPaths };
            switch (input.operation) {
                case "list":
                    return listFiles(input.path, input.pattern, policy);
                case "search":
                    return searchFiles(input.path, input.namePattern, input.contentPattern, policy);
                case "read":
                    return readFile(input.path, policy);
                case "create":
                    if (typeof input.content !== "string") return { ok: false, error: "O conteúdo do arquivo não foi informado." };
                    return createFile(input.path, input.content, policy);
                case "edit":
                    if (!fs.existsSync(input.path)) return { ok: false, error: "O arquivo não existe; use a operação de criação para criá-lo." };
                    if (!input.edits?.length) return { ok: false, error: "Informe ao menos uma edição." };
                    return writeFile(input.path, input.edits, policy);
            }
        }
        case "manage_whatsapp_file_access": {
            const input = payload as {
                operation: "get" | "browse" | "save";
                path?: string;
                settings?: WhatsappFileAccessSettings;
            };
            if (input.operation === "get") {
                return {
                    homeDir: os.homedir(),
                    roots: machineFileRoots(),
                    platform: process.platform,
                    settings: config.whatsappFileAccess ?? structuredClone(DEFAULT_WHATSAPP_FILE_ACCESS),
                };
            }
            if (input.operation === "browse") {
                if (!input.path) return { path: "", directories: [], error: "Informe a pasta para navegar." };
                return browseDirectories(input.path);
            }
            if (!input.settings) return { error: "Configuração de acesso a arquivos ausente." };
            const patched = patchFileConfig({ whatsappFileAccess: input.settings });
            if (!patched.ok) return { error: Object.values(patched.errors).join("; ") };
            config.whatsappFileAccess = patched.config.whatsappFileAccess ?? structuredClone(DEFAULT_WHATSAPP_FILE_ACCESS);
            return { settings: config.whatsappFileAccess };
        }
        case "search_files": {
            const { path, namePattern, contentPattern, policy } = payload as { path: string; namePattern?: string; contentPattern?: string; policy?: NarrowPolicy };
            return searchFiles(path, namePattern, contentPattern, policy);
        }
        case "grep_files": {
            const { path, pattern, filePattern, policy } = payload as { path: string; pattern: string; filePattern?: string; policy?: NarrowPolicy };
            return grepFiles(path, pattern, filePattern, policy);
        }
        case "glob_files": {
            const { path, pattern, policy } = payload as { path: string; pattern: string; policy?: NarrowPolicy };
            return globFiles(path, pattern, policy);
        }
        case "write_file": {
            const { path, edits, policy } = payload as { path: string; edits: FileEdit[]; policy?: NarrowPolicy };
            return writeFile(path, edits, policy);
        }
        case "delete_file": {
            const { path, policy } = payload as { path: string; policy?: NarrowPolicy };
            return deleteFile(path, policy);
        }
        case "preview_diff": {
            const { path, edits, policy } = payload as { path: string; edits: FileEdit[]; policy?: NarrowPolicy };
            return previewDiff(path, edits, policy);
        }
        default:
            throw new Error(`capability desconhecida: "${capability}"`);
    }
}

async function handleExec(message: AgentExecRequest, socket: WebSocket, localSkills?: LocalSkillsManagementProvider): Promise<AgentClientMessage> {
    // Atividade real da operação local: o cliente só reporta o ciclo de vida. O backend correlaciona
    // com o turno pelo `requestId` e escolhe o texto humanizado — aqui NÃO há command/payload/saída.
    const activityId = message.activityId ?? `${message.requestId}:local`;
    emitLocalActivity(socket, localActivityEvent({ requestId: message.requestId }, activityId, "running"));
    try {
        let result: unknown;
        if (message.capability === LOCAL_SKILLS_CAPABILITY) {
            result = await handleLocalSkillsExec(message.requestId, message.payload, localSkills);
        } else if (message.capability === "shell") {
            const { command, cwd } = message.payload as { command: string; cwd?: string };
            const shouldStream = message.stream === true;

            if (shouldStream) {
                // Streaming mode: emit progress events during execution. `activityId` viaja junto
                // apenas como chave de correlação — o conteúdo dos chunks NÃO entra na atividade.
                const callbacks: StreamCallbacks = {
                    onStdoutChunk: (chunk) => {
                        if (socket.readyState === socket.OPEN) {
                            socket.send(JSON.stringify({
                                type: "exec-progress",
                                requestId: message.requestId,
                                activityId,
                                stdoutChunk: chunk,
                            } satisfies AgentExecProgressMessage));
                        }
                    },
                    onStderrChunk: (chunk) => {
                        if (socket.readyState === socket.OPEN) {
                            socket.send(JSON.stringify({
                                type: "exec-progress",
                                requestId: message.requestId,
                                activityId,
                                stderrChunk: chunk,
                            } satisfies AgentExecProgressMessage));
                        }
                    },
                };
                result = await runCommandInternal(command, cwd, TIMEOUT_MS, callbacks);
            } else {
                result = await runCommand(command, cwd);
            }
        } else {
            result = await dispatchCapability(message.capability, message.payload);
        }
        emitLocalActivity(socket, localActivityEvent({ requestId: message.requestId }, activityId, "completed"));
        return { type: "exec-result", requestId: message.requestId, ok: true, result };
    } catch (err) {
        // Mensagem de erro NUNCA é enviada como atividade — pode conter caminho/credencial.
        emitLocalActivity(socket, localActivityEvent({ requestId: message.requestId }, activityId, "failed"));
        return { type: "exec-result", requestId: message.requestId, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

/** Mesma lógica de `handleExec`, mas com o teto de tempo bem maior de `config.backgroundShellTimeoutMinutes` — quem chama NUNCA dá `await` nisto no loop de mensagem principal (ver listener "message" abaixo). */
async function handleExecBackground(message: AgentExecBackgroundRequest, socket: WebSocket): Promise<AgentClientMessage> {
    const activityId = message.activityId ?? `${message.jobId}:background`;
    const emit = (status: Parameters<typeof localActivityEvent>[2]) =>
        emitLocalActivity(socket, localActivityEvent({ jobId: message.jobId }, activityId, status));
    emit("running");
    try {
        if (message.capability !== "shell") {
            emit("failed");
            return { type: "exec-background-result", jobId: message.jobId, ok: false, error: `capability desconhecida: "${message.capability}"` };
        }
        const { command, cwd } = message.payload as { command: string; cwd?: string };
        const result = await runCommand(command, cwd, config.backgroundShellTimeoutMinutes * 60_000);
        emit("completed");
        return { type: "exec-background-result", jobId: message.jobId, ok: true, result };
    } catch (err) {
        emit("failed");
        return { type: "exec-background-result", jobId: message.jobId, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
}

/**
 * client/ absorve aqui o papel do antigo `helena agent` (cli/) — a MESMA
 * máquina que bridgeia WhatsApp/Telegram/painel também vira executora de
 * comando, sem precisar de um segundo processo à parte. Nome da máquina é
 * sempre `os.hostname()` (determinístico, sem configuração — é o mesmo
 * valor que o `helena` CLI calcula pra mandar como `machineName` no
 * contexto de chat, ver chat.controller.ts#cwd/machineName).
 */
/** Para a instância anterior — chamar `startMachineAgent` de novo (token trocado no login, ver device-auth.ts) REINICIA em vez de abrir uma 2ª conexão; sem isso a antiga seguiria reconectando pra sempre com o token velho (na conta errada). */
let stopCurrent: (() => void) | undefined;

export function stopMachineAgent(): void {
    stopCurrent?.();
    stopCurrent = undefined;
}

export function startMachineAgent(backendUrl: string, getAccessToken: () => Promise<string | undefined>, localSkills?: LocalSkillsManagementProvider, onDeviceRevoked?: () => void): void {
    stopMachineAgent();
    if (!backendUrl) {
        updateMachineAgent({ status: "error", error: "URL do backend central não configurada." });
        return;
    }

    const machineName = os.hostname();
    const backendWsUrl = backendUrl.replace(/^http/, "ws");
    let stopped = false;
    let socket: WebSocket | undefined;
    let reconnectTimer: NodeJS.Timeout | undefined;
    stopCurrent = () => {
        stopped = true;
        clearTimeout(reconnectTimer);
        socket?.close();
    };

    async function connect(): Promise<void> {
        if (stopped) return;
        const identity = loadDeviceIdentity();
        const accessToken = await getAccessToken().catch(() => undefined);
        let paired: typeof identity;
        if (identity?.credential && identity.backendUrl === new URL(backendUrl).origin && accessToken) {
            // Validate the credential against the currently logged-in owner before every reconnect.
            // This prevents an account switch from reusing a previous owner's device credential.
            try {
                const check = await fetch(`${backendUrl.replace(/\/$/, "")}/machines/devices/${encodeURIComponent(identity.deviceId)}/pairing-status`, {
                    headers: { Authorization: `Bearer ${accessToken}` },
                    signal: AbortSignal.timeout(5_000),
                });
                if (check.ok) {
                    const status = (await check.json() as { status?: string }).status;
                    if (status === "active") paired = identity;
                    else if (status === "revoked") onDeviceRevoked?.();
                }
            } catch {
                // Without an owner-scoped active readback, never send the durable device credential.
            }
        }
        if (stopped) return;
        if (!accessToken && !paired) {
            updateMachineAgent({ status: "connecting", machineName, error: "Aguardando autenticação." });
            reconnectTimer = setTimeout(() => { void connect(); }, RECONNECT_DELAY_MS);
            return;
        }
        updateMachineAgent({ status: "connecting", machineName, error: undefined });
        // Pairing credential is sent only to the exact backend origin it was created for.
        // An invalid/revoked device credential must never fall back to the owner's JWT.
        const ws = paired
            ? new WebSocket(`${backendWsUrl}/ws/agent`, { headers: { Authorization: `Bearer ${paired.credential}` } })
            : new WebSocket(`${backendWsUrl}/ws/agent?token=${encodeURIComponent(accessToken!)}`);
        socket = ws;

        ws.addEventListener("open", () => {
            const capabilities = localSkills ? [...CAPABILITIES, LOCAL_SKILLS_CAPABILITY] : CAPABILITIES;
            console.log(`[machine-agent] conectado a ${backendWsUrl} como "${machineName}" (capacidades: ${capabilities.join(", ")}).`);
            updateMachineAgent({ status: "connected", machineName, error: undefined });
            const registerMsg = {
                type: "register",
                protocolVersion: PROTOCOL_VERSION,
                machineName,
                capabilities,
                platform: process.platform,
                ...(localSkills && { skills: { version: LOCAL_SKILLS_PROTOCOL_VERSION, operations: ["list", "load", "inspect", "create", "edit", "preview_file", "install_file", "preview_git", "install_git", "enable", "disable", "delete"] } }),
            } satisfies AgentRegisterMessage;
            ws.send(JSON.stringify(registerMsg));
        });

        ws.addEventListener("message", (event) => {
            let message: AgentServerEvent;
            try {
                message = JSON.parse(String(event.data));
            } catch (err) {
                // nunca o conteúdo cru (pode ser um comando shell) — só que o protocolo quebrou.
                void reportTelemetry("warn", `machine-agent: mensagem WS não é JSON válido (${err instanceof Error ? err.name : "erro"})`, { source: "machine-agent" });
                return;
            }
            // Keepalive: servidor manda ping, respondemos pong
            if (message.type === "ping") {
                ws.send(JSON.stringify({ type: "pong" }));
                return;
            }
            if (message.type === "exec") {
                handleExec(message, ws, localSkills).then((response) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(response)); });
                return;
            }
            if (message.type === "exec-background") {
                // SEM await de propósito — um comando em segundo plano pode
                // levar minutos; esperar aqui travaria este loop pra
                // qualquer outra mensagem (inclusive um "exec" síncrono
                // normal) enquanto ele roda.
                handleExecBackground(message, ws).then((response) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(response)); });
            }
        });

        ws.addEventListener("close", () => {
            if (stopped) return; // parado de propósito (reinício com token novo) — a instância nova já cuida do status
            updateMachineAgent({ status: "connecting", machineName });
            reconnectTimer = setTimeout(() => { void connect(); }, RECONNECT_DELAY_MS);
        });

        ws.addEventListener("error", (event) => {
            const message = event.message ?? String(event);
            console.error("[machine-agent] erro de conexão:", message);
            void reportTelemetry("warn", `machine-agent: erro de conexão WS — ${message}`, { source: "machine-agent" });
        });
    }

    void connect();
}
