import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveOperationStatus } from "./operation-status.ts";
import type { OutboxMessage } from "./execution-outbox.ts";
import type { ExecutionEntry } from "./execution-registry.ts";
import type { LocalOperationRecord } from "./operation-ledger.ts";

function outbox(payload: Record<string, unknown>): OutboxMessage {
    return {
        type: "exec-background-result", correlationId: "op-1", payload,
        dedupeKey: "exec-background-result:op-1", seq: 1, createdAt: new Date().toISOString(), attempts: 0,
    };
}

test("operation query reports running only for the active background execution", () => {
    const active = { correlationId: "op-1", kind: "background", status: "running" } as ExecutionEntry;
    assert.deepEqual(resolveOperationStatus("op-1", active, []), { status: "running" });
});

test("operation query recovers a terminal result while its durable outbox message is pending", () => {
    assert.deepEqual(resolveOperationStatus("op-1", undefined, [outbox({ jobId: "op-1", ok: true, result: { code: 0 } })]), {
        status: "completed", result: { code: 0 },
    });
});

test("operation query after restart reports unknown when no durable result evidence exists", () => {
    assert.deepEqual(resolveOperationStatus("op-1", undefined, []), { status: "unknown" });
});

test("operation query does not return another operation's result", () => {
    assert.deepEqual(resolveOperationStatus("op-2", undefined, [outbox({ ok: true, result: "secret" })]), { status: "unknown" });
});

test("operation query prefers durable terminal evidence after ACK removed the outbox result", () => {
    const durable: LocalOperationRecord = {
        operationId: "op-1", activityId: "activity-1", status: "completed", updatedAt: new Date().toISOString(),
        resultMessage: { ok: true, result: { code: 0 } },
    };
    assert.deepEqual(resolveOperationStatus("op-1", undefined, [], durable), {
        status: "completed", result: { code: 0 }, activityId: "activity-1",
    });
});
