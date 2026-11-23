import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireInstanceLock, InstanceLockError } from "./instance-lock.ts";

function lockPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helena-lock-"));
    return path.join(dir, "daemon.lock");
}

test("instance lock: segundo processo com PID vivo é recusado sem apagar o lock", () => {
    const file = lockPath();
    const first = acquireInstanceLock({ filePath: file, pid: process.pid });
    assert.equal(fs.existsSync(file), true);
    assert.throws(
        () => acquireInstanceLock({ filePath: file, pid: process.pid + 1000 }),
        (err: unknown) => err instanceof InstanceLockError && err.ownerPid === process.pid,
    );
    assert.equal(fs.existsSync(file), true, "lock do dono preservado");
    first.release();
    assert.equal(fs.existsSync(file), false);
    first.release(); // idempotente
});

test("instance lock: lock órfão (PID inexistente) é reclamado", () => {
    const file = lockPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid: 2_147_483_647, createdAt: new Date().toISOString() }));
    const recovered = acquireInstanceLock({ filePath: file, pid: process.pid });
    assert.equal(recovered.pid, process.pid);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, process.pid);
    recovered.release();
});

test("instance lock: release só remove se ainda for o dono do lock", () => {
    const file = lockPath();
    const first = acquireInstanceLock({ filePath: file, pid: process.pid });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid + 1 }));
    first.release();
    assert.equal(fs.existsSync(file), true, "não apaga lock reclamado por outro PID");
    fs.unlinkSync(file);
});
