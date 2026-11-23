import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configDir } from "../local-api/paths.ts";
import type { NotificationAction, NotificationEvent, NotificationRecord } from "./notification-contracts.ts";
import { resolveNotificationRoute } from "./notification-routes.ts";

/**
 * Tokens de ação: opacos (não carregam rota/ID em claro) e validáveis por HMAC.
 * Nenhuma ação executa comando, shell, arquivo ou URL livre — apenas navegação para rota da allowlist.
 */
export interface ActionSigner {
    create(input: {
        event: NotificationEvent;
        accountId: string;
        actionId: string;
        label: string;
        route: string;
    }): NotificationAction;
    verify(input: {
        token: string;
        record: NotificationRecord;
        accountId: string;
        now?: number;
    }): { ok: true; route: string; actionId: string } | { ok: false; reason: "invalid_action" | "expired" | "wrong_account" };
}

export function createActionSigner(secret: string): ActionSigner {
    function mac(input: { accountId: string; eventId: string; actionId: string; route: string; nonce: string }): string {
        return createHmac("sha256", secret)
            .update([input.accountId, input.eventId, input.actionId, input.route, input.nonce].join("|"))
            .digest("base64url");
    }

    return {
        create(input) {
            const route = resolveNotificationRoute(input.route);
            const nonce = randomBytes(18).toString("base64url");
            return {
                id: input.actionId,
                label: input.label.slice(0, 64),
                route,
                token: `n1_${nonce}.${mac({ accountId: input.accountId, eventId: input.event.id, actionId: input.actionId, route, nonce })}`,
            };
        },
        verify(input) {
            if (input.record.accountId !== input.accountId) return { ok: false, reason: "wrong_account" };
            if (input.record.expiresAt && new Date(input.record.expiresAt).getTime() <= (input.now ?? Date.now())) {
                return { ok: false, reason: "expired" };
            }
            const match = /^n1_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(input.token);
            if (!match) return { ok: false, reason: "invalid_action" };
            const [, nonce, provided] = match;
            const action = (input.record.actions ?? []).find((candidate) => candidate.token === input.token);
            if (!action) return { ok: false, reason: "invalid_action" };
            const route = resolveNotificationRoute(action.route);
            if (route !== action.route) return { ok: false, reason: "invalid_action" };
            const expected = mac({ accountId: input.accountId, eventId: input.record.id, actionId: action.id, route, nonce });
            const a = Buffer.from(provided);
            const b = Buffer.from(expected);
            if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "invalid_action" };
            return { ok: true, route, actionId: action.id };
        },
    };
}

/** Chave de ação usada pelo daemon. Nunca sai do processo (nem para o renderer). */
export function actionSecretPath(): string {
    return path.join(configDir(), "notification-actions.key");
}

/** Chave local persistida com 0600; rotations invalidam ações antigas (correto: são de curta duração). */
export function loadActionSecret(): string {
    const file = actionSecretPath();
    try {
        const existing = fs.readFileSync(file, "utf8").trim();
        if (/^[A-Za-z0-9_-]{43}$/.test(existing)) return existing;
    } catch {
        // primeira execução
    }
    const secret = randomBytes(32).toString("base64url");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, secret, { mode: 0o600 });
    if (process.platform !== "win32") fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, file);
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
    return secret;
}
