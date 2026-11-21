import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emitLocalActivity, localActivityEvent, type LocalActivityEvent } from "./machine-activity.ts";

describe("localActivityEvent", () => {
    const at = new Date("2026-11-21T12:00:00.000Z");

    it("transporta só status, ids e timestamp — nunca command/payload/caminho/saída", () => {
        const event = localActivityEvent({ requestId: "req-1" }, "act-1", "running", at);
        assert.deepEqual(event, {
            type: "exec-activity",
            requestId: "req-1",
            activityId: "act-1",
            status: "running",
            at: "2026-11-21T12:00:00.000Z",
        });
        const wire = JSON.stringify(event);
        for (const leak of ["command", "payload", "shell", "/home", "token", "secret"]) {
            assert.ok(!wire.includes(leak), `evento vazou "${leak}"`);
        }
    });

    it("usa jobId para operações em segundo plano e nunca inventa requestId", () => {
        const event = localActivityEvent({ jobId: "job-1" }, "act-2", "completed", at);
        assert.equal(event.jobId, "job-1");
        assert.equal("requestId" in event, false);
        assert.equal(event.status, "completed");
    });

    it("aceita somente os quatro status do contrato", () => {
        for (const status of ["running", "completed", "failed", "cancelled"] as const) {
            assert.equal(localActivityEvent({ requestId: "r" }, "a", status, at).status, status);
        }
    });
});

describe("emitLocalActivity", () => {
    function fakeSocket(open: boolean) {
        const sent: string[] = [];
        return {
            sent,
            OPEN: 1,
            readyState: open ? 1 : 3,
            send(data: string) { sent.push(data); },
        };
    }

    it("não envia nada com socket fechado", () => {
        const socket = fakeSocket(false);
        emitLocalActivity(socket, localActivityEvent({ requestId: "r" }, "a", "failed"));
        assert.equal(socket.sent.length, 0);
    });

    it("nunca lança se o send falhar (reporte visual é best-effort)", () => {
        const socket = { ...fakeSocket(true), send: () => { throw new Error("socket morto"); } };
        assert.doesNotThrow(() => emitLocalActivity(socket, localActivityEvent({ requestId: "r" }, "a", "failed")));
    });

    it("envia exatamente o evento redacionado", () => {
        const socket = fakeSocket(true);
        const event: LocalActivityEvent = localActivityEvent({ requestId: "r" }, "a", "completed");
        emitLocalActivity(socket, event);
        assert.deepEqual(JSON.parse(socket.sent[0]), event);
    });
});
