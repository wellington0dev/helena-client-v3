import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const fakeConfig = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c05-grant-"));
const previous = process.env.HELENA_CONFIG_DIR;
process.env.HELENA_CONFIG_DIR = fakeConfig;

const { revokeAutomationGrant } = await import("./revoke-grant.ts");
const { configFilePath, loadFileConfig } = await import("./config-store.ts");
const { config } = await import("../config.ts");
const { evaluateAutomationPolicy } = await import("../automation/automation-policy.ts");

const grant = (id: string) => ({
    id, ownerId: "owner-1", deviceId: "device-1", skillId: "skill-1", capability: "files.read" as const,
    resource: "/tmp/helena-c05-grant-lib", maxRisk: "low" as const, actions: ["files.list"], enabled: true,
});
const policy = { enabled: true, grants: [grant("g-1"), grant("g-2")], shellCommands: [], desktopApps: [] };

before(() => {
    fs.mkdirSync(fakeConfig, { recursive: true });
    fs.writeFileSync(configFilePath(), JSON.stringify({ automationPolicy: policy }), { mode: 0o600 });
});

after(() => {
    if (previous === undefined) delete process.env.HELENA_CONFIG_DIR;
    else process.env.HELENA_CONFIG_DIR = previous;
    fs.rmSync(fakeConfig, { recursive: true, force: true });
});

test("C05: revogação remove o grant do arquivo 0600 e do runtime efetivo", () => {
    assert.deepEqual(revokeAutomationGrant("g-1"), { ok: true });
    assert.deepEqual(loadFileConfig().automationPolicy?.grants.map((g) => g.id), ["g-2"]);
    assert.deepEqual(config.automationPolicy?.grants.map((g) => g.id), ["g-2"]);
    assert.equal(fs.statSync(configFilePath()).mode & 0o777, 0o600);
    assert.equal(evaluateAutomationPolicy(config.automationPolicy, {
        ownerId: "owner-1", deviceId: "device-1", skillId: "skill-1",
        resource: "/tmp/helena-c05-grant-lib/a.txt", action: { kind: "files.list", path: "/tmp/helena-c05-grant-lib/a.txt" },
    }).ok, true, "o grant restante continua válido");
});

test("C05: revogação repetida, ID inválido e grant inexistente falham fechado", () => {
    assert.deepEqual(revokeAutomationGrant("g-1"), { ok: false, code: "grant_not_found" });
    assert.deepEqual(revokeAutomationGrant("../etc/passwd"), { ok: false, code: "invalid_grant_id" });
    assert.deepEqual(loadFileConfig().automationPolicy?.grants.map((g) => g.id), ["g-2"]);
});

test("C05: config sem política não é criada por acidente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c05-no-policy-"));
    const old = process.env.HELENA_CONFIG_DIR;
    process.env.HELENA_CONFIG_DIR = dir;
    try {
        assert.deepEqual(revokeAutomationGrant("g-1"), { ok: false, code: "no_policy" });
    } finally {
        process.env.HELENA_CONFIG_DIR = old;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
