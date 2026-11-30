import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DurableOperationLedger } from "./operation-ledger.ts";

test("durable operation ledger deduplicates IDs and preserves terminal result across restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helena-operation-ledger-"));
    const filePath = path.join(dir, "operations.json");
    const first = new DurableOperationLedger({ filePath });
    first.recordReceived("op-1", "activity-1");
    first.markRunning("op-1");
    first.complete("op-1", "completed", { type: "exec-background-result", jobId: "op-1", ok: true, result: { code: 0 } });
    first.recordReceived("op-1", "different-activity");

    const restarted = new DurableOperationLedger({ filePath });
    assert.equal(restarted.get("op-1")?.status, "completed");
    assert.deepEqual(restarted.get("op-1")?.resultMessage, {
        type: "exec-background-result", ok: true, result: { code: 0 },
    });
    assert.equal(JSON.stringify(restarted.get("op-1")).includes("stdout"), false);
    if (process.platform !== "win32") assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
});

test("durable operation ledger downgrades unfinished execution to unknown after restart", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helena-operation-ledger-"));
    const filePath = path.join(dir, "operations.json");
    const first = new DurableOperationLedger({ filePath });
    first.recordReceived("op-running", "activity-2");
    first.markRunning("op-running");
    const restarted = new DurableOperationLedger({ filePath });
    assert.equal(restarted.get("op-running")?.status, "unknown");
});
