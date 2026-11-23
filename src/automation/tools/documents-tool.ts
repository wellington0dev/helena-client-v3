import { dispatchDocumentCapability } from "../../local-documents/local-document-capabilities.ts";
import { canonicalWorkspace } from "../../local-documents/local-document-workspace.ts";
import { redact } from "../../telemetry.ts";
import { MAX_RESOURCES_IN_PREVIEW, type AutomationAction, type AutomationActionKind } from "../automation-contracts.ts";
import { outcomeError, type AutomationTool, type ToolContext, type ToolOutcome, type ToolPreviewData } from "../tool-context.ts";

/**
 * Office Automation sobre o Document Workspace existente.
 * Nunca reimplementa engines, CAS, tokens ou IDs: apenas traduz ações tipadas
 * para as capabilities documentais já homologadas pelo C02/C03.
 */

const SAFE_RESULT_KEYS = new Set(["documentId", "filename", "format", "mimeType", "size", "revision", "summary", "removed", "warnings"]);

function sanitizePayload(payload: unknown): Record<string, unknown> {
    if (!payload || typeof payload !== "object") return {};
    const input = payload as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
        if (SAFE_RESULT_KEYS.has(key)) out[key] = input[key];
        if (key === "document" && input.document && typeof input.document === "object") {
            const doc = input.document as Record<string, unknown>;
            for (const field of ["id", "filename", "format", "mimeType", "size", "revision"]) {
                if (doc[field] !== undefined) out[field] = doc[field];
            }
        }
        if (key === "documents" && Array.isArray(input.documents)) {
            out.count = input.documents.length;
        }
    }
    return out;
}

function failure(result: unknown): { code: string; message: string } | undefined {
    if (!result || typeof result !== "object") return undefined;
    const value = result as Record<string, unknown>;
    if (value.ok !== false) return undefined;
    const code = typeof value.code === "string" && /^[A-Z0-9_]{3,40}$/.test(value.code) ? value.code : "unavailable";
    const message = typeof value.error === "string" ? redact(value.error).slice(0, 240) : "Falha no Document Workspace.";
    return { code, message };
}

function resourceOf(action: AutomationAction, workspace: string): string {
    const target = action as { documentId?: string; workspaceId?: string };
    if (target.documentId) return `${workspace}:${target.documentId}`;
    return workspace;
}

function createPayload(action: Extract<AutomationAction, { kind: "documents.create" | "documents.report" }>): Record<string, unknown> {
    const workspace = canonicalWorkspace(action.workspaceId);
    if (action.format === "xlsx") {
        const rows = action.rows ?? [];
        return {
            format: "xlsx",
            workspaceId: workspace,
            filename: action.filename,
            sheets: [{ name: (action.title ?? "Relatório").slice(0, 31), rows }],
        };
    }
    return {
        format: "docx",
        workspaceId: workspace,
        filename: action.filename,
        title: action.title,
        content: action.content ?? "",
    };
}

function capabilityOf(action: AutomationAction): string {
    switch (action.kind) {
        case "documents.create":
        case "documents.report": return "document_workspace_create";
        case "documents.edit": return "document_workspace_edit";
        case "documents.export": return "document_workspace_export";
        case "documents.inspect": return "document_workspace_inspect";
        case "documents.list": return "document_workspace_list";
        default: return "";
    }
}

function payloadOf(action: AutomationAction): Record<string, unknown> {
    if (action.kind === "documents.create" || action.kind === "documents.report") return createPayload(action);
    const target = action as Extract<AutomationAction, { kind: "documents.edit" | "documents.export" | "documents.inspect" | "documents.list" }>;
    return {
        ...(target.workspaceId && { workspaceId: canonicalWorkspace(target.workspaceId) }),
        ...(target.documentId && { documentId: target.documentId }),
        ...(target.format && { format: target.format }),
        ...(target.operations && { operations: target.operations }),
        ...(target.expectedRevision !== undefined && { expectedRevision: target.expectedRevision }),
        ...(target.limit !== undefined && { limit: target.limit }),
    };
}

function effectsOf(kind: AutomationActionKind): string[] {
    switch (kind) {
        case "documents.create":
        case "documents.report": return ["Cria um documento no workspace privado com ID opaco e revisão."];
        case "documents.edit": return ["Aplica operações validadas ao documento, com verificação de revisão."];
        case "documents.export": return ["Gera uma nova representação do documento no workspace."];
        case "documents.inspect": return ["Lê metadados; não altera o documento."];
        case "documents.list": return ["Lista documentos do workspace autorizado; não altera nada."];
        default: return [];
    }
}

export const documentsTool: AutomationTool = {
    async preview(action): Promise<ToolPreviewData> {
        const workspace = canonicalWorkspace((action as { workspaceId?: string }).workspaceId);
        const resource = resourceOf(action, workspace);
        const documentId = (action as { documentId?: string }).documentId;
        return {
            checkResource: resource,
            resources: [resource, ...(documentId && documentId !== resource ? [documentId] : [])].slice(0, MAX_RESOURCES_IN_PREVIEW),
            itemCount: action.kind === "documents.list" ? (action as { limit?: number }).limit ?? 1 : 1,
            effects: effectsOf(action.kind),
            summary: (() => {
                switch (action.kind) {
                    case "documents.create": return `Criar documento ${action.format.toUpperCase()} "${action.filename}".`;
                    case "documents.report": return `Gerar relatório ${action.format.toUpperCase()} "${action.filename}".`;
                    case "documents.edit": return `Editar documento ${documentId ?? ""} no workspace privado.`;
                    case "documents.export": return `Exportar documento ${documentId ?? ""} para ${action.format ?? "formato definido"}.`;
                    case "documents.inspect": return `Inspecionar documento ${documentId ?? ""}.`;
                    case "documents.list": return "Listar documentos do workspace autorizado.";
                    default: return "Operação de documento.";
                }
            })(),
        };
    },

    async execute(action, context: ToolContext): Promise<ToolOutcome> {
        if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.");
        const preview = await this.preview(action, context);
        const check = context.authorize(preview.checkResource, action);
        if (!check.ok) return outcomeError(check.code, check.message, preview.resources);
        if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.");

        try {
            const raw = await dispatchDocumentCapability(capabilityOf(action), payloadOf(action));
            const failed = failure(raw);
            if (failed) return outcomeError(failed.code, failed.message, preview.resources);
            context.onActivity?.("Documento processado no workspace privado.");
            return {
                ok: true,
                result: sanitizePayload(raw),
                resources: preview.resources,
                itemCount: preview.itemCount,
                effects: preview.effects,
                summary: preview.summary,
            };
        } catch (error) {
            return outcomeError("unavailable", redact(error instanceof Error ? error.message : String(error)).slice(0, 240), preview.resources);
        }
    },
};
