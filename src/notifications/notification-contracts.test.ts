import { test } from "node:test";
import assert from "node:assert/strict";
import { dedupeKeyFor, forOsAdapter, notificationFromExecution } from "./notification-contracts.ts";

test("notificação: dedupe key estável por segundo (web + plugin + daemon)", () => {
    const input = { source: "local" as const, type: "exec.completed", notificationId: "n1", occurredAt: "2026-11-22T12:00:00.900Z" };
    assert.equal(dedupeKeyFor(input), "local|exec.completed|n1||1795348800");
    assert.equal(dedupeKeyFor({ ...input, occurredAt: "2026-11-22T12:00:00.100Z" }), dedupeKeyFor(input));
    assert.notEqual(dedupeKeyFor({ ...input, occurredAt: "2026-11-22T12:00:01.000Z" }), dedupeKeyFor(input));
});

test("notificação: transição real vira evento, sem texto livre de capability/payload", () => {
    const event = notificationFromExecution({
        transition: { correlationId: "r1", kind: "foreground", activityId: "a1", status: "completed", at: "2026-11-22T12:00:00.000Z" },
        accountId: "user-1",
        capability: "shell",
    });
    assert.equal(event.type, "exec.completed");
    assert.equal(event.correlationId, "r1");
    assert.equal(event.accountId, "user-1");
    assert.equal(event.sensitive, true);
    assert.ok(!event.body.includes("shell"), "capability não é texto de notificação");
});

test("notificação: adaptador de SO reduz título e omite body quando sensível", () => {
    const event = notificationFromExecution({
        transition: { correlationId: "j1", kind: "background", activityId: "a2", status: "failed", at: "2026-11-22T12:00:00.000Z" },
        accountId: "user-1",
    });
    const reduced = forOsAdapter(event);
    assert.equal(reduced.body, "");
    assert.equal(reduced.title, "Helena — atualização de execução");
    assert.equal(event.body.length > 0, true, "evento de domínio não é mutado");
});
