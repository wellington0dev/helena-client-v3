import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { loadActionSecret } from "../notifications/notification-actions.ts";
import {
    APPROVAL_TTL_MS,
    MAX_RESOURCES_IN_PREVIEW,
    type AutomationActionKind,
    type AutomationPreview,
    type AutomationRequest,
    type AutomationRisk,
} from "./automation-contracts.ts";

/**
 * Aprovação vinculada a PARÂMETROS, não a intenção genérica.
 *
 * - token é opaco (HMAC) e de uso único;
 * - qualquer mudança em ação, skill, paramsHash, recursos, owner ou device invalida;
 * - expira em APPROVAL_TTL_MS;
 * - `approveById` é usado apenas pela API LOCAL autenticada do dono: o token nunca
 *   precisa aparecer no renderer.
 */
export interface ApprovalBinding {
    preview: AutomationPreview;
    accountId: string;
    deviceId: string;
    token: string;
    actionJson: string;
    origin: AutomationRequest["origin"];
    correlationJson: string;
    approvedByOwner: boolean;
    consumed: boolean;
}

export type ApprovalCheck =
    | { ok: true; binding: ApprovalBinding }
    | { ok: false; code: "approval_required" | "approval_stale" | "approval_expired" | "approval_rejected" | "invalid_request" };

export interface ApprovalManager {
    create(input: {
        skillId?: string;
        actionKind: AutomationActionKind;
        paramsHash: string;
        actionJson: string;
        origin: AutomationRequest["origin"];
        correlationJson: string;
        accountId: string;
        deviceId: string;
        resources: string[];
        itemCount: number;
        effects: string[];
        summary: string;
        risk: AutomationRisk;
    }, now?: Date): AutomationPreview;
    list(): AutomationPreview[];
    get(previewId: string): ApprovalBinding | undefined;
    approveById(previewId: string, accountId: string): { ok: true; token: string } | { ok: false; code: string };
    rejectById(previewId: string, accountId: string): boolean;
    consume(token: string, expected: {
        accountId: string;
        deviceId: string;
        skillId?: string;
        actionKind: AutomationActionKind;
        paramsHash: string;
        actionJson: string;
        correlationJson: string;
    }, now?: Date): ApprovalCheck;
}

function mac(input: { previewId: string; paramsHash: string; actionKind: string; accountId: string; deviceId: string; expiresAt: string; nonce: string }): string {
    return createHmac("sha256", loadActionSecret())
        .update([
            input.previewId, input.paramsHash, input.actionKind,
            input.accountId, input.deviceId, input.expiresAt, input.nonce,
        ].join("|"))
        .digest("base64url");
}

const MAX_PENDING = 64;

export function createApprovalManager(): ApprovalManager {
    const pending = new Map<string, ApprovalBinding>();

    function trim(): void {
        while (pending.size > MAX_PENDING) {
            const oldest = [...pending.values()].sort((a, b) => a.preview.expiresAt.localeCompare(b.preview.expiresAt))[0];
            if (!oldest) return;
            pending.delete(oldest.preview.previewId);
        }
    }

    return {
        create(input, now = new Date()) {
            const previewId = `ap_${randomBytes(16).toString("hex")}`;
            const nonce = randomBytes(12).toString("base64url");
            const expiresAt = new Date(now.getTime() + APPROVAL_TTL_MS).toISOString();
            const token = `a1_${nonce}.${mac({ previewId, paramsHash: input.paramsHash, actionKind: input.actionKind, accountId: input.accountId, deviceId: input.deviceId, expiresAt, nonce })}`;
            const preview: AutomationPreview = {
                previewId,
                ...(input.skillId && { skillId: input.skillId }),
                actionKind: input.actionKind,
                paramsHash: input.paramsHash,
                summary: input.summary.slice(0, 500),
                resources: input.resources.slice(0, MAX_RESOURCES_IN_PREVIEW).map((resource) => resource.slice(0, 512)),
                itemCount: input.itemCount,
                effects: input.effects.slice(0, 10).map((effect) => effect.slice(0, 240)),
                risk: input.risk,
                expiresAt,
                requiresConfirmation: true,
            };
            pending.set(previewId, {
                preview,
                accountId: input.accountId,
                deviceId: input.deviceId,
                token,
                actionJson: input.actionJson,
                origin: input.origin,
                correlationJson: input.correlationJson,
                approvedByOwner: false,
                consumed: false,
            });
            trim();
            return preview;
        },
        list() {
            return [...pending.values()].map((binding) => binding.preview);
        },
        get(previewId) {
            return pending.get(previewId);
        },
        approveById(previewId, accountId) {
            const binding = pending.get(previewId);
            // Já executada/recusada: nunca devolver o token de uma prévia consumida.
            if (!binding || binding.consumed) return { ok: false, code: "not_found" };
            if (binding.accountId !== accountId) return { ok: false, code: "wrong_account" };
            if (new Date(binding.preview.expiresAt).getTime() <= Date.now()) return { ok: false, code: "approval_expired" };
            binding.approvedByOwner = true;
            return { ok: true, token: binding.token };
        },
        rejectById(previewId, accountId) {
            const binding = pending.get(previewId);
            if (!binding || binding.accountId !== accountId) return false;
            binding.consumed = true;
            pending.delete(previewId);
            return true;
        },
        consume(token, expected, now = new Date()) {
            const match = /^a1_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
            if (!match) return { ok: false, code: "invalid_request" } as const;
            const [, nonce, provided] = match;
            const preview = [...pending.values()].find((binding) => binding.token === token)?.preview;
            if (!preview) return { ok: false, code: "approval_stale" } as const;
            const binding = pending.get(preview.previewId);
            if (!binding || binding.consumed) return { ok: false, code: "approval_stale" } as const;
            if (binding.accountId !== expected.accountId || binding.deviceId !== expected.deviceId) return { ok: false, code: "approval_stale" } as const;
            if (preview.actionKind !== expected.actionKind || binding.actionJson !== expected.actionJson) return { ok: false, code: "approval_stale" } as const;
            if (binding.preview.paramsHash !== expected.paramsHash || (binding.preview.skillId ?? "") !== (expected.skillId ?? "")) return { ok: false, code: "approval_stale" } as const;
            if (binding.correlationJson !== expected.correlationJson) return { ok: false, code: "approval_stale" } as const;
            // C06: possuir o token da prévia não equivale à aprovação do dono. O token só
            // é liberado por `approveById` (API local autenticada); exigir o flag aqui
            // impede consumir uma prévia ainda pendente se o token vazar para o renderer.
            // Fica depois das validações de vínculo para não trocar `approval_stale` por
            // `approval_required` quando os parâmetros foram alterados.
            if (!binding.approvedByOwner) return { ok: false, code: "approval_required" } as const;
            if (new Date(preview.expiresAt).getTime() <= now.getTime()) {
                pending.delete(preview.previewId);
                return { ok: false, code: "approval_expired" } as const;
            }
            const expectedMac = mac({
                previewId: preview.previewId,
                paramsHash: preview.paramsHash,
                actionKind: preview.actionKind,
                accountId: binding.accountId,
                deviceId: binding.deviceId,
                expiresAt: preview.expiresAt,
                nonce: nonce!,
            });
            const a = Buffer.from(provided!);
            const b = Buffer.from(expectedMac);
            if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, code: "approval_stale" } as const;
            binding.consumed = true;
            pending.delete(preview.previewId);
            return { ok: true, binding } as const;
        },
    };
}
