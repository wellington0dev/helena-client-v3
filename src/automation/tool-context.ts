import type {
    AutomationAction,
    AutomationRisk,
    AutomationStepResult,
} from "./automation-contracts.ts";

/** Contexto injetado pelo runtime — a ferramenta nunca lê skill/backend diretamente. */
export interface ToolContext {
    signal: AbortSignal;
    ownerId?: string;
    deviceId: string;
    skillId?: string;
    onActivity?: (message: string) => void;
    /** Revalida a política para CADA recurso antes de qualquer mutação. */
    authorize: (resource: string, action: AutomationAction) => { ok: true } | { ok: false; code: string; message: string };
    timeoutMs?: number;
}

export interface ToolPreviewData {
    /** Recurso usado na avaliação central (path canônico, ID lógico ou chave nomeada). */
    checkResource: string;
    /** Recursos afetados (no máximo MAX_RESOURCES_IN_PREVIEW são devolvidos ao chamador). */
    resources: string[];
    itemCount: number;
    effects: string[];
    summary: string;
    risk?: AutomationRisk;
}

export interface ToolOutcome {
    ok: boolean;
    result?: unknown;
    errorCode?: string;
    error?: string;
    resources: string[];
    itemCount: number;
    effects: string[];
    summary: string;
    /** true quando pelo menos uma parte falhou mas outra terminou. */
    partial?: boolean;
    /** Resultado detalhado por etapa, quando a ferramenta é um workflow. */
    steps?: AutomationStepResult[];
}

export interface AutomationTool {
    /** SEM efeito colateral: enumera e descreve; chamado antes da autorização. */
    preview(action: AutomationAction, context: ToolContext): Promise<ToolPreviewData>;
    /** Executa somente após autorização; revalida cada recurso. */
    execute(action: AutomationAction, context: ToolContext): Promise<ToolOutcome>;
}

export function outcomeError(code: string, message: string, resources: string[] = []): ToolOutcome {
    return { ok: false, errorCode: code, error: message, resources, itemCount: 0, effects: [], summary: message };
}
