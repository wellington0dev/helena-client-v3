import type { ExecutionTransition } from "../execution/execution-registry.ts";

/**
 * Contrato canônico de notificações do daemon — sem adaptador, sem Electron, sem Angular, sem DOM.
 *
 * O C02 definiu o evento mínimo e a normalização da chave de dedupe. O C03 acrescenta categoria,
 * dispositivo, correlação tipada, ações opacas e — sobretudo — ETAPAS DISTINTAS: criar, persistir,
 * receber no Client, aceitar no notificador do SO, abrir/dispensar, ler e expirar. `deliveredAt`
 * não é usado como sinônimo de todas essas etapas (P1-8 do C01).
 */

export type NotificationSource = "local" | "backend-ws" | "backend-outbound";
export type NotificationSeverity = "info" | "success" | "warning" | "critical";
export type NotificationCategory = "reminder" | "automation" | "document" | "device" | "approval" | "system";
export type NotificationUrgency = "low" | "normal" | "critical";

/**
 * Etapas observáveis. `received` é o Client ter recebido o evento (WS/API local);
 * `accepted` é o notificador do sistema ter aceitado exibi-lo. São fatos diferentes.
 */
export type NotificationStage = "created" | "stored" | "received" | "accepted" | "opened" | "dismissed" | "read" | "expired";

/** Correlação com objetos reais — nunca um `turnId` inventado para preencher a Timeline. */
export interface NotificationCorrelation {
    executionId?: string;
    turnId?: string;
    automationId?: string;
    jobId?: string;
    activityId?: string;
    outboundMessageId?: string;
}

/** Ação exibida pelo SO. `token` é opaco, validável por HMAC; `route` passa por allowlist. */
export interface NotificationAction {
    id: string;
    label: string;
    route: string;
    token: string;
}

export interface NotificationEvent {
    id: string;
    dedupeKey: string;
    type: string;
    severity: NotificationSeverity;
    title: string;
    /** Já redigido na origem. Nunca conter saída de ferramenta, prompt ou payload privado. */
    body: string;
    accountId: string;
    /** Allowlist de rotas — nunca campo livre. */
    route?: string;
    occurredAt: string;
    source: NotificationSource;
    correlationId?: string;
    /** true ⇒ adaptadores de SO devem usar título genérico e omitir `body`. */
    sensitive: boolean;
    // --- adições C03 (todas opcionais para não quebrar o contrato C02) ---
    category?: NotificationCategory;
    /** Dispositivo de origem/destino quando conhecido (isolamento e auditoria). */
    deviceId?: string;
    /** Nome de ícone estático do tema; nunca caminho de arquivo do usuário. */
    icon?: string;
    urgency?: NotificationUrgency;
    expiresAt?: string;
    correlation?: NotificationCorrelation;
    actions?: NotificationAction[];
}

/**
 * Registro persistido. Cada etapa tem seu próprio carimbo; nenhum é reatribuído
 * quando outra etapa acontece. `stages` preserva a ordem em que os fatos ocorreram.
 */
export interface NotificationRecord extends NotificationEvent {
    category: NotificationCategory;
    stages: NotificationStage[];
    createdAt: string;
    storedAt?: string;
    receivedAt?: string;
    acceptedAt?: string;
    openedAt?: string;
    dismissedAt?: string;
    readAt?: string;
    expiredAt?: string;
}

export interface DeliveryResult {
    ok: boolean;
    at: string;
    reason?: "sink_unavailable" | "sensitive" | "deduplicated" | "failed" | "no_session" | "no_service" | "no_binary" | "invalid_action" | "expired";
    /** ID opaco do notificador do SO quando ele devolve um (substituição/fechamento). */
    osId?: string;
}

export interface NotificationSink {
    deliver(event: NotificationEvent): Promise<DeliveryResult>;
}

export interface NotificationStore {
    put(event: NotificationEvent): void;
    update(event: NotificationEvent): void;
    list(accountId: string): NotificationEvent[];
    mark(eventId: string, delivered: boolean): void;
}

/** Chave única entre plugin/web/daemon: mesma语义 (…, segundo) em um único módulo. */
export function dedupeKeyFor(input: {
    source: NotificationSource;
    type: string;
    notificationId: string;
    actionId?: string;
    occurredAt: string | number | Date;
}): string {
    const date = input.occurredAt instanceof Date ? input.occurredAt : new Date(input.occurredAt);
    const second = Math.floor((Number.isFinite(date.getTime()) ? date.getTime() : 0) / 1000);
    return [input.source, input.type, input.notificationId, input.actionId ?? "", second].join("|");
}

const EXECUTION_TEXT: Record<ExecutionTransition["status"], { type: string; severity: NotificationSeverity; title: string }> = {
    running: { type: "exec.started", severity: "info", title: "Execução iniciada" },
    completed: { type: "exec.completed", severity: "success", title: "Execução concluída" },
    failed: { type: "exec.failed", severity: "warning", title: "Execução falhou" },
    cancelled: { type: "exec.cancelled", severity: "info", title: "Execução cancelada" },
};

/** Constrói um evento de domínio a partir de uma transição real — nunca cria registro fictício. */
export function notificationFromExecution(input: {
    transition: ExecutionTransition;
    accountId: string;
    capability?: string;
    id?: string;
    occurredAt?: Date;
}): NotificationEvent {
    const descriptor = EXECUTION_TEXT[input.transition.status];
    const occurredAt = (input.occurredAt ?? new Date(input.transition.at)).toISOString();
    const correlationId = input.transition.correlationId;
    // Nunca incluir o capability bruto se ele puder carregar dado de payload — apenas o status.
    const body = `Operação ${input.transition.kind === "background" ? "em segundo plano" : "local"} ${descriptor.type.replace("exec.", "")}.`;
    const notificationId = `${input.transition.activityId}:${input.transition.status}`;
    return {
        id: input.id ?? notificationId,
        dedupeKey: dedupeKeyFor({ source: "local", type: descriptor.type, notificationId, occurredAt }),
        type: descriptor.type,
        severity: descriptor.severity,
        title: descriptor.title,
        body,
        accountId: input.accountId,
        occurredAt,
        source: "local",
        correlationId,
        sensitive: true,
    };
}

/** Redução obrigatória antes de qualquer adaptador de SO. */
export function forOsAdapter(event: NotificationEvent): NotificationEvent {
    if (!event.sensitive) return event;
    return { ...event, title: "Helena — atualização de execução", body: "" };
}

const STAGE_FIELD: Record<NotificationStage, keyof NotificationRecord> = {
    created: "createdAt",
    stored: "storedAt",
    received: "receivedAt",
    accepted: "acceptedAt",
    opened: "openedAt",
    dismissed: "dismissedAt",
    read: "readAt",
    expired: "expiredAt",
};

/** Normaliza qualquer evento (C02 ou C03) em registro com etapa `created`. */
export function toNotificationRecord(event: NotificationEvent, at = new Date().toISOString()): NotificationRecord {
    return {
        ...event,
        category: event.category ?? "system",
        stages: ["created"],
        createdAt: at,
    };
}

/** Avança uma etapa sem apagar as anteriores — imutável, para o store poder persistir uma vez. */
export function withStage(record: NotificationRecord, stage: NotificationStage, at = new Date().toISOString()): NotificationRecord {
    if (record.stages.includes(stage)) return record;
    return { ...record, stages: [...record.stages, stage], [STAGE_FIELD[stage]]: at } as NotificationRecord;
}

export function hasStage(record: NotificationRecord, stage: NotificationStage): boolean {
    return record.stages.includes(stage);
}

export function isExpired(record: NotificationRecord, now = Date.now()): boolean {
    if (!record.expiresAt) return false;
    const expires = new Date(record.expiresAt).getTime();
    return Number.isFinite(expires) && expires <= now;
}

/** Visão da central: título/corpo já redigidos na origem; tokens de ação NUNCA vão para o renderer. */
export type PublicNotification = Omit<NotificationRecord, "actions"> & {
    actions: Array<Omit<NotificationAction, "token">>;
};

export function publicNotificationView(record: NotificationRecord): PublicNotification {
    const { actions, ...rest } = record;
    return {
        ...rest,
        actions: (actions ?? []).map(({ token: _token, ...action }) => action),
    };
}
