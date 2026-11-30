import type { OutboxMessage } from "./execution-outbox.ts";
import type { ExecutionEntry } from "./execution-registry.ts";
import type { LocalOperationRecord } from "./operation-ledger.ts";

export interface OperationStatusResult {
    status: "running" | "completed" | "failed" | "cancelled" | "unknown";
    result?: unknown;
    errorCode?: string;
    activityId?: string;
}

/** Resolves only evidence that survived locally; a missing active/outbox record is explicitly unknown. */
export function resolveOperationStatus(
    operationId: string,
    active: ExecutionEntry | undefined,
    pending: readonly OutboxMessage[],
    durable?: LocalOperationRecord,
): OperationStatusResult {
    if (durable) {
        if (durable.status === "completed" || durable.status === "failed" || durable.status === "cancelled") {
            const payload = durable.resultMessage ?? {};
            return {
                status: durable.status,
                ...(payload.result !== undefined ? { result: payload.result } : {}),
                ...(typeof payload.errorCode === "string" ? { errorCode: payload.errorCode } : {}),
                activityId: durable.activityId,
            };
        }
        if (durable.status === "unknown" || durable.status === "received" || durable.status === "running") {
            return active?.correlationId === operationId && active.kind === "background" && active.status === "running"
                ? { status: "running", ...(durable.activityId ? { activityId: durable.activityId } : {}) }
                : { status: "unknown", activityId: durable.activityId };
        }
    }
    if (active?.correlationId === operationId && active.kind === "background" && active.status === "running") {
        return { status: "running", ...(active.activityId ? { activityId: active.activityId } : {}) };
    }
    const resultMessage = pending.find((entry) =>
        entry.type === "exec-background-result" && entry.correlationId === operationId,
    );
    const payload = resultMessage?.payload;
    if (!payload || typeof payload.ok !== "boolean") return { status: "unknown" };
    return {
        status: payload.ok ? "completed" : payload.errorCode === "CANCELLED" ? "cancelled" : "failed",
        ...(payload.result !== undefined ? { result: payload.result } : {}),
        ...(typeof payload.errorCode === "string" ? { errorCode: payload.errorCode } : {}),
    };
}
