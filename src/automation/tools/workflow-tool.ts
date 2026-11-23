import {
    AUTOMATION_TIMEOUT_MS,
    MAX_RESOURCES_IN_PREVIEW,
    MAX_WORKFLOW_STEPS,
    riskAtLeast,
    type AutomationAction,
    type AutomationActionKind,
    type AutomationRisk,
    type AutomationStepResult,
    type WorkflowAction,
    type WorkflowStep,
} from "../automation-contracts.ts";
import { outcomeError, type AutomationTool, type ToolContext, type ToolOutcome, type ToolPreviewData } from "../tool-context.ts";

/**
 * Workflow Automation = composição de etapas JÁ TIPADAS E AUTORIZADAS.
 * Não há eval, Function, interpretador de expressões, script embutido nem
 * gatilho persistente: isto é um loop sobre dados validados, com abort real
 * e reautorização de cada etapa.
 */
export type WorkflowToolMap = Map<AutomationActionKind, AutomationTool>;

const DEFAULT_TOOLS: WorkflowToolMap = new Map();

export function registerAutomationTool(kind: AutomationActionKind, tool: AutomationTool): void {
    DEFAULT_TOOLS.set(kind, tool);
}

function stepAction(step: WorkflowStep): AutomationAction {
    return step.action;
}

function stepRisk(tools: WorkflowToolMap, step: WorkflowStep): AutomationRisk {
    const tool = tools.get(step.action.kind);
    if (!tool) return "high";
    const declared = (step.action as AutomationAction & { risk?: AutomationRisk }).risk;
    if (declared && ["low", "moderate", "high"].includes(declared)) return declared;
    return "moderate";
}

function aggregateRisk(tools: WorkflowToolMap, action: WorkflowAction): AutomationRisk {
    let risk: AutomationRisk = "low";
    for (const step of action.steps) if (riskAtLeast(stepRisk(tools, step), risk)) risk = stepRisk(tools, step);
    return risk;
}

export function createWorkflowTool(tools: WorkflowToolMap): AutomationTool {
    return {
        async preview(action, context): Promise<ToolPreviewData> {
            const workflow = action as WorkflowAction;
            const resources: string[] = [];
            const effects: string[] = [`Executa ${workflow.steps.length} etapas tipadas, cada uma reautorizada antes do efeito.`];
            for (const step of workflow.steps) {
                if (resources.length >= MAX_RESOURCES_IN_PREVIEW) break;
                const tool = tools.get(step.action.kind);
                if (!tool) {
                    resources.push(`indisponível:${step.action.kind}`);
                    effects.push(`Etapa "${step.id}" não possui executor instalado.`);
                    continue;
                }
                try {
                    const stepPreview = await tool.preview(stepAction(step), context);
                    resources.push(...stepPreview.resources.map((resource) => `${step.id}:${resource}`));
                    effects.push(...stepPreview.effects.map((effect) => `${step.id}: ${effect}`));
                } catch {
                    resources.push(`erro:${step.id}`);
                    effects.push(`Etapa "${step.id}" não pôde ser descrita.`);
                }
            }
            return {
                checkResource: `workflow:${workflow.name}`,
                resources: [...new Set(resources)].slice(0, MAX_RESOURCES_IN_PREVIEW),
                itemCount: Math.min(workflow.steps.length, MAX_WORKFLOW_STEPS),
                effects: effects.slice(0, 12),
                summary: `Executar workflow "${workflow.name}" com ${workflow.steps.length} etapas autorizadas.`,
                risk: aggregateRisk(tools, workflow),
            };
        },

        async execute(action, context: ToolContext): Promise<ToolOutcome> {
            if (context.signal.aborted) return outcomeError("cancelled", "Operação cancelada.");
            const workflow = action as WorkflowAction;
            const preview = await this.preview(action, context);
            const gate = context.authorize(preview.checkResource, action);
            if (!gate.ok) return outcomeError(gate.code, gate.message, preview.resources);

            const steps: AutomationStepResult[] = [];
            let succeeded = 0;
            let failed = 0;

            for (const step of workflow.steps) {
                if (context.signal.aborted) break;
                const tool = tools.get(step.action.kind);
                if (!tool) {
                    steps.push({ id: step.id, kind: step.action.kind, status: "failed", errorCode: "invalid_action" });
                    failed++;
                    if (step.onError !== "continue") break;
                    continue;
                }

                let stepPreview: ToolPreviewData;
                try {
                    stepPreview = await tool.preview(stepAction(step), context);
                } catch {
                    steps.push({ id: step.id, kind: step.action.kind, status: "failed", errorCode: "invalid_action" });
                    failed++;
                    if (step.onError !== "continue") break;
                    continue;
                }

                const authorization = context.authorize(stepPreview.checkResource, step.action);
                if (!authorization.ok) {
                    steps.push({ id: step.id, kind: step.action.kind, status: "failed", errorCode: authorization.code });
                    failed++;
                    if (step.onError !== "continue") break;
                    continue;
                }

                const controller = new AbortController();
                const onAbort = (): void => controller.abort();
                context.signal.addEventListener("abort", onAbort, { once: true });
                const timeout = setTimeout(() => controller.abort(), Math.min(step.timeoutMs ?? AUTOMATION_TIMEOUT_MS, AUTOMATION_TIMEOUT_MS));
                const stepContext: ToolContext = {
                    ...context,
                    signal: controller.signal,
                    onActivity: (message) => context.onActivity?.(message.slice(0, 160)),
                };
                try {
                    const outcome = await tool.execute(step.action, stepContext);
                    if (outcome.ok) {
                        succeeded++;
                        steps.push({ id: step.id, kind: step.action.kind, status: "completed", result: outcome.result });
                    } else {
                        failed++;
                        steps.push({ id: step.id, kind: step.action.kind, status: "failed", errorCode: outcome.errorCode ?? "unavailable" });
                        if (step.onError !== "continue") break;
                    }
                } catch (error) {
                    failed++;
                    steps.push({
                        id: step.id,
                        kind: step.action.kind,
                        status: "failed",
                        errorCode: error instanceof Error && error.name === "AbortError" ? "cancelled" : "unavailable",
                    });
                    if (step.onError !== "continue") break;
                } finally {
                    clearTimeout(timeout);
                    context.signal.removeEventListener("abort", onAbort);
                }
            }

            if (context.signal.aborted && succeeded === 0) return outcomeError("cancelled", "Workflow cancelado.", preview.resources);
            const cancelled = context.signal.aborted;
            for (const step of workflow.steps) {
                if (steps.some((item) => item.id === step.id)) continue;
                steps.push({ id: step.id, kind: step.action.kind, status: cancelled ? "cancelled" : "skipped" });
            }
            return {
                ok: succeeded > 0,
                ...(succeeded === 0 && failed > 0 ? { errorCode: "partial_failure", error: "Nenhuma etapa foi concluída." } : {}),
                ...(cancelled && succeeded === 0 ? { errorCode: "cancelled", error: "Workflow cancelado." } : {}),
                result: { succeeded, failed, total: workflow.steps.length, cancelled },
                steps,
                resources: preview.resources,
                itemCount: workflow.steps.length,
                effects: preview.effects,
                summary: preview.summary,
                partial: failed > 0 && succeeded > 0,
            };
        },
    };
}

export const workflowTool = createWorkflowTool(DEFAULT_TOOLS);
