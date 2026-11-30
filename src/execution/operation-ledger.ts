import fs from "node:fs";
import path from "node:path";
import { configDir } from "../local-api/paths.ts";

export type LocalOperationStatus = "received" | "running" | "unknown" | "completed" | "failed" | "cancelled";

export interface LocalOperationRecord {
    operationId: string;
    activityId: string;
    status: LocalOperationStatus;
    updatedAt: string;
    resultMessage?: Record<string, unknown>;
}

export interface OperationLedgerOptions {
    filePath?: string;
    maxEntries?: number;
    maxAgeMs?: number;
    now?: () => Date;
}

const MAX_LEDGER_BYTES = 4 * 1024 * 1024;

/** Small atomic local ledger; unresolved work is downgraded to unknown after process restart. */
export class DurableOperationLedger {
    private readonly filePath: string;
    private readonly maxEntries: number;
    private readonly maxAgeMs: number;
    private readonly now: () => Date;
    private records = new Map<string, LocalOperationRecord>();

    constructor(options: OperationLedgerOptions = {}) {
        this.filePath = options.filePath ?? path.join(configDir(), "remote-operation-ledger.json");
        this.maxEntries = options.maxEntries ?? 200;
        this.maxAgeMs = options.maxAgeMs ?? 7 * 24 * 60 * 60 * 1000;
        this.now = options.now ?? (() => new Date());
        this.load();
    }

    get(operationId: string): LocalOperationRecord | undefined {
        return this.records.get(operationId);
    }

    recordReceived(operationId: string, activityId: string): LocalOperationRecord {
        const existing = this.records.get(operationId);
        if (existing) return existing;
        return this.write({ operationId, activityId, status: "received", updatedAt: this.now().toISOString() });
    }

    markRunning(operationId: string): LocalOperationRecord | undefined {
        const existing = this.records.get(operationId);
        if (!existing || existing.status !== "received") return existing;
        return this.write({ ...existing, status: "running", updatedAt: this.now().toISOString() });
    }

    markUnknown(operationId: string): LocalOperationRecord | undefined {
        const existing = this.records.get(operationId);
        if (!existing || ["completed", "failed", "cancelled"].includes(existing.status)) return existing;
        return this.write({ ...existing, status: "unknown", updatedAt: this.now().toISOString() });
    }

    complete(operationId: string, status: "completed" | "failed" | "cancelled", resultMessage: Record<string, unknown>): LocalOperationRecord | undefined {
        const existing = this.records.get(operationId);
        if (!existing) return undefined;
        if (["completed", "failed", "cancelled"].includes(existing.status)) return existing;
        const commandResult = resultMessage.result && typeof resultMessage.result === "object"
            ? resultMessage.result as Record<string, unknown>
            : undefined;
        // The outbox carries the full result until the backend durably ACKs it.
        // The longer-lived operation ledger retains only status/exit metadata,
        // never stdout/stderr or command output.
        const safeResult = {
            type: resultMessage.type,
            ok: resultMessage.ok,
            ...(typeof commandResult?.code === "number" ? { result: { code: commandResult.code } } : {}),
            ...(typeof resultMessage.errorCode === "string" ? { errorCode: resultMessage.errorCode } : {}),
        };
        return this.write({ ...existing, status, resultMessage: safeResult, updatedAt: this.now().toISOString() });
    }

    private write(record: LocalOperationRecord): LocalOperationRecord {
        this.records.set(record.operationId, record);
        const sorted = [...this.records.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).slice(-this.maxEntries);
        this.records = new Map(sorted.map((entry) => [entry.operationId, entry]));
        this.persist();
        return record;
    }

    private load(): void {
        try {
            if (fs.statSync(this.filePath).size > MAX_LEDGER_BYTES) return;
            const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as { records?: unknown };
            if (!Array.isArray(parsed.records)) return;
            const cutoff = this.now().getTime() - this.maxAgeMs;
            for (const raw of parsed.records) {
                if (!raw || typeof raw !== "object") continue;
                const candidate = raw as LocalOperationRecord;
                if (typeof candidate.operationId !== "string" || typeof candidate.activityId !== "string" ||
                    typeof candidate.updatedAt !== "string" || !Number.isFinite(Date.parse(candidate.updatedAt)) ||
                    Date.parse(candidate.updatedAt) < cutoff) continue;
                const status: LocalOperationStatus = candidate.status === "completed" || candidate.status === "failed" || candidate.status === "cancelled"
                    ? candidate.status : "unknown";
                this.records.set(candidate.operationId, { ...candidate, status });
            }
            this.records = new Map([...this.records.entries()].slice(-this.maxEntries));
            this.persist();
        } catch {
            this.records.clear();
        }
    }

    private persist(): void {
        try {
            while (this.records.size > 1 && Buffer.byteLength(JSON.stringify({ version: 1, records: [...this.records.values()] }), "utf8") > MAX_LEDGER_BYTES) {
                const oldest = this.records.keys().next().value as string | undefined;
                if (!oldest) break;
                this.records.delete(oldest);
            }
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
            const temporary = `${this.filePath}.${process.pid}.tmp`;
            fs.writeFileSync(temporary, JSON.stringify({ version: 1, records: [...this.records.values()] }), { mode: 0o600 });
            if (process.platform !== "win32") fs.chmodSync(temporary, 0o600);
            fs.renameSync(temporary, this.filePath);
            if (process.platform !== "win32") fs.chmodSync(this.filePath, 0o600);
        } catch {
            // Failure to persist is not execution evidence; reconnect query will return unknown.
        }
    }
}
