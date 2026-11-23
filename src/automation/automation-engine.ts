import { createHash, randomUUID } from "node:crypto";
import { redact } from "../telemetry.ts";
import {
    AUTOMATION_CAPABILITY,
    AUTOMATION_TIMEOUT_MS,
    AUTOMATION_PROTOCOL_VERSION,
    ALL_AUTOMATION_CAPABILITIES,
    BATCH_PREVIEW_THRESHOLD,
    MAX_RESOURCES_IN_PREVIEW,
    actionMetadata,
    riskAtLeast,
    validateAutomationRequest,
    type AutomationAction,
    type AutomationActionKind,
    type AutomationCorrelation,
    type AutomationDescribe,
    type AutomationHistoryEntry,
    type AutomationRequest,
    type AutomationRunResult,
    type AutomationStatus,
} from "./automation-contracts.ts";
import { evaluateAutomationPolicy, type AutomationPolicySettings } from "./automation-policy.ts";
import type { ApprovalManager } from "./automation-approvals.ts";
import type { AutomationRegistry } from "./automation-registry.ts";
import { outcomeError, type AutomationTool, type ToolContext } from "./tool-context.ts";

/**
 * Orquestrador local de automação. NÃO é um Agent Loop: não interpreta linguagem,
 * não escolhe ferramentas por texto, não agenda e não fala com o backend sozinho.
 * Ele apenas valida → autoriza → (opcionalmente) pede aprovação → executa → registra.
 */
export interface AutomationEngineOptions {
    registry: AutomationRegistry;
    approvals: ApprovalManager;
    tools: Map<AutomationActionKind, AutomationTool>;
    policy: () => AutomationPolicySettings | undefined;
    accountId: () => string | undefined;
    deviceId: () => string | undefined;
    onActivity?: (message: string) => void;
    onHistory?: (entry: AutomationHistoryEntry) => void;
}

export interface AutomationEngine {
    describe(): AutomationDescribe;
    run(request: AutomationRequest, now?: Date): Promise<AutomationRunResult>;
    history(limit?: number): AutomationHistoryEntry[];
}

const MAX_HISTORY = 200;

function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

function correlationJson(correlation?: AutomationCorrelation): string {
    return stableJson(correlation ?? {});
}

function publicError(code: string, message: string, executionId: string, actionKind: AutomationActionKind): AutomationRunResult {
    return {
        ok: false,
        status: code === "cancelled" ? "cancelled" : code === "approval_rejected" ? "rejected" : "failed",
        executionId,
        actionKind,
        errorCode: code,
        error: redact(message).slice(0, 240),
    };
}

export function createAutomationEngine(options: AutomationEngineOptions): AutomationEngine {
    const history: AutomationHistoryEntry[] = [];

    function record(entry: AutomationHistoryEntry): void {
        history.unshift(entry);
        while (history.length > MAX_HISTORY) history.pop();
        options.onHistory?.(entry);
    }

    function authorizeFactory(
        accountId: string | undefined,
        deviceId: string,
        skillId: string | undefined,
        action: AutomationAction,
    ): ToolContext["authorize"] {
        return (resource) => {
            const result = evaluateAutomationPolicy(options.policy(), {
                ownerId: accountId,
                deviceId,
                skillId,
                action,
                resource,
            });
            return result.ok ? { ok: true } : { ok: false, code: result.code, message: result.message };
        };
    }

    return {
        describe() {
            return {
                version: AUTOMATION_PROTOCOL_VERSION,
                capabilities: ALL_AUTOMATION_CAPABILITIES,
                operations: [...options.tools.keys()],
                platform: process.platform,
                skills: options.registry.list().map((skill) => ({
                    skillId: skill.skillId,
                    status: skill.status === "invalid_manifest" ? "instruction_only" : skill.status,
                    requiredCapabilities: skill.requiredCapabilities,
                    platformSupport: skill.platforms,
                    ...(skill.reason && { reason: skill.reason }),
                })),
            };
        },

        async run(request, now = new Date()) {
            const parsed = validateAutomationRequest(request);
            if (!parsed.ok) {
                return publicError(parsed.code, parsed.message, request.correlation?.executionId ?? `exec_${randomUUID()}`, "workflow.run");
            }
            const valid = parsed.value;
            if (valid.operation !== "run" || !valid.action) {
                return publicError("invalid_request", "Operação não suportada pelo executor.", valid.correlation?.executionId ?? `exec_${randomUUID()}`, "workflow.run");
            }

            const action = valid.action;
            const meta = actionMetadata(action);
            const actionKind = action.kind;
            const executionId = valid.correlation?.executionId ?? `exec_${randomUUID()}`;
            const skillId = valid.skillId;
            const origin = valid.origin ?? "manual";
            const accountId = options.accountId();
            const deviceId = options.deviceId() ?? "";

            if (!accountId || !deviceId) {
                return publicError("permission_denied", "Identidade local indisponível para automação.", executionId, actionKind);
            }
            if ((origin === "agent" || origin === "automation") && !skillId) {
                return publicError("permission_denied", "Execução por agente exige uma skill identificada.", executionId, actionKind);
            }
            if (skillId) {
                const skill = options.registry.executable(skillId);
                if (!skill.ok) return publicError(skill.code, skill.reason, executionId, actionKind);
                if (!skill.skill.requiredCapabilities.includes(meta.capability)) {
                    return publicError("permission_denied", "A skill não declara a capacidade exigida por esta ação.", executionId, actionKind);
                }
            }

            const tool = options.tools.get(actionKind);
            if (!tool) return publicError("invalid_action", "Executor indisponível para esta ação.", executionId, actionKind);

            const paramsHash = createHash("sha256").update(stableJson({ action, skillId, origin })).digest("hex");
            const actionJson = stableJson(action);
            const corrJson = correlationJson(valid.correlation);
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), AUTOMATION_TIMEOUT_MS);
            const previewContext: ToolContext = {
                signal: controller.signal,
                ownerId: accountId,
                deviceId,
                skillId,
                authorize: () => ({ ok: true }),
            };

            let previewData;
            try {
                previewData = await tool.preview(action, previewContext);
            } catch (error) {
                clearTimeout(timer);
                return publicError("unavailable", error instanceof Error ? error.message : "Falha ao descrever a operação.", executionId, actionKind);
            }
            const risk = action.kind === "workflow.run" ? "moderate" : previewData.risk ?? meta.risk;

            const gate = evaluateAutomationPolicy(options.policy(), {
                ownerId: accountId,
                deviceId,
                skillId,
                action,
                resource: previewData.checkResource,
            });
            if (!gate.ok) {
                clearTimeout(timer);
                return publicError(gate.code, gate.message, executionId, actionKind);
            }

            const needsApproval = riskAtLeast(risk, "moderate")
                || origin !== "manual"
                || previewData.itemCount >= BATCH_PREVIEW_THRESHOLD;

            let approved = false;
            if (needsApproval) {
                if (!valid.approvalToken) {
                    const preview = options.approvals.create({
                        skillId,
                        actionKind,
                        paramsHash,
                        actionJson,
                        origin,
                        correlationJson: corrJson,
                        accountId,
                        deviceId,
                        resources: previewData.resources,
                        itemCount: previewData.itemCount,
                        effects: previewData.effects,
                        summary: previewData.summary,
                        risk,
                    }, now);
                    clearTimeout(timer);
                    record({
                        executionId,
                        actionKind,
                        ...(skillId && { skillId }),
                        origin,
                        status: "awaiting_approval",
                        risk,
                        startedAt: now.toISOString(),
                        summary: preview.summary,
                        correlation: valid.correlation,
                    });
                    options.onActivity?.("Automação aguardando sua aprovação.");
                    return { ok: false, status: "awaiting_approval", executionId, actionKind, preview };
                }
                const check = options.approvals.consume(valid.approvalToken, {
                    accountId,
                    deviceId,
                    skillId,
                    actionKind,
                    paramsHash,
                    actionJson,
                    correlationJson: corrJson,
                }, now);
                if (!check.ok) {
                    clearTimeout(timer);
                    return publicError(check.code, "Aprovação inválida, expirada ou já usada.", executionId, actionKind);
                }
                approved = true;
            } else if (valid.approvalToken) {
                clearTimeout(timer);
                return publicError("invalid_request", "Esta operação não aceita token de aprovação.", executionId, actionKind);
            }

            const context: ToolContext = {
                signal: controller.signal,
                ownerId: accountId,
                deviceId,
                skillId,
                authorize: authorizeFactory(accountId, deviceId, skillId, action),
                onActivity: (message) => options.onActivity?.(message),
                timeoutMs: AUTOMATION_TIMEOUT_MS,
            };

            const entry: AutomationHistoryEntry = {
                executionId,
                actionKind,
                ...(skillId && { skillId }),
                origin,
                status: "running",
                risk,
                startedAt: now.toISOString(),
                summary: previewData.summary.slice(0, 300),
                correlation: valid.correlation,
            };
            record(entry);

            try {
                const outcome = await tool.execute(action, context);
                clearTimeout(timer);
                const status: AutomationStatus = outcome.ok ? "completed" : controller.signal.aborted ? "cancelled" : "failed";
                const finishedAt = new Date().toISOString();
                const index = history.findIndex((item) => item.executionId === executionId);
                if (index >= 0) history[index] = {
                    ...history[index]!,
                    status,
                    finishedAt,
                    ...(outcome.errorCode && { errorCode: outcome.errorCode }),
                };
                options.onHistory?.(history[index] ?? entry);
                options.onActivity?.(outcome.ok ? "Automação concluída." : "Automação falhou; detalhes no histórico.");
                return {
                    ok: outcome.ok,
                    status: outcome.ok ? "completed" : status,
                    executionId,
                    actionKind,
                    ...(outcome.result !== undefined && { result: outcome.result }),
                    ...(outcome.steps && { steps: outcome.steps }),
                    ...(outcome.errorCode && { errorCode: outcome.errorCode }),
                    ...(outcome.error && { error: outcome.error }),
                };
            } catch (error) {
                clearTimeout(timer);
                const code = controller.signal.aborted ? "cancelled" : "unavailable";
                const index = history.findIndex((item) => item.executionId === executionId);
                if (index >= 0) history[index] = {
                    ...history[index]!,
                    status: code === "cancelled" ? "cancelled" : "failed",
                    finishedAt: new Date().toISOString(),
                    errorCode: code,
                };
                return publicError(code, error instanceof Error ? error.message : "Falha inesperada na automação.", executionId, actionKind);
            } finally {
                if (approved) {
                    // Token já consumido: a aprovação não pode ser reutilizada em Nova execução.
                }
                controller.abort();
            }
        },

        history(limit = 50) {
            const bounded = Math.max(1, Math.min(limit, MAX_HISTORY));
            return history.slice(0, bounded).map((entry) => ({
                ...entry,
                summary: entry.summary.slice(0, MAX_RESOURCES_IN_PREVIEW * 8),
            }));
        },
    };
}
