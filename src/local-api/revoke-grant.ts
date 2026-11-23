import { applyFileConfig, config } from "../config.ts";
import { isValidAutomationPolicy } from "../automation/automation-policy.ts";
import { loadFileConfig, patchFileConfig } from "./config-store.ts";

/**
 * C05: revogação de grant na política EFETIVA do proprietário.
 *
 * Um clique na UI nunca altera só um estado visual: o grant é removido do
 `config.json` (0600), validado com `isValidAutomationPolicy` e reaplicado ao
 * runtime (`applyFileConfig`), deixando de ser reidratado no próximo boot.
 */
export function revokeAutomationGrant(grantId: string): { ok: boolean; code?: string } {
    if (typeof grantId !== "string" || grantId.length > 128 || grantId.includes("..") || grantId.includes("/")
        || !/^[A-Za-z0-9_.:@-]+$/.test(grantId)) return { ok: false, code: "invalid_grant_id" };
    const current = loadFileConfig().automationPolicy;
    if (!current || !Array.isArray(current.grants)) return { ok: false, code: "no_policy" };
    const grants = current.grants.filter((grant) => grant.id !== grantId);
    if (grants.length === current.grants.length) return { ok: false, code: "grant_not_found" };
    const next = { ...current, grants };
    if (!isValidAutomationPolicy(next)) return { ok: false, code: "invalid_policy" };
    const result = patchFileConfig({ automationPolicy: next });
    if (!result.ok) return { ok: false, code: "write_failed" };
    applyFileConfig();
    // Confirma a aplicação no runtime efetivo: gravar o arquivo não basta.
    if (config.automationPolicy?.grants?.some((grant) => grant.id === grantId)) return { ok: false, code: "write_failed" };
    return { ok: true };
}
