import fs from "node:fs";
import os from "node:os";
import { WebSocket } from "ws";
import { config } from "./config.ts";
import { emitLocalActivity, localActivityEvent, type LocalActivityEvent } from "./machine-activity.ts";
import { clearDeviceCredential, loadDeviceIdentity } from "./device-identity.ts";
import { browseDirectories, createFile, deleteFile, downloadFile, globFiles, grepFiles, inspectFiles, listFiles, machineFileRoots, previewDiff, readFile, searchFiles, writeFile, type FileEdit, type NarrowPolicy } from "./local-files.ts";
import { runCommandInternal, type StreamCallbacks } from "./local-shell.ts";
import { discoverMcpServers } from "./mcp-discovery.ts";
import { mcpCallTool, mcpListTools } from "./mcp-connection-client.ts";
import { updateMachineAgent } from "./local-api/status-bus.ts";
import { patchFileConfig, DEFAULT_WHATSAPP_FILE_ACCESS, type WhatsappFileAccessSettings } from "./local-api/config-store.ts";
import { captureError, redact, reportTelemetry } from "./telemetry.ts";
import { DurableOutbox, minimizeOutboxPayload, type OutboxHealth } from "./execution/execution-outbox.ts";
import { ExecutionRegistry, type ExecutionTransition } from "./execution/execution-registry.ts";
import { resolveOperationStatus } from "./execution/operation-status.ts";
import { DurableOperationLedger } from "./execution/operation-ledger.ts";
import { publicExecutionError, publicErrorMessage, safeExecutionDetail } from "./execution/error-redaction.ts";
import { ProgressDelivery } from "./execution/progress-delivery.ts";
import { isWsTicket } from "./ws-ticket.ts";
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
import { AUTOMATION_CAPABILITY } from "./automation/automation-contracts.ts";
import type { AutomationRuntime } from "./automation/automation-runtime.ts";
import { sendWhatsappStatus } from "./channels/whatsapp.ts";
import { configureChannelBridgeSender, type ChannelBridgeFrame } from "./channels/bridge-transport.ts";
import { executeWorkflowSkill, WORKFLOW_SKILL_CAPABILITY } from "./automation/workflow-skill-protocol.ts";

/**
 * Protocolo de `/ws/agent` no backend — mesmo wire format de
 * bk/src/machines/agent-protocol.ts. Contrato comum é docs/client-protocol.ts; client e backend
 * são repositórios separados. C02 acrescenta APENAS frames/campos aditivos (`cancel`, `exec-ack`,
 * `stream`/`offset`/`final`) — `protocolVersion` continua 1.
 */
const PROTOCOL_VERSION = 1;

interface AgentRegisterMessage {
    type: "register";
    protocolVersion: number;
    machineName: string;
    capabilities: string[];
    platform?: NodeJS.Platform;
    skills?: { version: 1; operations: Array<"list" | "load" | "inspect" | "create" | "edit" | "preview_file" | "install_file" | "preview_git" | "install_git" | "enable" | "disable" | "delete"> };
    /** C04: metadado opcional de descoberta — nunca contém skills pessoais nem grant. */
    automation?: { version: 1; operations: Array<"describe" | "run" | "approve" | "reject" | "history" | "list"> };
}

const AUTOMATION_REGISTER_OPERATIONS = ["describe", "run", "approve", "reject", "history", "list"] as const;

interface AgentExecResultMessage {
    type: "exec-result";
    requestId: string;
    ok: boolean;
    result?: unknown;
    error?: string;
    /** Aditivo: código estável, sem caminho/credencial/payload. */
    errorCode?: string;
}

interface AgentExecProgressMessage {
    type: "exec-progress";
    requestId: string;
    stdoutChunk?: string;
    stderrChunk?: string;
    activityId?: string;
    /** Aditivos: desambigua o stream e permite reconstruir sem duplicar chunks. */
    stream?: "stdout" | "stderr";
    offset?: number;
    final?: boolean;
    coalescedCount?: number;
}

interface AgentExecBackgroundResultMessage {
    type: "exec-background-result";
    jobId: string;
    ok: boolean;
    result?: unknown;
    error?: string;
    errorCode?: string;
}

interface AgentOperationQueryMessage {
    type: "operation-query";
    queryId: string;
    operationId: string;
}

interface AgentOperationStatusMessage {
    type: "operation-status";
    queryId: string;
    operationId: string;
    status: "running" | "completed" | "failed" | "cancelled" | "unknown";
    result?: unknown;
    errorCode?: string;
    activityId?: string;
}

interface AgentExecAckMessage {
    type: "exec-ack";
    messageType: string;
    correlationId: string;
    status?: string;
    at: string;
}

/** Frame aditivo definido no backend primeiro: pede o cancelamento REAL da operação local. */
interface AgentCancelMessage {
    type: "cancel";
    correlationId: string;
    activityId?: string;
    reason?: string;
    at: string;
}

type AgentClientMessage = AgentRegisterMessage | AgentExecResultMessage | AgentExecProgressMessage | LocalActivityEvent | AgentExecBackgroundResultMessage;

interface AgentExecRequest {
    type: "exec";
    requestId: string;
    capability: string;
    payload: unknown;
    stream?: boolean;
    activityId?: string;
    operationId?: string;
}

interface AgentExecBackgroundRequest {
    type: "exec-background";
    jobId: string;
    capability: string;
    payload: unknown;
    activityId?: string;
    operationId?: string;
}

interface AgentPingMessage {
    type: "ping";
}

interface AgentChannelAckMessage {
    type: "channel-ack";
    channel: "whatsapp" | "telegram";
    providerEventId?: string;
    ok: boolean;
    errorCode?: string;
}

type AgentServerEvent = AgentExecRequest | AgentExecBackgroundRequest | AgentOperationQueryMessage | AgentPingMessage | AgentCancelMessage | AgentExecAckMessage | AgentChannelAckMessage;

const RECONNECT_DELAY_MS = 5_000;
const TIMEOUT_MS = 30_000;

/**
 * O backend manda `ping` a cada 10s e remove a máquina de `connected` após 20s
 * sem `pong`. O evento `close` só chega se o FIN atravessar a rede: num socket
 * meio-aberto (NAT, Wi-Fi dormindo, troca de rota, proxy) ele nunca chega, e o
 * client ficaria "conectado" pra sempre enquanto o backend já o considera
 * offline. Sem NENHUM frame do servidor por este intervalo, encerra o socket na
 * marra para o handler de `close` reconectar.
 */
const SERVER_SILENCE_TIMEOUT_MS = 45_000;
const WATCHDOG_INTERVAL_MS = 5_000;

/**
 * `shell`/`exec-background` são do backend-v2 desde o início; `list_files`/`read_file`/... são a Fase 0
 * do plano de agentes de dev — leitura/escrita estruturada, nunca via heredoc de shell. `delete_file`
 * é só pra `undo_last_write` desfazer um write que CRIOU um arquivo — nunca uma tool exposta ao modelo.
 */
const CAPABILITIES = ["shell", "list_files", "read_file", "search_files", "write_file", "delete_file", "grep_files", "glob_files", "preview_diff", "inspect_files", "download_file", "send_whatsapp_file", "send_whatsapp_status", "manage_whatsapp_files", "manage_whatsapp_file_access", "mcp_list_tools", "mcp_call_tool", "mcp_discover", "path_policy_v1", ...DOCUMENT_WORKSPACE_CAPABILITIES];

function dispatchCapability(capability: string, payload: unknown): unknown | Promise<unknown> {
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
        case "send_whatsapp_status": {
            if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
                return { published: false, error: "Payload de Status inválido." };
            }
            const input = payload as { text?: unknown; media?: unknown };
            if (typeof input.text !== "string") return { published: false, error: "O Status precisa conter texto." };
            if (input.media === undefined) return sendWhatsappStatus({ text: input.text });
            if (!input.media || typeof input.media !== "object" || Array.isArray(input.media)) {
                return { published: false, error: "Mídia de Status inválida." };
            }
            const media = input.media as { kind?: unknown; mimeType?: unknown; base64?: unknown };
            if ((media.kind !== "image" && media.kind !== "video")
                || typeof media.mimeType !== "string"
                || typeof media.base64 !== "string") {
                return { published: false, error: "Mídia de Status incompleta." };
            }
            return sendWhatsappStatus({
                text: input.text,
                media: { kind: media.kind, mimeType: media.mimeType, base64: media.base64 },
            });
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
                case "list": return listFiles(input.path, input.pattern, policy);
                case "search": return searchFiles(input.path, input.namePattern, input.contentPattern, policy);
                case "read": return readFile(input.path, policy);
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

/** Para a instância anterior — `startMachineAgent` de novo REINICIA em vez de abrir 2ª conexão. */
let stopCurrent: (() => void) | undefined;

/**
 * C05: visão SOMENTE LEITURA do registro real de execuções, para o centro de
 * controle local. Não cria segundo registro: reusa o `ExecutionRegistry` do
 * `/ws/agent`. O histórico em memória é o mesmo conjunto de transições já
 * publicadas na Activity Timeline — nunca é inventado para a UI.
 */
const EXECUTION_HISTORY_LIMIT = 100;
let activeRegistry: ExecutionRegistry | undefined;
let activeOutbox: DurableOutbox | undefined;
let executionHistory: ExecutionTransition[] = [];
/** Duas camadas distintas: resultado enviado ao backend vs. ACK real do backend. */
let sentCorrelations = new Set<string>();
let ackedCorrelations = new Set<string>();

/** C06: conjuntos com o mesmo teto do histórico — evita crescimento ilimitado em daemon de longa duração. */
function trackCorrelation(set: Set<string>, correlationId: string): void {
    set.add(correlationId);
    if (set.size > EXECUTION_HISTORY_LIMIT) {
        const oldest = set.values().next().value;
        if (oldest !== undefined) set.delete(oldest);
    }
}

/** C06: retrato numérico para o diagnóstico desktop; nunca expõe payload/correlationId/caminho. */
export function getReliabilitySnapshot(): {
    outbox: OutboxHealth;
    trackedCorrelations: number;
    ackedCorrelations: number;
} {
    return {
        outbox: activeOutbox?.health() ?? { size: 0, bytes: 0, dropped: 0, expired: 0 },
        trackedCorrelations: sentCorrelations.size,
        ackedCorrelations: ackedCorrelations.size,
    };
}

export interface LocalExecutionSnapshot {
    active: Array<{
        correlationId: string;
        kind: "foreground" | "background";
        activityId: string;
        startedAt: string;
    }>;
    recent: Array<ExecutionTransition & {
        delivery: "pending" | "sent" | "acknowledged";
    }>;
}

/** `active` são operações em voo de verdade; `recent` são transições terminais reais. */
export function getExecutionSnapshot(): LocalExecutionSnapshot {
    const active = activeRegistry
        ? activeRegistry.listActive().map((entry) => ({
            correlationId: entry.correlationId,
            kind: entry.kind,
            activityId: entry.activityId,
            startedAt: entry.startedAt,
        }))
        : [];
    return {
        active,
        recent: executionHistory.map((item) => ({
            ...item,
            delivery: ackedCorrelations.has(item.correlationId)
                ? "acknowledged"
                : sentCorrelations.has(item.correlationId)
                    ? "sent"
                    : "pending",
        })),
    };
}

/** Pede o abort real ao runtime C02; `false` = ID desconhecido ou já encerrado. */
export function requestExecutionCancel(correlationId: string): boolean {
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(correlationId)) return false;
    return activeRegistry?.cancel(correlationId) ?? false;
}

export function stopMachineAgent(): void {
    stopCurrent?.();
    stopCurrent = undefined;
    activeRegistry = undefined;
    activeOutbox = undefined;
    sentCorrelations = new Set<string>();
    ackedCorrelations = new Set<string>();
    // C06: logout/revogação não pode deixar o diagnóstico dizendo "connected/confirmed".
    updateMachineAgent({ status: "disconnected", error: undefined, lastMessageAt: undefined });
}

export interface MachineAgentOptions {
    backendUrl: string;
    getAccessToken: () => Promise<string | undefined>;
    localSkills?: LocalSkillsManagementProvider;
    onDeviceRevoked?: () => void;
    /** Ticket de 60 s (`POST /auth/ws-ticket`) — nunca JWT de sessão em querystring. */
    getWsTicket?: () => Promise<string | undefined>;
    onExecutionTransition?: (transition: ExecutionTransition) => void;
    /** Runtime C04 aditivo: mesma instância usada pelas rotas locais autenticadas. */
    automation?: AutomationRuntime;
}

export function startMachineAgent(options: MachineAgentOptions): void;
/** Assinatura legada mantida para compatibilidade com chamadores existentes. */
export function startMachineAgent(backendUrl: string, getAccessToken: () => Promise<string | undefined>, localSkills?: LocalSkillsManagementProvider, onDeviceRevoked?: () => void, getWsTicket?: () => Promise<string | undefined>): void;
export function startMachineAgent(
    optionsOrUrl: MachineAgentOptions | string,
    legacyGetToken?: () => Promise<string | undefined>,
    legacySkills?: LocalSkillsManagementProvider,
    legacyRevoked?: () => void,
    legacyTicket?: () => Promise<string | undefined>,
): void {
    const options: MachineAgentOptions = typeof optionsOrUrl === "string"
        ? { backendUrl: optionsOrUrl, getAccessToken: legacyGetToken!, localSkills: legacySkills, onDeviceRevoked: legacyRevoked, getWsTicket: legacyTicket }
        : optionsOrUrl;
    const { backendUrl, getAccessToken, localSkills, onDeviceRevoked, getWsTicket, automation } = options;
    stopMachineAgent();
    if (!backendUrl) {
        updateMachineAgent({ status: "error", error: "URL do backend central não configurada." });
        return;
    }

    const machineName = os.hostname();
    const backendWsUrl = backendUrl.replace(/^http/, "ws");
    const outbox = new DurableOutbox();
    const operationLedger = new DurableOperationLedger();
    activeOutbox = outbox;
    let currentSocket: WebSocket | undefined;
    /** C04: automação local só é anunciada em conexão pareada (nunca no fallback JWT). */
    let automationPaired = false;
    const registry = new ExecutionRegistry((transition) => {
        executionHistory.push(transition);
        if (executionHistory.length > EXECUTION_HISTORY_LIMIT) executionHistory.shift();
        const event: LocalActivityEvent = localActivityEvent(
            transition.kind === "background" ? { jobId: transition.correlationId } : { requestId: transition.correlationId },
            transition.activityId,
            transition.status,
            new Date(transition.at),
        );
        if (transition.kind === "background" && transition.status === "cancelled") {
            operationLedger.markUnknown(transition.correlationId);
        }
        options.onExecutionTransition?.(transition);
        if (currentSocket) emitTracked(currentSocket, event, transition.correlationId);
    });
    activeRegistry = registry;
    sentCorrelations = new Set<string>();
    ackedCorrelations = new Set<string>();
    let stopped = false;
    let socket: WebSocket | undefined;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let socketWatchdog: NodeJS.Timeout | undefined;

    function emitTracked(target: WebSocket, message: AgentClientMessage, correlationId: string): void {
        const payload = message as unknown as Record<string, unknown>;
        const queued = outbox.enqueue({ type: message.type, correlationId, payload: minimizeOutboxPayload(message.type, payload) });
        // C06: seq:-1 = payload acima do teto, NÃO entrou no outbox. Antes era perda silenciosa
        // da conclusão de uma operação já autorizada/executada; agora é relatada e contabilizada.
        if (queued.seq < 0) {
            captureError("execution-outbox", "resultado de execução descartado: payload excede o limite");
            return;
        }
        if (target.readyState !== target.OPEN) return;
        try {
            target.send(JSON.stringify(message));
            trackCorrelation(sentCorrelations, correlationId);
        } catch {
            // O outbox garante o replay no reconnect — nunca descartar por socket fechado.
        }
    }

    function emitResult(target: WebSocket, message: AgentExecResultMessage | AgentExecBackgroundResultMessage, correlationId: string): void {
        emitTracked(target, message, correlationId);
    }

    stopCurrent = () => {
        stopped = true;
        clearTimeout(reconnectTimer);
        if (socketWatchdog) {
            clearInterval(socketWatchdog);
            socketWatchdog = undefined;
        }
        registry.cancelAll();
        socket?.close();
        currentSocket = undefined;
    };

    async function connect(): Promise<void> {
        if (stopped) return;
        const identity = loadDeviceIdentity();
        const hasDurableCredential = Boolean(identity?.credential);
        const accessToken = await getAccessToken().catch(() => undefined);
        let paired: typeof identity;
        let credentialBlocked = false;

        if (hasDurableCredential && identity && identity.backendUrl === new URL(backendUrl).origin && accessToken) {
            // Toda reconexão reconfirma a credencial com o dono logado — troca de conta nunca reusa
            // credencial da conta anterior.
            try {
                const check = await fetch(`${backendUrl.replace(/\/$/, "")}/machines/devices/${encodeURIComponent(identity.deviceId)}/pairing-status`, {
                    headers: { Authorization: `Bearer ${accessToken}` },
                    signal: AbortSignal.timeout(5_000),
                });
                if (check.ok) {
                    const status = (await check.json() as { status?: string }).status;
                    if (status === "active") {
                        paired = identity;
                    } else if (status === "revoked" || status === "expired" || status === "rejected") {
                        // P0-1: revogação É terminal. Apagar a credencial local, avisar o fluxo de
                        // pareamento e NUNCA cair no fallback JWT do dono.
                        clearDeviceCredential();
                        credentialBlocked = true;
                        onDeviceRevoked?.();
                        updateMachineAgent({ status: "error", machineName, error: `Dispositivo ${status}; aguardando novo pareamento autorizado.` });
                        return;
                    } else {
                        credentialBlocked = true;
                    }
                } else {
                    // 401/404/5xx: identidade não pertence a esta conta ou não pôde ser confirmada.
                    credentialBlocked = true;
                }
            } catch {
                // Sem readback owner-scoped, NUNCA enviar a credencial durável — nem o JWT do dono.
                credentialBlocked = true;
            }
        }
        if (stopped) return;
        if (credentialBlocked) {
            updateMachineAgent({ status: "connecting", machineName, error: "Aguardando confirmação do pareamento deste dispositivo." });
            reconnectTimer = setTimeout(() => { void connect(); }, RECONNECT_DELAY_MS);
            return;
        }
        if (!accessToken && !paired) {
            updateMachineAgent({ status: "connecting", machineName, error: "Aguardando autenticação." });
            reconnectTimer = setTimeout(() => { void connect(); }, RECONNECT_DELAY_MS);
            return;
        }
        automationPaired = Boolean(paired?.deviceId && paired.credential && paired.backendUrl === new URL(backendUrl).origin);
        updateMachineAgent({ status: "connecting", machineName, error: undefined });

        let wsUrl = `${backendWsUrl}/ws/agent`;
        if (!paired) {
            // P0-3: o fallback sem dispositivo pareado usa ticket de 60 s, não o JWT da sessão.
            const ticket = await getWsTicket?.().catch(() => undefined);
            if (!ticket || !isWsTicket(ticket)) {
                updateMachineAgent({ status: "error", machineName, error: "Ticket WebSocket inválido; conexão não iniciada." });
                reconnectTimer = setTimeout(() => { void connect(); }, RECONNECT_DELAY_MS);
                return;
            }
            wsUrl += `?token=${encodeURIComponent(ticket)}`;
        }

        const ws = new WebSocket(wsUrl, paired ? { headers: { Authorization: `Bearer ${paired.credential}` } } : undefined);
        socket = ws;
        currentSocket = ws;
        if (socketWatchdog) {
            clearInterval(socketWatchdog);
            socketWatchdog = undefined;
        }
        let lastServerFrameAt = Date.now();
        let watchdog: NodeJS.Timeout | undefined;

        ws.addEventListener("open", () => {
            configureChannelBridgeSender((frame: ChannelBridgeFrame) => {
                if (ws.readyState !== ws.OPEN) return false;
                try {
                    ws.send(JSON.stringify(frame));
                    return true;
                } catch {
                    return false;
                }
            });
            const capabilities = [
                ...(localSkills ? [LOCAL_SKILLS_CAPABILITY] : []),
                ...(automation && automationPaired ? [AUTOMATION_CAPABILITY] : []),
                ...(automationPaired ? [WORKFLOW_SKILL_CAPABILITY] : []),
                ...CAPABILITIES,
            ];
            console.log(`[machine-agent] conectado a ${backendWsUrl} como "${machineName}" (capacidades: ${capabilities.join(", ")}).`);
            updateMachineAgent({ status: "connected", machineName, error: undefined });
            const registerMsg = {
                type: "register",
                protocolVersion: PROTOCOL_VERSION,
                machineName,
                capabilities,
                platform: process.platform,
                ...(localSkills && { skills: { version: LOCAL_SKILLS_PROTOCOL_VERSION, operations: ["list", "load", "inspect", "create", "edit", "preview_file", "install_file", "preview_git", "install_git", "enable", "disable", "delete"] } }),
                ...(automation && automationPaired && { automation: { version: 1, operations: [...AUTOMATION_REGISTER_OPERATIONS] } }),
            } satisfies AgentRegisterMessage;
            ws.send(JSON.stringify(registerMsg));
            // Replay de resultados pendentes DEPOIS do register: o gateway correlaciona pelo mesmo socket.
            void outbox.replay((message) => {
                if (ws.readyState !== ws.OPEN) return false;
                try {
                    ws.send(JSON.stringify({ ...message.payload, type: message.type }));
                    return true;
                } catch {
                    return false;
                }
            });
            lastServerFrameAt = Date.now();
            watchdog = setInterval(() => {
                if (ws.readyState !== ws.OPEN) return;
                const silence = Date.now() - lastServerFrameAt;
                if (silence <= SERVER_SILENCE_TIMEOUT_MS) return;
                // Socket meio-aberto: o backend já fechou/removeu a máquina, mas o FIN
                // nunca chegou. `terminate()` força o evento `close` e a reconexão.
                console.warn(`[machine-agent] ${Math.round(silence / 1000)}s sem frame do backend; encerrando socket para reconectar.`);
                void reportTelemetry("warn", `machine-agent: ${Math.round(silence / 1000)}s sem frame do backend — socket meio-aberto, forçando reconexão.`, { source: "machine-agent" });
                ws.terminate();
            }, WATCHDOG_INTERVAL_MS);
            watchdog.unref?.();
            socketWatchdog = watchdog;
        });

        ws.addEventListener("message", (event) => {
            lastServerFrameAt = Date.now();
            let message: AgentServerEvent;
            try {
                message = JSON.parse(String(event.data));
            } catch (err) {
                void reportTelemetry("warn", `machine-agent: mensagem WS não é JSON válido (${err instanceof Error ? err.name : "erro"})`, { source: "machine-agent" });
                return;
            }
            // C05: este é o ÚNICO sinal de "última comunicação confirmada": um frame
            // real do backend. Abertura de socket ou processo local vivo NÃO bastam.
            updateMachineAgent({ lastMessageAt: new Date().toISOString() });
            if (message.type === "ping") {
                ws.send(JSON.stringify({ type: "pong" }));
                return;
            }
            // ACK aditivo: confirmação de RECEBIMENTO pelo backend, distinta da conclusão local.
            if (message.type === "exec-ack") {
                const suffix = message.status ? `:${message.status}` : "";
                outbox.ack(`${message.messageType}:${message.correlationId}${suffix}`);
                trackCorrelation(ackedCorrelations, message.correlationId);
                return;
            }
            // Cancelamento aditivo: aborta o processo/operação de verdade, não só a resposta.
            if (message.type === "cancel") {
                registry.cancel(message.correlationId);
                return;
            }
            if (message.type === "exec") {
                void handleExec(message, ws);
                return;
            }
            if (message.type === "exec-background") {
                // SEM await: um comando em segundo plano pode levar minutos e não pode travar o loop.
                void handleExecBackground(message, ws);
                return;
            }
            if (message.type === "operation-query") {
                if (!/^[A-Za-z0-9_-]{1,128}$/.test(message.queryId) || !/^[A-Za-z0-9_-]{1,128}$/.test(message.operationId)) return;
                answerOperationQuery(message, ws);
            }
        });

        ws.addEventListener("close", (event) => {
            if (currentSocket === ws) configureChannelBridgeSender(undefined);
            if (watchdog) {
                clearInterval(watchdog);
                if (socketWatchdog === watchdog) socketWatchdog = undefined;
                watchdog = undefined;
            }
            if (currentSocket === ws) currentSocket = undefined;
            // Desconexão invalida as operações em voo no gateway; matar os processos locais evita
            // órfãos e efeitos colaterais de uma execução que ninguém mais pode confirmar.
            const cancelled = registry.cancelAll();
            if (cancelled.length > 0) {
                void reportTelemetry("info", `machine-agent: ${cancelled.length} execução(ões) abortada(s) na desconexão.`, { source: "machine-agent" });
            }
            if (stopped) return;
            console.warn(`[machine-agent] conexão encerrada (código ${event.code}${event.reason ? `: ${event.reason}` : ""}); reconectando em ${RECONNECT_DELAY_MS / 1000}s.`);
            updateMachineAgent({ status: "connecting", machineName });
            reconnectTimer = setTimeout(() => { void connect(); }, RECONNECT_DELAY_MS);
        });

        ws.addEventListener("error", (event) => {
            const message = event.message ?? String(event);
            console.error("[machine-agent] erro de conexão:", redact(message));
            void reportTelemetry("warn", `machine-agent: erro de conexão WS — ${message}`, { source: "machine-agent" });
        });
    }

    async function handleExec(message: AgentExecRequest, socket: WebSocket): Promise<void> {
        const { requestId } = message;
        if (registry.has(requestId)) return;
        const operationId = message.operationId ?? requestId;
        const previous = operationLedger.get(operationId);
        if (previous) {
            // Any unacknowledged full result is already in DurableOutbox and is replayed on connect.
            // The operation ledger intentionally stores no stdout/stderr.
            return;
        }
        const activityId = message.activityId ?? `${requestId}:local`;
        operationLedger.recordReceived(operationId, activityId);
        const controller = new AbortController();
        registry.start({ requestId, kind: "foreground", activityId, abort: () => controller.abort() });
        operationLedger.markRunning(operationId);
        const progress = new ProgressDelivery(socket);
        try {
            let result: unknown;
            if (message.capability === WORKFLOW_SKILL_CAPABILITY) {
                const skillResult = executeWorkflowSkill(message.payload, operationId, os);
                operationLedger.complete(operationId, skillResult.ok ? "completed" : "failed", {
                    type: "exec-result",
                    requestId,
                    ok: skillResult.ok,
                    ...(skillResult.ok ? { result: skillResult.result } : { errorCode: skillResult.errorCode }),
                });
                registry.finish(requestId, skillResult.ok ? "completed" : "failed");
                emitResult(socket, {
                    type: "exec-result",
                    requestId,
                    ok: skillResult.ok,
                    ...(skillResult.ok ? { result: skillResult.result } : { error: skillResult.errorCode, errorCode: skillResult.errorCode }),
                }, requestId);
                return;
            } else if (message.capability === LOCAL_SKILLS_CAPABILITY) {
                // Correção C04: `handleLocalSkillsExec` JÁ devolve um envelope `exec-result`.
                // Reencapsulá-lo quebrava o contrato e fazia o backend rejeitar como invalid_response.
                const envelope = await handleLocalSkillsExec(requestId, message.payload, localSkills);
                operationLedger.complete(operationId, envelope.ok ? "completed" : "failed", {
                    type: "exec-result", requestId, ok: envelope.ok, ...(envelope.ok ? { result: envelope.result } : { error: envelope.error }),
                });
                registry.finish(requestId, envelope.ok ? "completed" : "failed");
                if (envelope.ok) {
                    emitResult(socket, { type: "exec-result", requestId, ok: true, result: envelope.result }, requestId);
                } else {
                    emitResult(socket, { type: "exec-result", requestId, ok: false, error: envelope.error ?? "skills_unsupported", errorCode: "LOCAL_OPERATION_FAILED" }, requestId);
                }
                return;
            } else if (message.capability === AUTOMATION_CAPABILITY) {
                if (!automation) {
                    registry.finish(requestId, "failed");
                    emitResult(socket, { type: "exec-result", requestId, ok: false, error: "automation_unsupported", errorCode: "UNSUPPORTED_CAPABILITY" }, requestId);
                    return;
                }
                await automation.refresh();
                const automationResult = await automation.engine.run(message.payload as Parameters<typeof automation.engine.run>[0]);
                operationLedger.complete(operationId, automationResult.ok ? "completed" : "failed", {
                    type: "exec-result", requestId, ok: automationResult.ok,
                    ...(automationResult.ok ? { result: automationResult.result } : { error: automationResult.error }),
                });
                registry.finish(requestId, automationResult.ok ? "completed" : "failed");
                emitResult(socket, {
                    type: "exec-result",
                    requestId,
                    ok: automationResult.ok,
                    ...(automationResult.ok
                        ? { result: automationResult.result ?? { status: automationResult.status, executionId: automationResult.executionId } }
                        : { error: automationResult.error ?? automationResult.errorCode ?? "automation_failed", errorCode: automationResult.errorCode ?? "LOCAL_OPERATION_FAILED" }),
                }, requestId);
                return;
            } else if (message.capability === "shell") {
                const { command, cwd } = message.payload as { command: string; cwd?: string };
                if (message.stream === true) {
                    let sawStdout = false;
                    let sawStderr = false;
                    const callbacks: StreamCallbacks = {
                        onStdoutChunk: (chunk) => {
                            sawStdout = true;
                            progress.enqueue({ requestId, activityId, stream: "stdout", offset: chunk.offset, stdoutChunk: chunk.text });
                            progress.flush();
                        },
                        onStderrChunk: (chunk) => {
                            sawStderr = true;
                            progress.enqueue({ requestId, activityId, stream: "stderr", offset: chunk.offset, stderrChunk: chunk.text });
                            progress.flush();
                        },
                    };
                    result = await runCommandInternal(command, cwd, TIMEOUT_MS, callbacks, controller.signal);
                    if (sawStdout) progress.enqueue({ requestId, activityId, stream: "stdout", offset: 0, stdoutChunk: "", final: true });
                    if (sawStderr) progress.enqueue({ requestId, activityId, stream: "stderr", offset: 0, stderrChunk: "", final: true });
                    progress.flush();
                } else {
                    result = await runCommandInternal(command, cwd, TIMEOUT_MS, undefined, controller.signal);
                }
            } else {
                result = await dispatchCapability(message.capability, message.payload);
            }
            operationLedger.complete(operationId, "completed", { type: "exec-result", requestId, ok: true, result });
            registry.finish(requestId, "completed");
            emitResult(socket, { type: "exec-result", requestId, ok: true, result }, requestId);
        } catch (err) {
            const publicError = publicExecutionError(err);
            const status = publicError.code === "CANCELLED" ? "cancelled" : "failed";
            operationLedger.complete(operationId, status, { type: "exec-result", requestId, ok: false, errorCode: publicError.code });
            registry.finish(requestId, status);
            void reportTelemetry("warn", `exec falhou (${publicError.code}): ${safeExecutionDetail(err)}`, { source: "machine-agent" });
            emitResult(socket, { type: "exec-result", requestId, ok: false, error: publicErrorMessage(err), errorCode: publicError.code }, requestId);
        } finally {
            progress.clear();
        }
    }

    async function handleExecBackground(message: AgentExecBackgroundRequest, socket: WebSocket): Promise<void> {
        const { jobId } = message;
        const operationId = message.operationId ?? jobId;
        const previous = operationLedger.get(operationId);
        if (previous) {
            return; // Known terminal or unresolved-after-restart operation: never repeat it.
        }
        if (registry.has(jobId)) return;
        const activityId = message.activityId ?? `${jobId}:background`;
        operationLedger.recordReceived(operationId, activityId);
        const controller = new AbortController();
        registry.start({ jobId, kind: "background", activityId, abort: () => controller.abort() });
        operationLedger.markRunning(operationId);
        try {
            if (message.capability !== "shell") {
                throw new Error(`capability desconhecida: "${message.capability}"`);
            }
            const { command, cwd } = message.payload as { command: string; cwd?: string };
            const result = await runCommandInternal(command, cwd, config.backgroundShellTimeoutMinutes * 60_000, undefined, controller.signal);
            const resultMessage: AgentExecBackgroundResultMessage = { type: "exec-background-result", jobId, ok: true, result };
            operationLedger.complete(operationId, "completed", resultMessage as unknown as Record<string, unknown>);
            registry.finish(jobId, "completed");
            emitResult(socket, resultMessage, jobId);
        } catch (err) {
            const publicError = publicExecutionError(err);
            const status = publicError.code === "CANCELLED" ? "cancelled" : "failed";
            const resultMessage: AgentExecBackgroundResultMessage = {
                type: "exec-background-result", jobId, ok: false,
                error: publicErrorMessage(err), errorCode: publicError.code,
            };
            operationLedger.complete(operationId, status, resultMessage as unknown as Record<string, unknown>);
            registry.finish(jobId, status);
            void reportTelemetry("warn", `exec-background falhou (${publicError.code}): ${safeExecutionDetail(err)}`, { source: "machine-agent" });
            emitResult(socket, resultMessage, jobId);
        }
    }

    function answerOperationQuery(message: AgentOperationQueryMessage, socket: WebSocket): void {
        const evidence = resolveOperationStatus(message.operationId, registry.get(message.operationId), outbox.pending(), operationLedger.get(message.operationId));
        try {
            if (socket.readyState === socket.OPEN) {
                socket.send(JSON.stringify({
                    type: "operation-status",
                    queryId: message.queryId,
                    operationId: message.operationId,
                    ...evidence,
                } satisfies AgentOperationStatusMessage));
            }
        } catch {
            // A consulta não muda o estado da operação; o chamador pode consultar novamente.
        }
    }

    void connect();
}
