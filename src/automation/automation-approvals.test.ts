import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApprovalManager } from "./automation-approvals.ts";

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c06-approval-"));
    const previous = process.env.HELENA_CONFIG_DIR;
    process.env.HELENA_CONFIG_DIR = dir;
    const manager = createApprovalManager();
    const actionJson = JSON.stringify({ kind: "files.list", limit: 10 });
    const correlationJson = JSON.stringify({ correlationId: "c06-synthetic" });
    const create = () => manager.create({
        actionKind: "files.list",
        paramsHash: "hash-dos-parametros",
        actionJson,
        origin: "manual",
        correlationJson,
        accountId: "account-owner",
        deviceId: "device-owner",
        resources: ["workspace"],
        itemCount: 1,
        effects: ["Lista arquivos do workspace."],
        summary: "Listar arquivos.",
        risk: "low",
    });
    const expected = {
        accountId: "account-owner",
        deviceId: "device-owner",
        actionKind: "files.list" as const,
        paramsHash: "hash-dos-parametros",
        actionJson,
        correlationJson,
    };
    return {
        manager, create, expected,
        cleanup() {
            if (previous === undefined) delete process.env.HELENA_CONFIG_DIR;
            else process.env.HELENA_CONFIG_DIR = previous;
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

test("C06: token de prévia pendente não executa sem aprovação do dono", () => {
    const f = fixture();
    try {
        const preview = f.create();
        const binding = f.manager.get(preview.previewId);
        assert.ok(binding);
        const check = f.manager.consume(binding.token, f.expected);
        assert.equal(check.ok, false);
        assert.ok(!check.ok && check.code === "approval_required");
        // A prévia permanece pendente: a tentativa não a consumiu.
        assert.equal(f.manager.get(preview.previewId)?.consumed, false);
    } finally { f.cleanup(); }
});

test("C06: após approveById o token é uso único e vinculado à conta", () => {
    const f = fixture();
    try {
        const preview = f.create();
        const binding = f.manager.get(preview.previewId);
        assert.ok(binding);
        assert.deepEqual(f.manager.approveById(preview.previewId, "account-estranha"), { ok: false, code: "wrong_account" });
        assert.deepEqual(f.manager.approveById(preview.previewId, "account-owner").ok, true);
        const check = f.manager.consume(binding.token, f.expected);
        assert.equal(check.ok, true);
        assert.equal(f.manager.get(preview.previewId), undefined);
        assert.equal(f.manager.consume(binding.token, f.expected).ok, false);
    } finally { f.cleanup(); }
});
