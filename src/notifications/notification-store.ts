import fs from "node:fs";
import path from "node:path";
import { configDir } from "../local-api/paths.ts";
import {
    isExpired,
    toNotificationRecord,
    withStage,
    type NotificationAction,
    type NotificationEvent,
    type NotificationRecord,
    type NotificationStage,
} from "./notification-contracts.ts";

/**
 * Histórico local, isolado por conta. Arquivo único com escrita atômica e 0600, mesmo padrão do
 * execution-outbox. Nenhum JWT, credential, documento integral ou texto de ferramenta entra aqui:
 * o evento já chega redigido e sensível é reduzido antes dos adaptadores.
 */
export interface NotificationQuery {
    limit?: number;
    offset?: number;
    unreadOnly?: boolean;
    includeExpired?: boolean;
}

export interface HistoryStore {
    put(event: NotificationEvent, at?: string): NotificationRecord;
    update(record: NotificationRecord): void;
    list(accountId: string): NotificationEvent[];
    mark(eventId: string, delivered: boolean): void;
    // --- adições C03 ---
    page(accountId: string, query?: NotificationQuery): { items: NotificationRecord[]; total: number };
    get(accountId: string, eventId: string): NotificationRecord | undefined;
    byDedupe(accountId: string, dedupeKey: string): NotificationRecord | undefined;
    advance(accountId: string, eventId: string, stage: NotificationStage, at?: string): NotificationRecord | undefined;
    setActions(accountId: string, eventId: string, actions: NotificationAction[]): NotificationRecord | undefined;
    unreadCount(accountId: string): number;
    clear(accountId: string): void;
    purgeExpired(now?: number): number;
    pendingRoute(accountId: string): string | undefined;
    setPendingRoute(accountId: string, route: string): void;
}

interface Persisted {
    version: 1;
    accounts: Record<string, { items: NotificationRecord[]; pendingRoute?: string }>;
}

export interface HistoryStoreOptions {
    filePath?: string;
    retentionDays?: number;
    maxItems?: number;
}

export function createNotificationStore(options: HistoryStoreOptions = {}): HistoryStore {
    const filePath = options.filePath ?? path.join(configDir(), "notifications.json");
    const maxItems = options.maxItems ?? 200;
    const retentionDays = options.retentionDays ?? 30;
    let persisted = read();

    function read(): Persisted {
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<Persisted>;
            const accounts: Persisted["accounts"] = {};
            for (const [accountId, raw] of Object.entries(parsed.accounts ?? {})) {
                if (!raw || typeof raw !== "object") continue;
                const items = Array.isArray(raw.items) ? raw.items.filter(isRecord) : [];
                accounts[accountId] = {
                    items: items.slice(-maxItems),
                    ...(typeof raw.pendingRoute === "string" ? { pendingRoute: raw.pendingRoute } : {}),
                };
            }
            return { version: 1, accounts };
        } catch {
            return { version: 1, accounts: {} };
        }
    }

    function persist(): void {
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
            const temporary = `${filePath}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify(persisted), { mode: 0o600 });
            if (process.platform !== "win32") fs.chmodSync(temporary, 0o600);
            fs.renameSync(temporary, filePath);
            if (process.platform !== "win32") fs.chmodSync(filePath, 0o600);
        } catch {
            // Falha de disco não pode derrubar notificação já aceita na memória.
        }
    }

    function bucket(accountId: string): { items: NotificationRecord[]; pendingRoute?: string } {
        const existing = persisted.accounts[accountId];
        if (existing) return existing;
        const created = { items: [] };
        persisted.accounts[accountId] = created;
        return created;
    }

    function ordered(items: NotificationRecord[]): NotificationRecord[] {
        return [...items].sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime());
    }

    function trim(items: NotificationRecord[]): void {
        const cutoff = Date.now() - retentionDays * 86_400_000;
        const kept = items.filter((item) => {
            const time = new Date(item.occurredAt).getTime();
            return Number.isFinite(time) && time >= cutoff;
        });
        if (kept.length > maxItems) kept.splice(0, kept.length - maxItems);
        items.splice(0, items.length, ...kept);
    }

    function findIndex(items: NotificationRecord[], id: string): number {
        return items.findIndex((item) => item.id === id);
    }

    const store: HistoryStore = {
        put(event, at) {
            const items = bucket(event.accountId).items;
            const existing = items.find((item) => item.dedupeKey === event.dedupeKey);
            if (existing) {
                // Reenvio do mesmo fato atualiza só o carimbo de recebimento — não duplica no histórico.
                const next = withStage(existing, "received", at);
                items[findIndex(items, existing.id)] = next;
                persist();
                return next;
            }
            const created = toNotificationRecord(event, at);
            const withReceived = withStage(created, "received", at);
            items.push(withReceived);
            trim(items);
            persist();
            return withReceived;
        },
        update(record) {
            const items = bucket(record.accountId).items;
            const index = findIndex(items, record.id);
            if (index < 0) return;
            items[index] = record;
            persist();
        },
        list(accountId) {
            const items = persisted.accounts[accountId]?.items ?? [];
            return ordered(items).map((item) => ({ ...item }));
        },
        mark(eventId, delivered) {
            // Compatibilidade C02: o bool legado vira a etapa explícita correspondente.
            for (const account of Object.values(persisted.accounts)) {
                const record = account.items.find((item) => item.id === eventId);
                if (!record) continue;
                const index = findIndex(account.items, eventId);
                account.items[index] = withStage(record, delivered ? "accepted" : "dismissed");
                persist();
                return;
            }
        },
        page(accountId, query = {}) {
            const all = ordered(persisted.accounts[accountId]?.items ?? []).filter((item) => {
                if (!query.includeExpired && isExpired(item)) return false;
                if (query.unreadOnly && item.stages.includes("read")) return false;
                return true;
            });
            const offset = Math.max(0, Math.floor(query.offset ?? 0));
            const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)));
            return { items: all.slice(offset, offset + limit).map((item) => ({ ...item })), total: all.length };
        },
        get(accountId, eventId) {
            const record = (persisted.accounts[accountId]?.items ?? []).find((item) => item.id === eventId);
            return record ? { ...record } : undefined;
        },
        byDedupe(accountId, dedupeKey) {
            const record = (persisted.accounts[accountId]?.items ?? []).find((item) => item.dedupeKey === dedupeKey);
            return record ? { ...record } : undefined;
        },
        advance(accountId, eventId, stage, at) {
            const items = bucket(accountId).items;
            const index = findIndex(items, eventId);
            if (index < 0) return undefined;
            const next = withStage(items[index], stage, at);
            items[index] = next;
            persist();
            return { ...next };
        },
        setActions(accountId, eventId, actions) {
            const items = bucket(accountId).items;
            const index = findIndex(items, eventId);
            if (index < 0) return undefined;
            const next = { ...items[index], actions };
            items[index] = next;
            persist();
            return { ...next };
        },
        unreadCount(accountId) {
            return (persisted.accounts[accountId]?.items ?? []).filter((item) => !isExpired(item) && !item.stages.includes("read")).length;
        },
        clear(accountId) {
            const current = persisted.accounts[accountId];
            if (!current) return;
            current.items = [];
            delete current.pendingRoute;
            persist();
        },
        purgeExpired(now = Date.now()) {
            let removed = 0;
            for (const account of Object.values(persisted.accounts)) {
                const before = account.items.length;
                account.items = account.items.filter((item) => !isExpired(item, now));
                removed += before - account.items.length;
            }
            if (removed > 0) persist();
            return removed;
        },
        pendingRoute(accountId) {
            return persisted.accounts[accountId]?.pendingRoute;
        },
        setPendingRoute(accountId, route) {
            bucket(accountId).pendingRoute = route;
            persist();
        },
    };
    return store;
}

function isRecord(value: unknown): value is NotificationRecord {
    if (!value || typeof value !== "object") return false;
    const item = value as Partial<NotificationRecord>;
    return typeof item.id === "string"
        && typeof item.dedupeKey === "string"
        && typeof item.accountId === "string"
        && typeof item.title === "string"
        && typeof item.occurredAt === "string"
        && Array.isArray(item.stages);
}
