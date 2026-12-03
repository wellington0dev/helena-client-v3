import fs from "node:fs";
import path from "node:path";
import { configDir } from "../local-api/paths.ts";
import { SystemOutboxProtector, type OutboxProtector } from "./outbox-protection.ts";

/**
 * Outbox local de mensagens de conclusão do `/ws/agent`.
 *
 * Objetivo estreito: um `exec-result`/`exec-background-result`/`exec-activity` NUNCA é descartado
 * só porque o socket fechou. A mensagem é gravada ANTES do envio, confirmada por um `exec-ack`
 * aditivo do backend e reenviada no reconnect. Isto é *at-least-once*: o gateway deduplica por
 * `requestId`/`jobId`, mas nenhuma garantia exactly-once é afirmada para efeitos externos.
 *
 * Não é agendador, não tem timer próprio e não persiste automações — o replay é disparado
 * explicitamente pelo `machine-agent.ts` no evento `open` do WebSocket.
 */

export interface OutboxInput {
    type: string;
    correlationId: string;
    payload: Record<string, unknown>;
    /** Chave estável de deduplicação. Se ausente, derivada de type + correlationId + status. */
    dedupeKey?: string;
}

export interface OutboxMessage extends OutboxInput {
    dedupeKey: string;
    seq: number;
    createdAt: string;
    attempts: number;
    lastAttemptAt?: string;
}

export interface DurableOutboxOptions {
    filePath?: string;
    protector?: OutboxProtector;
    maxEntries?: number;
    maxMessageBytes?: number;
    maxAttempts?: number;
    /** C06: teto agregado de bytes persistidos; evita ~16 MiB por outbox com 256 mensagens grandes. */
    maxAggregateBytes?: number;
    /** C06: TTL das mensagens pendentes; 0 desativa. Evita replay de resultado dias depois. */
    maxAgeMs?: number;
    now?: () => Date;
}

/** C06: retrato numérico da saúde do outbox — nunca inclui payload, correlationId nem caminho. */
export interface OutboxHealth {
    size: number;
    bytes: number;
    dropped: number;
    expired: number;
    oldestCreatedAt?: string;
}

const MAX_PERSISTED_STDIO_CHARS = 8_000;
const TRUNCATED_OUTPUT_MARKER = "\n[output truncated for offline delivery]";

/** Keep full live delivery, but bound command output retained for offline replay. */
export function minimizeOutboxPayload(type: string, payload: Record<string, unknown>): Record<string, unknown> {
    if (type !== "exec-result" && type !== "exec-background-result") return payload;
    if (!payload.result || typeof payload.result !== "object" || Array.isArray(payload.result)) return payload;
    const result = payload.result as Record<string, unknown>;
    let changed = false;
    const minimized = { ...result };
    for (const key of ["stdout", "stderr"] as const) {
        const value = minimized[key];
        if (typeof value === "string" && value.length > MAX_PERSISTED_STDIO_CHARS) {
            minimized[key] = `${value.slice(0, MAX_PERSISTED_STDIO_CHARS)}${TRUNCATED_OUTPUT_MARKER}`;
            changed = true;
        }
    }
    return changed ? { ...payload, result: minimized } : payload;
}

function dedupeKeyFor(input: OutboxInput): string {
    if (input.dedupeKey) return input.dedupeKey;
    const status = typeof input.payload.status === "string" ? `:${input.payload.status}` : "";
    return `${input.type}:${input.correlationId}${status}`;
}

export class DurableOutbox {
    private readonly filePath: string;
    private readonly protector: OutboxProtector;
    private readonly maxEntries: number;
    private readonly maxMessageBytes: number;
    private readonly maxAttempts: number;
    private readonly maxAggregateBytes: number;
    private readonly maxAgeMs: number;
    private readonly now: () => Date;
    private entries: OutboxMessage[];
    private seq: number;
    /** C06: contadores de runtime — reiniciam com o processo, nunca persistem conteúdo. */
    private dropped = 0;
    private expired = 0;
    private loadedLegacyPlaintext = false;

    constructor(options: DurableOutboxOptions = {}) {
        this.filePath = options.filePath ?? path.join(configDir(), "execution-outbox.json");
        this.protector = options.protector ?? new SystemOutboxProtector(`${this.filePath}.key.dpapi`);
        this.maxEntries = options.maxEntries ?? 256;
        this.maxMessageBytes = options.maxMessageBytes ?? 64 * 1024;
        this.maxAttempts = options.maxAttempts ?? 20;
        this.maxAggregateBytes = options.maxAggregateBytes ?? 4 * 1024 * 1024;
        this.maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
        this.now = options.now ?? (() => new Date());
        const loaded = this.read();
        this.entries = loaded.entries;
        this.seq = loaded.seq;
        this.purgeByAge();
        this.trim();
        if (this.loadedLegacyPlaintext) this.persist();
    }

    get size(): number {
        return this.entries.length;
    }

    /** C06: saúde sanitizada para o diagnóstico da central — sem payload nem identificadores. */
    health(): OutboxHealth {
        // Retrato honesto: TTL também é aplicado aqui para o painel não mostrar expirados
        // que só seriam removidos na próxima reconexão.
        this.purgeByAge();
        let bytes = 0;
        let oldestCreatedAt: string | undefined;
        for (const entry of this.entries) {
            bytes += this.byteLength(entry);
            if (!oldestCreatedAt || entry.createdAt < oldestCreatedAt) oldestCreatedAt = entry.createdAt;
        }
        return { size: this.entries.length, bytes, dropped: this.dropped, expired: this.expired, oldestCreatedAt };
    }

    private byteLength(entry: OutboxMessage): number {
        return Buffer.byteLength(JSON.stringify({ type: entry.type, ...entry.payload }), "utf8");
    }

    enqueue(input: OutboxInput): OutboxMessage {
        this.purgeByAge();
        const wire = JSON.stringify({ type: input.type, ...input.payload });
        if (Buffer.byteLength(wire, "utf8") > this.maxMessageBytes) {
            // C06: descartar em silêncio perderia a conclusão de uma operação JÁ executada.
            // `seq:-1` sinaliza ao chamador (que reporta telemetria) e entra na saúde do outbox.
            this.dropped++;
            return {
                ...input,
                dedupeKey: dedupeKeyFor(input),
                seq: -1,
                createdAt: this.now().toISOString(),
                attempts: 0,
            };
        }
        const key = dedupeKeyFor(input);
        const existing = this.entries.find((entry) => entry.dedupeKey === key);
        if (existing) {
            existing.payload = input.payload;
            existing.createdAt = this.now().toISOString();
            // C06: reenfileirar é uma NOVA tentativa de entrega, não continua a contagem antiga.
            existing.attempts = 0;
            existing.lastAttemptAt = undefined;
            this.persist();
            return existing;
        }
        const message: OutboxMessage = {
            type: input.type,
            correlationId: input.correlationId,
            payload: input.payload,
            dedupeKey: key,
            seq: ++this.seq,
            createdAt: this.now().toISOString(),
            attempts: 0,
        };
        this.entries.push(message);
        this.trim();
        this.persist();
        return message;
    }

    /** Remove uma mensagem confirmada pelo backend. Idempotente. */
    ack(dedupeKey: string): boolean {
        const before = this.entries.length;
        this.entries = this.entries.filter((entry) => entry.dedupeKey !== dedupeKey);
        if (this.entries.length === before) return false;
        this.persist();
        return true;
    }

    pending(): readonly OutboxMessage[] {
        return [...this.entries].sort((a, b) => a.seq - b.seq);
    }

    /**
     * Reenvia pendentes uma vez por chamada. `send` devolve true quando o frame foi aceito pelo
     * socket (a confirmação de recebimento real é o `exec-ack`, que chama `ack()`).
     */
    async replay(send: (message: OutboxMessage) => boolean | Promise<boolean>): Promise<{ sent: number; expired: number }> {
        this.purgeByAge();
        let sent = 0;
        let expired = 0;
        const expiredKeys: string[] = [];
        for (const message of this.pending()) {
            if (message.attempts >= this.maxAttempts) {
                expiredKeys.push(message.dedupeKey);
                expired++;
                continue;
            }
            message.attempts++;
            message.lastAttemptAt = this.now().toISOString();
            try {
                if (await send(message)) sent++;
            } catch {
                // tentativa falhada: permanece na fila com `attempts` incrementado.
            }
        }
        // C06: `ack()` já persiste cada remoção — expirados NÃO voltam após restart mesmo
        // quando ainda há outras mensagens pendentes na fila.
        for (const key of expiredKeys) if (this.ack(key)) this.expired++;
        return { sent, expired };
    }

    /** C06: remove pendentes mais velhos que o TTL. Chamado no constructor/enqueue/replay (sem timer). */
    private purgeByAge(): number {
        if (this.maxAgeMs <= 0) return 0;
        const nowMs = this.now().getTime();
        const before = this.entries.length;
        this.entries = this.entries.filter((entry) => {
            const created = Date.parse(entry.createdAt);
            return !Number.isFinite(created) || nowMs - created <= this.maxAgeMs;
        });
        const removed = before - this.entries.length;
        if (removed > 0) {
            this.expired += removed;
            this.persist();
        }
        return removed;
    }

    private trim(): void {
        if (this.entries.length <= this.maxEntries && this.entries.reduce((sum, e) => sum + this.byteLength(e), 0) <= this.maxAggregateBytes) return;
        const sorted = [...this.entries].sort((a, b) => a.seq - b.seq);
        let kept = sorted.slice(-this.maxEntries);
        let bytes = kept.reduce((sum, e) => sum + this.byteLength(e), 0);
        // C06: teto agregado — descarta o mais antigo até caber, preservando sempre o mais recente.
        while (kept.length > 1 && bytes > this.maxAggregateBytes) {
            const removed = kept.shift()!;
            bytes -= this.byteLength(removed);
            this.expired++;
        }
        this.entries = kept;
    }

    private read(): { entries: OutboxMessage[]; seq: number } {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as {
                entries?: unknown;
                seq?: unknown;
                format?: unknown;
                payload?: unknown;
            };
            let data: { entries?: unknown; seq?: unknown } = parsed;
            if (parsed.format === "helena-outbox-encrypted-v1" && typeof parsed.payload === "string") {
                const plaintext = this.protector.decrypt(parsed.payload);
                if (!plaintext) return { entries: [], seq: 0 };
                data = JSON.parse(plaintext) as { entries?: unknown; seq?: unknown };
            } else if (parsed.format !== undefined) {
                return { entries: [], seq: 0 };
            } else {
                // Version 1 files predate OS-backed encryption. Keep them readable for
                // migration, then rewrite encrypted when a system credential store exists.
                this.loadedLegacyPlaintext = true;
            }
            const entries = Array.isArray(data.entries)
                ? data.entries.filter((item): item is OutboxMessage => {
                    if (!item || typeof item !== "object") return false;
                    const candidate = item as Partial<OutboxMessage>;
                    return typeof candidate.dedupeKey === "string"
                        && typeof candidate.type === "string"
                        && typeof candidate.correlationId === "string"
                        && typeof candidate.seq === "number"
                        && !!candidate.payload && typeof candidate.payload === "object";
                })
                : [];
            const seq = typeof data.seq === "number" && Number.isFinite(data.seq) ? data.seq : 0;
            return { entries, seq: Math.max(seq, ...entries.map((entry) => entry.seq), 0) };
        } catch {
            return { entries: [], seq: 0 };
        }
    }

    private persist(): void {
        try {
            const plaintext = JSON.stringify({ version: 1, seq: this.seq, entries: this.entries });
            const protectedPayload = this.protector.encrypt(plaintext);
            // Never fall back to plaintext if the OS credential store is unavailable.
            if (!protectedPayload) return;
            const directory = path.dirname(this.filePath);
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
            const temporary = `${this.filePath}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify({ format: "helena-outbox-encrypted-v1", payload: protectedPayload }), { mode: 0o600 });
            if (process.platform !== "win32") fs.chmodSync(temporary, 0o600);
            fs.renameSync(temporary, this.filePath);
            if (process.platform !== "win32") fs.chmodSync(this.filePath, 0o600);
        } catch {
            // Disco cheio/direitório removido: a operação local continua. O pior caso é perder o
            // replay após reinício — nunca derrubar uma execução autorizada por falha de auditoria.
        }
    }
}
