import type { EventHub } from "../local-api/event-hub.ts";
import { redact } from "../telemetry.ts";
import type { ActionSigner } from "./notification-actions.ts";
import {
    dedupeKeyFor,
    forOsAdapter,
    hasStage,
    notificationFromExecution,
    publicNotificationView,
    type PublicNotification,
    withStage,
    type DeliveryResult,
    type NotificationAction,
    type NotificationCategory,
    type NotificationCorrelation,
    type NotificationEvent,
    type NotificationRecord,
    type NotificationSeverity,
    type NotificationSink,
} from "./notification-contracts.ts";
import type { HistoryStore } from "./notification-store.ts";
import type { NotificationPreferencesStore } from "./notification-preferences.ts";
import { resolveNotificationRoute } from "./notification-routes.ts";
import type { ExecutionTransition } from "../execution/execution-registry.ts";

/** Frame aditivo do `/ws/chat-progress` (same payload do backend, já autenticado pelo gateway). */
export interface BackendNotificationFrame {
    type: "notification";
    notificationId: string;
    dedupeKey?: string;
    category?: string;
    severity?: string;
    title: string;
    body?: string;
    route?: string;
    occurredAt?: string;
    correlationId?: string;
    correlation?: NotificationCorrelation;
    sensitive?: boolean;
    deviceId?: string;
    icon?: string;
    urgency?: "low" | "normal" | "critical";
    expiresAt?: string;
    actions?: Array<{ id: string; label: string; route: string }>;
}

export interface NotificationServiceOptions {
    hub: EventHub;
    store: HistoryStore;
    preferences: NotificationPreferencesStore;
    signer: ActionSigner;
    sinks: NotificationSink[];
    /** `sub` do JWT da sessão — isolamento por conta. Sem conta, nada é persistido. */
    getAccountId: () => string | undefined;
    now?: () => string;
    purgeIntervalMs?: number;
}

export interface NotificationService {
    start(): void;
    stop(): void;
    receive(event: NotificationEvent): Promise<NotificationRecord | undefined>;
    fromExecution(transition: ExecutionTransition): Promise<NotificationRecord | undefined>;
    fromBackend(frame: BackendNotificationFrame, accountId?: string): Promise<NotificationRecord | undefined>;
    list(): PublicNotification[];
    unreadCount(): number;
    page(options?: { limit?: number; offset?: number; unreadOnly?: boolean }): { items: PublicNotification[]; total: number };
    markRead(eventId: string): boolean;
    dismiss(eventId: string): boolean;
    open(tokenOrEventId: string): { ok: boolean; route?: string; reason?: string };
    consumePendingRoute(): string | undefined;
    handleOsSignal(signal: { kind: "action" | "closed"; id: string; key?: string }): void;
    registerOsId(eventId: string, osId: string): void;
    /** C06: `accountOverride` permite limpar a conta que está sendo descartada no logout. */
    clear(accountOverride?: string): void;
}

const CATEGORIES: readonly NotificationCategory[] = ["reminder", "automation", "document", "device", "approval", "system"];
const SEVERITIES: readonly NotificationSeverity[] = ["info", "success", "warning", "critical"];

export function createNotificationService(options: NotificationServiceOptions): NotificationService {
    const { hub, store, preferences, signer, sinks } = options;
    const now = options.now ?? (() => new Date().toISOString());
    const osToEvent = new Map<string, string>();
    let purgeTimer: ReturnType<typeof setInterval> | undefined;

    function account(): string | undefined {
        return options.getAccountId();
    }

    function publish(type: string, data: unknown): void {
        hub.publish(type, data);
    }

    function signedActions(event: NotificationEvent, input: Array<{ id: string; label: string; route: string }>): NotificationAction[] {
        return input.slice(0, 3).map((action) => signer.create({
            event,
            accountId: event.accountId,
            actionId: action.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "open",
            label: action.label,
            route: action.route,
        }));
    }

    async function deliver(record: NotificationRecord): Promise<void> {
        if (hasStage(record, "accepted")) return;
        if (sinks.length === 0) {
            publish("notification.delivery", { id: record.id, ok: false, reason: "sink_unavailable", at: now() });
            return;
        }
        for (const sink of sinks) {
            let result: DeliveryResult;
            try {
                // Redução também aqui: nenhum sink (inclusive de terceiros) recebe corpo sensível.
                result = await sink.deliver(forOsAdapter(record));
            } catch {
                result = { ok: false, at: now(), reason: "failed" };
            }
            if (!result.ok) {
                publish("notification.delivery", { id: record.id, ok: false, reason: result.reason ?? "failed", at: result.at });
                continue;
            }
            const accepted = withStage(record, "accepted", result.at);
            store.update(accepted);
            if (result.osId) osToEvent.set(result.osId, accepted.id);
            publish("notification.accepted", { id: accepted.id, osId: result.osId, at: result.at });
        }
    }

    const service: NotificationService = {
        start() {
            if (purgeTimer) return;
            purgeTimer = setInterval(() => {
                store.purgeExpired();
            }, options.purgeIntervalMs ?? 300_000);
            purgeTimer.unref?.();
        },
        stop() {
            if (purgeTimer) clearInterval(purgeTimer);
            purgeTimer = undefined;
            osToEvent.clear();
        },
        async receive(event) {
            const current = account();
            if (!current || event.accountId !== current) return undefined;
            if (!preferences.allows(current, event)) return undefined;
            const record = store.put(event, now());
            publish("notification.created", publicNotificationView(record));
            if (preferences.allowsOs(current, event)) await deliver(record);
            return store.get(current, record.id);
        },
        async fromExecution(transition) {
            const current = account();
            if (!current) return undefined;
            return service.receive(notificationFromExecution({ transition, accountId: current }));
        },
        async fromBackend(frame, forcedAccount) {
            const current = forcedAccount ?? account();
            if (!current || frame.type !== "notification") return undefined;
            const notificationId = typeof frame.notificationId === "string" ? frame.notificationId.slice(0, 128) : "";
            if (!notificationId) return undefined;
            const occurredAt = typeof frame.occurredAt === "string" && !Number.isNaN(Date.parse(frame.occurredAt)) ? frame.occurredAt : now();
            const category: NotificationCategory = CATEGORIES.includes(frame.category as NotificationCategory)
                ? frame.category as NotificationCategory : "system";
            const severity: NotificationSeverity = SEVERITIES.includes(frame.severity as NotificationSeverity)
                ? frame.severity as NotificationSeverity : "info";
            const sensitive = frame.sensitive ?? (category === "approval" || category === "automation");
            const title = clean(frame.title, 120);
            if (!title) return undefined;
            const event: NotificationEvent = {
                id: notificationId,
                dedupeKey: typeof frame.dedupeKey === "string" && frame.dedupeKey.length <= 256
                    ? frame.dedupeKey
                    : dedupeKeyFor({ source: "backend-ws", type: `notification.${category}`, notificationId, occurredAt }),
                type: `notification.${category}`,
                severity,
                title,
                body: clean(frame.body ?? "", 500),
                accountId: current,
                route: resolveNotificationRoute(frame.route),
                occurredAt,
                source: "backend-ws",
                correlationId: frame.correlationId,
                category,
                ...(frame.deviceId ? { deviceId: frame.deviceId.slice(0, 128) } : {}),
                ...(frame.icon && /^[a-zA-Z0-9_.-]{1,64}$/.test(frame.icon) ? { icon: frame.icon } : {}),
                ...(frame.urgency ? { urgency: frame.urgency } : {}),
                ...(frame.expiresAt && !Number.isNaN(Date.parse(frame.expiresAt)) ? { expiresAt: frame.expiresAt } : {}),
                ...(frame.correlation ? { correlation: sanitizeCorrelation(frame.correlation) } : {}),
                sensitive,
                actions: [],
            };
            event.actions = signedActions(event, Array.isArray(frame.actions) ? frame.actions : []);
            return service.receive(event);
        },
        list() {
            const current = account();
            return current ? store.page(current, { limit: 200 }).items.map(publicNotificationView) : [];
        },
        unreadCount() {
            const current = account();
            return current ? store.unreadCount(current) : 0;
        },
        page(query) {
            const current = account();
            if (!current) return { items: [], total: 0 };
            const result = store.page(current, query);
            return { items: result.items.map(publicNotificationView), total: result.total };
        },
        markRead(eventId) {
            const current = account();
            if (!current) return false;
            const record = store.advance(current, eventId, "read", now());
            if (!record) return false;
            publish("notification.read", { id: record.id, at: record.readAt });
            return true;
        },
        dismiss(eventId) {
            const current = account();
            if (!current) return false;
            const record = store.advance(current, eventId, "dismissed", now());
            if (!record) return false;
            publish("notification.dismissed", { id: record.id, at: record.dismissedAt });
            return true;
        },
        open(tokenOrEventId) {
            const current = account();
            if (!current) return { ok: false, reason: "no_account" };
            const candidates = store.page(current, { limit: 200, includeExpired: true }).items;
            for (const record of candidates) {
                const action = (record.actions ?? []).find((item) => item.token === tokenOrEventId);
                if (!action) continue;
                const verified = signer.verify({ token: action.token, record, accountId: current });
                if (!verified.ok) return { ok: false, reason: verified.reason };
                const opened = withStage(record, "opened", now());
                store.update(opened);
                store.setPendingRoute(current, verified.route);
                publish("notification.opened", { id: opened.id, route: verified.route, at: opened.openedAt });
                return { ok: true, route: verified.route };
            }
            const byId = store.get(current, tokenOrEventId);
            if (!byId) return { ok: false, reason: "invalid_action" };
            const route = resolveNotificationRoute(byId.route);
            const opened = withStage(byId, "opened", now());
            store.update(opened);
            store.setPendingRoute(current, route);
            publish("notification.opened", { id: opened.id, route, at: opened.openedAt });
            return { ok: true, route };
        },
        consumePendingRoute() {
            const current = account();
            if (!current) return undefined;
            const route = store.pendingRoute(current);
            if (route) store.setPendingRoute(current, "");
            return route || undefined;
        },
        handleOsSignal(signal) {
            if (signal.kind === "action" && signal.key) {
                const eventId = osToEvent.get(signal.id);
                if (!eventId) return;
                const current = account();
                if (!current) return;
                const record = store.get(current, eventId);
                const action = (record?.actions ?? []).find((item) => item.id === signal.key);
                if (action) service.open(action.token);
                // C06: não reter o mapa ós→evento se o servidor não emitir NotificationClosed.
                osToEvent.delete(signal.id);
                return;
            }
            const eventId = osToEvent.get(signal.id);
            if (!eventId) return;
            service.dismiss(eventId);
            osToEvent.delete(signal.id);
        },
        registerOsId(eventId, osId) {
            osToEvent.set(osId, eventId);
        },
        clear(accountOverride?: string) {
            const current = accountOverride ?? account();
            if (current) store.clear(current);
            for (const [osId, eventId] of osToEvent) {
                if (!current || store.get(current, eventId) === undefined) osToEvent.delete(osId);
            }
        },
    };
    return service;
}

function clean(value: string, max: number): string {
    const sanitized = redact(String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim());
    return sanitized.slice(0, max);
}

function sanitizeCorrelation(input: NotificationCorrelation): NotificationCorrelation {
    const result: NotificationCorrelation = {};
    for (const key of ["executionId", "turnId", "automationId", "jobId", "activityId", "outboundMessageId"] as const) {
        const value = input[key];
        if (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value)) result[key] = value;
    }
    return result;
}
