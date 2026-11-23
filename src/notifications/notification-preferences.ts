import fs from "node:fs";
import path from "node:path";
import { configDir } from "../local-api/paths.ts";
import type { NotificationCategory, NotificationEvent } from "./notification-contracts.ts";

/**
 * Preferências locais por conta/categoria. Nada é sincronizado com a nuvem e nada é enviado ao
 * renderer além do próprio objeto de preferências (sem JWT, sem caminho de arquivo).
 */
export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = [
    "reminder", "automation", "document", "device", "approval", "system",
] as const;

export interface NotificationPreferences {
    version: 1;
    enabled: Record<NotificationCategory, boolean>;
    /** Exibição no notificador do SO — independente do histórico na central. */
    osEnabled: Record<NotificationCategory, boolean>;
    /** Dias de retenção do histórico por conta. */
    retentionDays: number;
    /** Teto de itens por conta (o mais antigo é descartado primeiro). */
    maxItems: number;
}

export function defaultPreferences(): NotificationPreferences {
    const enabled = {} as Record<NotificationCategory, boolean>;
    const osEnabled = {} as Record<NotificationCategory, boolean>;
    for (const category of NOTIFICATION_CATEGORIES) {
        enabled[category] = true;
        // Aprovação e lembretes são as únicas categorias com valor fora da janela aberta.
        osEnabled[category] = category === "approval" || category === "reminder" || category === "device" || category === "automation";
    }
    return { version: 1, enabled, osEnabled, retentionDays: 30, maxItems: 200 };
}

function isCategory(value: unknown): value is NotificationCategory {
    return typeof value === "string" && (NOTIFICATION_CATEGORIES as readonly string[]).includes(value);
}

export interface NotificationPreferencesStore {
    get(accountId: string): NotificationPreferences;
    patch(accountId: string, patch: Omit<Partial<NotificationPreferences>, "enabled" | "osEnabled"> & {
        enabled?: Partial<Record<NotificationCategory, boolean>>;
        osEnabled?: Partial<Record<NotificationCategory, boolean>>;
    }): { ok: true; preferences: NotificationPreferences } | { ok: false; errors: string[] };
    allows(accountId: string, event: NotificationEvent): boolean;
    allowsOs(accountId: string, event: NotificationEvent): boolean;
}

export function createPreferencesStore(options: { filePath?: string } = {}): NotificationPreferencesStore {
    const filePath = options.filePath ?? path.join(configDir(), "notification-preferences.json");
    let data: Record<string, NotificationPreferences> = read();

    function read(): Record<string, NotificationPreferences> {
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { accounts?: Record<string, unknown> } & Record<string, unknown>;
            const accounts = (parsed.accounts ?? parsed) as Record<string, unknown>;
            const result: Record<string, NotificationPreferences> = {};
            for (const [accountId, raw] of Object.entries(accounts)) {
                if (!raw || typeof raw !== "object") continue;
                const value = raw as Partial<NotificationPreferences>;
                const base = defaultPreferences();
                for (const category of NOTIFICATION_CATEGORIES) {
                    if (typeof value.enabled?.[category] === "boolean") base.enabled[category] = value.enabled[category] as boolean;
                    if (typeof value.osEnabled?.[category] === "boolean") base.osEnabled[category] = value.osEnabled[category] as boolean;
                }
                if (Number.isFinite(value.retentionDays)) base.retentionDays = clamp(value.retentionDays as number, 1, 365, 30);
                if (Number.isFinite(value.maxItems)) base.maxItems = clamp(value.maxItems as number, 10, 2000, 200);
                result[accountId] = base;
            }
            return result;
        } catch {
            return {};
        }
    }

    function persist(): void {
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
            const temporary = `${filePath}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify({ version: 1, accounts: data }), { mode: 0o600 });
            if (process.platform !== "win32") fs.chmodSync(temporary, 0o600);
            fs.renameSync(temporary, filePath);
            if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
        } catch {
            // Preferências são ajuste de UX: nunca derrubam o daemon por falha de disco.
        }
    }

    function sanitize(accountId: string): NotificationPreferences {
        const existing = data[accountId];
        if (existing) return existing;
        const created = defaultPreferences();
        data[accountId] = created;
        persist();
        return created;
    }

    return {
        get(accountId) {
            return structuredClone(sanitize(accountId));
        },
        patch(accountId, patch) {
            const current = sanitize(accountId);
            const errors: string[] = [];
            const next = structuredClone(current);
            if (patch.enabled) {
                for (const [key, value] of Object.entries(patch.enabled)) {
                    if (!isCategory(key) || typeof value !== "boolean") { errors.push(`enabled.${key}`); continue; }
                    next.enabled[key] = value;
                }
            }
            if (patch.osEnabled) {
                for (const [key, value] of Object.entries(patch.osEnabled)) {
                    if (!isCategory(key) || typeof value !== "boolean") { errors.push(`osEnabled.${key}`); continue; }
                    next.osEnabled[key] = value;
                }
            }
            if (patch.retentionDays !== undefined) {
                if (!Number.isFinite(patch.retentionDays) || patch.retentionDays < 1 || patch.retentionDays > 365) errors.push("retentionDays");
                else next.retentionDays = Math.floor(patch.retentionDays);
            }
            if (patch.maxItems !== undefined) {
                if (!Number.isFinite(patch.maxItems) || patch.maxItems < 10 || patch.maxItems > 2000) errors.push("maxItems");
                else next.maxItems = Math.floor(patch.maxItems);
            }
            if (errors.length > 0) return { ok: false, errors };
            data[accountId] = next;
            persist();
            return { ok: true, preferences: structuredClone(next) };
        },
        allows(accountId, event) {
            const prefs = sanitize(accountId);
            const category = event.category ?? "system";
            return prefs.enabled[category] !== false;
        },
        allowsOs(accountId, event) {
            const prefs = sanitize(accountId);
            const category = event.category ?? "system";
            return prefs.enabled[category] !== false && prefs.osEnabled[category] !== false;
        },
    };
}

function clamp(value: number, min: number, max: number, fallback: number): number {
    return Math.min(max, Math.max(min, Math.floor(Number.isFinite(value) ? value : fallback)));
}

/** Remove completamente a preferência de uma conta no logout. */
export function clearPreferencesForAccount(filePath: string | undefined, accountId: string): void {
    const target = filePath ?? path.join(configDir(), "notification-preferences.json");
    try {
        const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as Record<string, unknown>;
        const accounts = (parsed.accounts ?? parsed) as Record<string, unknown>;
        delete accounts[accountId];
        fs.writeFileSync(target, JSON.stringify({ version: 1, accounts }), { mode: 0o600 });
    } catch {
        // Arquivo inexistente/corrompido já equivale a "sem preferência".
    }
}
