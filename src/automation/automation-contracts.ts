/**
 * Contratos da automação local (Stage C04).
 *
 * Uma skill é INSTRUÇÃO/DADO: ela declara requisitos, nunca concede permissão.
 * A política efetiva é deste arquivo + config.json, definida pelo proprietário.
 * Nenhum campo livre (comando de shell arbitrário, path relativo, eval) atravessa
 * esta fronteira sem validação; o executor é sempre tipado por `action.kind`.
 */

export const AUTOMATION_CAPABILITY = "automation_v1";
export const AUTOMATION_PROTOCOL_VERSION = 1 as const;

export type AutomationCapability =
    | "files.read"
    | "files.write"
    | "files.move"
    | "files.delete"
    | "documents.read"
    | "documents.write"
    | "shell.execute"
    | "desktop.open_app"
    | "desktop.inspect"
    | "workflow.execute";

export type AutomationRisk = "low" | "moderate" | "high";
export type AutomationOrigin = "manual" | "agent" | "automation";
export type AutomationStatus =
    | "running"
    | "awaiting_approval"
    | "completed"
    | "failed"
    | "cancelled"
    | "rejected";

const RISK_ORDER: Record<AutomationRisk, number> = { low: 0, moderate: 1, high: 2 };

export function riskAtLeast(actual: AutomationRisk, minimum: AutomationRisk): boolean {
    return RISK_ORDER[actual] >= RISK_ORDER[minimum];
}

export const ALL_AUTOMATION_CAPABILITIES: readonly AutomationCapability[] = [
    "files.read", "files.write", "files.move", "files.delete", "documents.read",
    "documents.write", "shell.execute", "desktop.open_app", "desktop.inspect", "workflow.execute",
];

/* -------------------------------------------------------------------------- */
/* Ações tipadas                                                               */
/* -------------------------------------------------------------------------- */

export interface FilesPathAction {
    kind: "files.list" | "files.search" | "files.mkdir" | "files.duplicates" | "files.inventory";
    path: string;
    pattern?: string;
    recursive?: boolean;
    limit?: number;
}
export interface FilesTransferAction {
    kind: "files.copy" | "files.move" | "files.rename" | "files.organize";
    source: string;
    target: string;
    overwrite?: boolean;
    criterion?: "extension" | "year" | "year-month" | "type";
    dryRun?: boolean;
}
export interface FilesDeleteAction {
    kind: "files.delete";
    paths: string[];
    confirmed: boolean;
}
export interface DocumentsCreateAction {
    kind: "documents.create" | "documents.report";
    format: "docx" | "xlsx";
    filename: string;
    title?: string;
    content?: string;
    rows?: Array<Array<string | number>>;
    workspaceId?: string;
}
export interface DocumentsTargetAction {
    kind: "documents.edit" | "documents.export" | "documents.inspect" | "documents.list";
    documentId?: string;
    format?: "docx" | "xlsx" | "pdf" | "csv" | "txt";
    operations?: Array<Record<string, unknown>>;
    expectedRevision?: number;
    limit?: number;
    workspaceId?: string;
}
export interface ShellAction {
    kind: "shell.run";
    /** Chave do comando NOMEADO na política do proprietário — nunca uma linha de comando livre. */
    commandKey: string;
    cwd?: string;
    args?: string[];
    timeoutMs?: number;
}
export interface DesktopAction {
    kind: "desktop.apps" | "desktop.processes" | "desktop.windows";
    query?: string;
}
export interface DesktopOpenAction {
    kind: "desktop.open_app" | "desktop.open_file";
    appKey?: string;
    path?: string;
}
export interface WorkflowStep {
    id: string;
    action: AutomationAction;
    timeoutMs?: number;
    onError?: "stop" | "continue";
}
export interface WorkflowAction {
    kind: "workflow.run";
    name: string;
    steps: WorkflowStep[];
}

export type AutomationAction =
    | FilesPathAction
    | FilesTransferAction
    | FilesDeleteAction
    | DocumentsCreateAction
    | DocumentsTargetAction
    | ShellAction
    | DesktopAction
    | DesktopOpenAction
    | WorkflowAction;

export type AutomationActionKind = AutomationAction["kind"];

/* -------------------------------------------------------------------------- */
/* Requisição / resposta do protocolo aditivo                                  */
/* -------------------------------------------------------------------------- */

export interface AutomationCorrelation {
    executionId?: string;
    turnId?: string;
    automationId?: string;
    jobId?: string;
    requestId?: string;
}

export interface AutomationRequest {
    operation: "run" | "describe" | "history";
    skillId?: string;
    action?: AutomationAction;
    /** Token opaco devolvido numa prévia; só pode ser usado uma vez. */
    approvalToken?: string;
    origin?: AutomationOrigin;
    correlation?: AutomationCorrelation;
    limit?: number;
}

export interface AutomationPreview {
    previewId: string;
    skillId?: string;
    actionKind: AutomationActionKind;
    /** Hash dos parâmetros aprovados — qualquer mudança invalida o token. */
    paramsHash: string;
    summary: string;
    resources: string[];
    itemCount: number;
    effects: string[];
    risk: AutomationRisk;
    expiresAt: string;
    requiresConfirmation: true;
}

export interface AutomationStepResult {
    id: string;
    kind: AutomationActionKind;
    status: "completed" | "failed" | "skipped" | "cancelled";
    result?: unknown;
    errorCode?: string;
}

export interface AutomationRunResult {
    status: "completed" | "awaiting_approval" | "cancelled" | "failed" | "rejected";
    ok: boolean;
    executionId: string;
    actionKind: AutomationActionKind;
    result?: unknown;
    preview?: AutomationPreview;
    steps?: AutomationStepResult[];
    errorCode?: string;
    error?: string;
}

export interface AutomationDescribe {
    version: 1;
    capabilities: readonly AutomationCapability[];
    operations: readonly AutomationActionKind[];
    platform: string;
    skills: Array<{
        skillId: string;
        status: "instruction_only" | "ready" | "disabled" | "incompatible" | "untrusted";
        requiredCapabilities: AutomationCapability[];
        platformSupport: string[];
        reason?: string;
    }>;
}

export interface AutomationHistoryEntry {
    executionId: string;
    actionKind: AutomationActionKind;
    skillId?: string;
    origin: AutomationOrigin;
    status: AutomationStatus;
    risk: AutomationRisk;
    startedAt: string;
    finishedAt?: string;
    errorCode?: string;
    correlation?: AutomationCorrelation;
    /** Resumo sanitizado; nunca parâmetros crus, paths sigilosos ou saída de comando. */
    summary: string;
}

export const MAX_AUTOMATION_ACTION_BYTES = 32 * 1024;
export const MAX_WORKFLOW_STEPS = 20;
export const MAX_ACTION_ITEMS = 500;
export const MAX_RESOURCES_IN_PREVIEW = 40;
export const APPROVAL_TTL_MS = 5 * 60_000;
export const AUTOMATION_TIMEOUT_MS = 120_000;
export const BATCH_PREVIEW_THRESHOLD = 10;

const ACTION_KINDS = new Set<AutomationActionKind>([
    "files.list", "files.search", "files.mkdir", "files.copy", "files.move", "files.rename",
    "files.organize", "files.delete", "files.duplicates", "files.inventory", "documents.create",
    "documents.report", "documents.edit", "documents.export", "documents.inspect", "documents.list",
    "shell.run", "desktop.apps", "desktop.processes", "desktop.windows", "desktop.open_app",
    "desktop.open_file", "workflow.run",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keysAre(value: Record<string, unknown>, allowed: readonly string[]): boolean {
    return Object.keys(value).every((key) => allowed.includes(key));
}

function safeText(value: unknown, max = 512): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= max
        && !/[\u0000-\u001f\u007f]/.test(value);
}

function safePath(value: unknown): value is string {
    return safeText(value, 1024) && !value.includes("\u0000");
}

function safeArgs(value: unknown, max = 16): value is string[] {
    return Array.isArray(value) && value.length <= max
        && value.every((arg) => typeof arg === "string" && arg.length > 0 && arg.length <= 256 && !/[\u0000-\u001f\u007f]/.test(arg));
}

function validateStep(value: unknown): value is WorkflowStep {
    if (!isRecord(value) || !keysAre(value, ["id", "action", "timeoutMs", "onError"])) return false;
    if (!safeText(value.id, 64) || !/^[a-z0-9][a-z0-9_-]*$/.test(value.id)) return false;
    if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== "number" || value.timeoutMs < 100 || value.timeoutMs > AUTOMATION_TIMEOUT_MS)) return false;
    if (value.onError !== undefined && value.onError !== "stop" && value.onError !== "continue") return false;
    const nested = validateAction(value.action, true);
    return nested.ok;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
const invalid = (code: string, message: string): ValidationResult<never> => ({ ok: false, code, message });

/** Validação restritiva: chaves exatas por ação, sem campos livres, sem eval/Function. */
export function validateAction(value: unknown, nested = false): ValidationResult<AutomationAction> {
    if (!isRecord(value) || typeof value.kind !== "string" || !ACTION_KINDS.has(value.kind as AutomationActionKind)) {
        return invalid("invalid_action", "Ação de automação inválida.");
    }
    if (nested && value.kind === "workflow.run") return invalid("invalid_action", "Workflows não podem ser aninhados.");
    const kind = value.kind as AutomationActionKind;
    switch (kind) {
        case "files.list":
        case "files.search":
        case "files.duplicates":
        case "files.inventory": {
            if (!keysAre(value, ["kind", "path", "pattern", "recursive", "limit"]) || !safePath(value.path)) return invalid("invalid_action", "Parâmetros de arquivo inválidos.");
            if (value.pattern !== undefined && !safeText(value.pattern, 256)) return invalid("invalid_action", "Padrão inválido.");
            if (value.recursive !== undefined && typeof value.recursive !== "boolean") return invalid("invalid_action", "recursive inválido.");
            if (value.limit !== undefined && (typeof value.limit !== "number" || value.limit < 1 || value.limit > MAX_ACTION_ITEMS)) return invalid("invalid_action", "limit inválido.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "files.mkdir": {
            if (!keysAre(value, ["kind", "path"]) || !safePath(value.path)) return invalid("invalid_action", "Caminho inválido.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "files.copy":
        case "files.move":
        case "files.rename":
        case "files.organize": {
            if (!keysAre(value, ["kind", "source", "target", "overwrite", "criterion", "dryRun"])) return invalid("invalid_action", "Parâmetros de transferência inválidos.");
            if (!safePath(value.source) || !safePath(value.target)) return invalid("invalid_action", "Caminhos inválidos.");
            if (value.overwrite !== undefined && typeof value.overwrite !== "boolean") return invalid("invalid_action", "overwrite inválido.");
            if (value.dryRun !== undefined && typeof value.dryRun !== "boolean") return invalid("invalid_action", "dryRun inválido.");
            if (value.criterion !== undefined && !["extension", "year", "year-month", "type"].includes(value.criterion as string)) return invalid("invalid_action", "Critério inválido.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "files.delete": {
            if (!keysAre(value, ["kind", "paths", "confirmed"]) || !Array.isArray(value.paths)
                || value.paths.length < 1 || value.paths.length > MAX_ACTION_ITEMS || !value.paths.every(safePath)
                || value.confirmed !== true) return invalid("invalid_action", "Exclusão inválida: confirmação obrigatória.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "documents.create":
        case "documents.report": {
            if (!keysAre(value, ["kind", "format", "filename", "title", "content", "rows", "workspaceId"])) return invalid("invalid_action", "Parâmetros de documento inválidos.");
            if (value.format !== "docx" && value.format !== "xlsx") return invalid("invalid_action", "Formato não suportado.");
            if (!safeText(value.filename, 200) || !/\.(docx|xlsx)$/i.test(value.filename)) return invalid("invalid_action", "Nome de arquivo inválido.");
            if (value.title !== undefined && !safeText(value.title, 200)) return invalid("invalid_action", "Título inválido.");
            if (value.content !== undefined && (typeof value.content !== "string" || Buffer.byteLength(value.content, "utf8") > 64 * 1024)) return invalid("invalid_action", "Conteúdo inválido.");
            if (value.rows !== undefined && (!Array.isArray(value.rows) || value.rows.length > 1000
                || !value.rows.every((row) => Array.isArray(row) && row.length <= 32 && row.every((cell) => typeof cell === "string" || typeof cell === "number")))) {
                return invalid("invalid_action", "Linhas inválidas.");
            }
            if (value.workspaceId !== undefined && !safeText(value.workspaceId, 128)) return invalid("invalid_action", "workspaceId inválido.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "documents.edit":
        case "documents.export":
        case "documents.inspect":
        case "documents.list": {
            if (!keysAre(value, ["kind", "documentId", "format", "operations", "expectedRevision", "limit", "workspaceId"])) return invalid("invalid_action", "Parâmetros de documento inválidos.");
            if (kind !== "documents.list" && !safeText(value.documentId, 128)) return invalid("invalid_action", "documentId obrigatório.");
            if (value.format !== undefined && !["docx", "xlsx", "pdf", "csv", "txt"].includes(value.format as string)) return invalid("invalid_action", "Formato inválido.");
            if (value.operations !== undefined && (!Array.isArray(value.operations) || value.operations.length < 1 || value.operations.length > 200
                || !value.operations.every(isRecord))) return invalid("invalid_action", "Operações inválidas.");
            if (value.expectedRevision !== undefined && (typeof value.expectedRevision !== "number" || value.expectedRevision < 0)) return invalid("invalid_action", "Revisão inválida.");
            if (value.limit !== undefined && (typeof value.limit !== "number" || value.limit < 1 || value.limit > MAX_ACTION_ITEMS)) return invalid("invalid_action", "limit inválido.");
            if (value.workspaceId !== undefined && !safeText(value.workspaceId, 128)) return invalid("invalid_action", "workspaceId inválido.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "shell.run": {
            if (!keysAre(value, ["kind", "commandKey", "cwd", "args", "timeoutMs"])) return invalid("invalid_action", "Parâmetros de shell inválidos.");
            if (!safeText(value.commandKey, 128) || !/^[a-z0-9][a-z0-9_.-]*$/.test(value.commandKey)) return invalid("invalid_action", "Nome de comando inválido.");
            if (value.cwd !== undefined && !safePath(value.cwd)) return invalid("invalid_action", "cwd inválido.");
            if (value.args !== undefined && !safeArgs(value.args)) return invalid("invalid_action", "Argumentos inválidos.");
            if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== "number" || value.timeoutMs < 100 || value.timeoutMs > AUTOMATION_TIMEOUT_MS)) return invalid("invalid_action", "Timeout inválido.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "desktop.apps":
        case "desktop.processes":
        case "desktop.windows": {
            if (!keysAre(value, ["kind", "query"]) || (value.query !== undefined && !safeText(value.query, 128))) return invalid("invalid_action", "Parâmetros desktop inválidos.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "desktop.open_app":
        case "desktop.open_file": {
            if (kind === "desktop.open_app" && (!keysAre(value, ["kind", "appKey"]) || !safeText(value.appKey, 128) || !/^[a-z0-9][a-z0-9_.-]*$/.test(value.appKey as string))) return invalid("invalid_action", "appKey inválido.");
            if (kind === "desktop.open_file" && (!keysAre(value, ["kind", "path", "appKey"]) || !safePath(value.path))) return invalid("invalid_action", "Caminho inválido.");
            if (value.appKey !== undefined && !safeText(value.appKey, 128)) return invalid("invalid_action", "appKey inválido.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        case "workflow.run": {
            if (!keysAre(value, ["kind", "name", "steps"]) || !safeText(value.name, 128)) return invalid("invalid_action", "Workflow inválido.");
            if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > MAX_WORKFLOW_STEPS || !value.steps.every(validateStep)) return invalid("invalid_action", "Etapas inválidas.");
            return { ok: true, value: value as unknown as AutomationAction };
        }
        default:
            return invalid("invalid_action", "Ação desconhecida.");
    }
}

const CODES = new Set(["invalid_action", "invalid_request", "not_found", "disabled", "permission_denied", "untrusted_skill", "approval_required", "approval_stale", "approval_expired", "approval_rejected", "cancelled", "timeout", "partial_failure", "unavailable", "payload_too_large"]);
export function isPublicErrorCode(code: unknown): code is string {
    return typeof code === "string" && CODES.has(code);
}

export function validateAutomationRequest(value: unknown): ValidationResult<AutomationRequest> {
    if (!isRecord(value) || typeof value.operation !== "string") return invalid("invalid_request", "Requisição inválida.");
    if (!["run", "describe", "history"].includes(value.operation)) return invalid("invalid_request", "Operação desconhecida.");
    if (!keysAre(value, ["operation", "skillId", "action", "approvalToken", "origin", "correlation", "limit"])) return invalid("invalid_request", "Campos inesperados.");
    if (value.skillId !== undefined && (!safeText(value.skillId, 64) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.skillId))) return invalid("invalid_request", "skillId inválido.");
    if (value.approvalToken !== undefined && !safeText(value.approvalToken, 256)) return invalid("invalid_request", "approvalToken inválido.");
    if (value.origin !== undefined && !["manual", "agent", "automation"].includes(value.origin as string)) return invalid("invalid_request", "Origem inválida.");
    if (value.limit !== undefined && (typeof value.limit !== "number" || value.limit < 1 || value.limit > 200)) return invalid("invalid_request", "limit inválido.");
    if (value.correlation !== undefined) {
        if (!isRecord(value.correlation) || !keysAre(value.correlation, ["executionId", "turnId", "automationId", "jobId", "requestId"])) return invalid("invalid_request", "Correlação inválida.");
        for (const [key, item] of Object.entries(value.correlation)) {
            if (!safeText(item, 128) || !/^[A-Za-z0-9_.:-]+$/.test(item as string)) return invalid("invalid_request", `Correlação ${key} inválida.`);
        }
    }
    if (value.operation === "run") {
        const action = validateAction(value.action);
        if (!action.ok) return action;
        if (Buffer.byteLength(JSON.stringify(action.value), "utf8") > MAX_AUTOMATION_ACTION_BYTES) return invalid("payload_too_large", "Ação muito grande.");
    }
    return { ok: true, value: value as unknown as AutomationRequest };
}

/** Risco e capacidade derivados da AÇÃO — nunca do texto do SKILL.md. */
export function actionMetadata(action: AutomationAction): { capability: AutomationCapability; risk: AutomationRisk; effects: string[] } {
    switch (action.kind) {
        case "files.list": case "files.search": case "files.duplicates": case "files.inventory":
            return { capability: "files.read", risk: "low", effects: ["Leitura e listagem; nenhum arquivo é alterado."] };
        case "files.mkdir":
            return { capability: "files.write", risk: "moderate", effects: ["Cria um diretório."] };
        case "files.copy":
            return { capability: "files.write", risk: "moderate", effects: ["Cria cópias; origem preservada."] };
        case "files.rename": case "files.organize":
            return { capability: "files.move", risk: "moderate", effects: ["Renomeia/move entradas; nomes e caminhos mudam."] };
        case "files.move":
            return { capability: "files.move", risk: "high", effects: ["Move arquivos entre diretórios; caminhos mudam."] };
        case "files.delete":
            return { capability: "files.delete", risk: "high", effects: ["Exclui arquivos permanentemente do workspace autorizado."] };
        case "documents.inspect": case "documents.list":
            return { capability: "documents.read", risk: "low", effects: ["Leitura de metadados do workspace; nenhum documento é alterado."] };
        case "documents.create": case "documents.report": case "documents.edit": case "documents.export":
            return { capability: "documents.write", risk: "moderate", effects: ["Cria ou altera documentos no workspace privado."] };
        case "shell.run":
            return { capability: "shell.execute", risk: "high", effects: ["Executa comando nomeado autorizado com efeitos fora do Client."] };
        case "desktop.apps": case "desktop.processes": case "desktop.windows":
            return { capability: "desktop.inspect", risk: "low", effects: ["Consulta informação do desktop; nenhuma ação é disparada."] };
        case "desktop.open_app":
            return { capability: "desktop.open_app", risk: "low", effects: ["Abre um aplicativo autorizado."] };
        case "desktop.open_file":
            return { capability: "desktop.open_app", risk: "moderate", effects: ["Abre um arquivo com o aplicativo padrão."] };
        case "workflow.run":
            return { capability: "workflow.execute", risk: "moderate", effects: ["Executa múltiplas etapas autorizadas; cada etapa é validada e auditada."] };
    }
}
