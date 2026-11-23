import path from "node:path";
import {
    actionMetadata,
    ALL_AUTOMATION_CAPABILITIES,
    riskAtLeast,
    type AutomationAction,
    type AutomationCapability,
    type AutomationRisk,
} from "./automation-contracts.ts";

/**
 * Política EFETIVA de automação — gravada no config.json (0600) pelo proprietário.
 * Nenhum valor aqui pode ser inferido de SKILL.md: um manifesto declara apenas
 * REQUISITOS; a concessão é sempre uma decisão local do dono do computador.
 */

export interface AutomationGrant {
    id: string;
    ownerId: string;
    deviceId: string;
    skillId: string;
    capability: AutomationCapability;
    /** Pasta raiz (arquivos), `workspace:<id>` (documentos), chave nomeada (shell/app) ou `workflow:<id>`. */
    resource: string;
    maxRisk: AutomationRisk;
    actions: string[];
    enabled: boolean;
}

export interface NamedShellCommand {
    key: string;
    /** argv explícito — NUNCA uma string interpretada por shell. */
    argv: string[];
    description: string;
    cwd?: string;
    timeoutMs?: number;
}

export interface NamedDesktopApp {
    key: string;
    executable: string;
    args?: string[];
    description: string;
}

export interface AutomationPolicySettings {
    enabled: boolean;
    grants: AutomationGrant[];
    shellCommands: NamedShellCommand[];
    desktopApps: NamedDesktopApp[];
}

export const DEFAULT_AUTOMATION_POLICY: AutomationPolicySettings = {
    enabled: false,
    grants: [],
    shellCommands: [],
    desktopApps: [],
};

export interface AutomationEvaluationInput {
    ownerId?: string;
    deviceId: string;
    skillId?: string;
    action: AutomationAction;
    /** Recurso canônico (path real, ID lógico ou chave nomeada) já validado pela ferramenta. */
    resource: string;
}

export type AutomationEvaluation =
    | { ok: true; grantId: string; risk: AutomationRisk }
    | { ok: false; code: "policy_disabled" | "permission_denied" | "risk_not_allowed" | "invalid_resource"; message: string };

const RISKS: readonly AutomationRisk[] = ["low", "moderate", "high"];

export function isValidAutomationPolicy(value: unknown): value is AutomationPolicySettings {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const v = value as Partial<AutomationPolicySettings>;
    if (typeof v.enabled !== "boolean" || !Array.isArray(v.grants) || !Array.isArray(v.shellCommands) || !Array.isArray(v.desktopApps)) return false;
    if (v.grants.length > 200 || v.shellCommands.length > 50 || v.desktopApps.length > 50) return false;
    const idOk = (x: unknown) => typeof x === "string" && x.length > 0 && x.length <= 128 && /^[A-Za-z0-9_.:@/-]+$/.test(x);
    if (!v.grants.every((g) => g && typeof g === "object"
        && idOk(g.id) && idOk(g.ownerId) && idOk(g.deviceId) && idOk(g.skillId)
        && ALL_AUTOMATION_CAPABILITIES.includes(g.capability)
        && typeof g.resource === "string" && g.resource.length > 0 && g.resource.length <= 1024
        && RISKS.includes(g.maxRisk) && Array.isArray(g.actions) && g.actions.length <= 40
        && g.actions.every((a) => typeof a === "string" && a.length <= 64) && typeof g.enabled === "boolean")) return false;
    if (!v.shellCommands.every((c) => c && typeof c === "object"
        && idOk(c.key) && Array.isArray(c.argv) && c.argv.length > 0 && c.argv.length <= 16
        && c.argv.every((a) => typeof a === "string" && a.length > 0 && a.length <= 256 && !/[\u0000-\u001f\u007f]/.test(a))
        && typeof c.description === "string" && c.description.length <= 200
        && (c.cwd === undefined || (typeof c.cwd === "string" && c.cwd.length <= 1024))
        && (c.timeoutMs === undefined || (typeof c.timeoutMs === "number" && c.timeoutMs >= 100 && c.timeoutMs <= 120_000)))) return false;
    if (!v.desktopApps.every((a) => a && typeof a === "object"
        && idOk(a.key) && typeof a.executable === "string" && /^[A-Za-z0-9_./\\-]{1,256}$/.test(a.executable)
        && typeof a.description === "string" && a.description.length <= 200
        && (a.args === undefined || (Array.isArray(a.args) && a.args.length <= 8 && a.args.every((x) => typeof x === "string" && x.length <= 128 && !/[\u0000-\u001f\u007f]/.test(x)))))) return false;
    return true;
}

function resourceMatches(grant: AutomationGrant, input: AutomationEvaluationInput): boolean {
    const wanted = input.resource;
    if (grant.capability.startsWith("files.")) {
        if (grant.resource === "*") return true;
        const base = path.resolve(grant.resource.startsWith("~") ? path.join(process.env.HOME ?? "", grant.resource.slice(1)) : grant.resource);
        const canonical = path.resolve(wanted);
        return canonical === base || canonical.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
    }
    if (grant.capability.startsWith("documents.")) {
        return grant.resource === wanted || grant.resource === "workspace:*";
    }
    return grant.resource === wanted || grant.resource === "*";
}

/**
 * Avalia a política. Falha fechada: sem grant válido, nega. `ownerId` ausente
 * (daemon sem sessão) nunca satisfaz um grant com owner específico.
 */
export function evaluateAutomationPolicy(settings: AutomationPolicySettings | undefined, input: AutomationEvaluationInput): AutomationEvaluation {
    if (!settings?.enabled) return { ok: false, code: "policy_disabled", message: "Automações locais estão desativadas nesta máquina." };
    const meta = actionMetadata(input.action);
    const risk = input.action.kind === "workflow.run" ? "moderate" : meta.risk;
    if (!input.resource) return { ok: false, code: "invalid_resource", message: "Recurso não informado." };
    for (const grant of settings.grants) {
        if (!grant.enabled) continue;
        if (grant.ownerId !== "*" && (!input.ownerId || grant.ownerId !== input.ownerId)) continue;
        if (grant.deviceId !== "*" && grant.deviceId !== input.deviceId) continue;
        if (grant.skillId !== "*" && (!input.skillId || grant.skillId !== input.skillId)) continue;
        if (grant.capability !== meta.capability) continue;
        if (!grant.actions.includes("*") && !grant.actions.includes(input.action.kind)) continue;
        if (!riskAtLeast(grant.maxRisk, risk)) continue;
        if (!resourceMatches(grant, input)) continue;
        return { ok: true, grantId: grant.id, risk };
    }
    return { ok: false, code: "permission_denied", message: "Operação não autorizada pela política desta máquina." };
}

/** Visão segura para UI/backend: nunca devolve segredos nem caminhos de config. */
export function publicAutomationPolicy(settings: AutomationPolicySettings | undefined): AutomationPolicySettings {
    const value = settings ?? DEFAULT_AUTOMATION_POLICY;
    return structuredClone(value);
}
