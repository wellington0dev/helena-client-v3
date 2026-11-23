import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";

const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c05-control-"));
const originalHome = process.env.HOME;
process.env.HOME = fakeHome;

const { startLocalApi } = await import("./server.ts");
const { createEventHub } = await import("./event-hub.ts");
const { createSessionManager } = await import("./session-manager.ts");
const { loadOrCreateLocalToken } = await import("./local-token.ts");
const { saveSession, loadSession, clearSession } = await import("../cli/session-store.ts");
const { buildDesktopStatus } = await import("./desktop-status.ts");

const SECRETS = ["JWT-SEGREDO", "refresh-token", "ws-ticket-secreto", "device-credential", "possession-secret", "a1_token_de_aprovacao", "maquina-pessoal"];
const hub = createEventHub();
const token = loadOrCreateLocalToken();
const auth = { Authorization: `Bearer ${token}` };
let api: Server;
let url: string;
let cancelCalls: string[] = [];
let cancelAccepted = true;
let revokeCalls: string[] = [];
let revokeResult: { ok: boolean; code?: string } = { ok: true };
let agentState = { status: "connected" as const, lastMessageAt: undefined as string | undefined };

before(async () => {
    const session = createSessionManager({ backendUrl: "http://127.0.0.1:9", store: { load: () => loadSession(), save: saveSession, clear: clearSession }, hub });
    api = startLocalApi({
        port: 0, version: "c05-test", localToken: token, session, hub,
        desktopStatus: () => buildDesktopStatus({
            version: "c05-test", startedAt: "2026-01-01T00:00:00.000Z",
            getState: () => ({ whatsapp: { status: "disconnected" }, telegram: { status: "disconnected" }, machineAgent: agentState }),
            isLoggedIn: () => true,
            backendConfigured: () => true,
            device: () => ({ deviceId: "device-opaco-123", hasCredential: true }),
            automation: () => ({ enabled: true, skills: 3, readySkills: 2, grants: 1, enabledGrants: 1, pendingApprovals: 0 }),
            executions: () => ({ active: 1, recent: [] }),
            unreadNotifications: () => 4,
            mcpEnabled: false,
            notifier: () => ({ available: false, reason: "unsupported_platform" }),
            platform: "linux",
        }),
        executionStatus: {
            snapshot: () => ({ active: [{ correlationId: "exec-1", kind: "foreground", activityId: "a1", startedAt: "2026-01-01T00:00:00.000Z" }], recent: [] }),
            cancel: (id) => { cancelCalls.push(id); return cancelAccepted; },
        },
        automation: {
            describe: () => ({}), skills: () => [], refresh: async () => [], policy: () => ({}), history: () => [],
            previews: () => [], run: async () => ({ ok: true, status: "completed" }), approve: async () => ({ ok: true }), reject: () => true,
            revokeGrant: (id) => { revokeCalls.push(id); return revokeResult; },
        },
    });
    await new Promise<void>((r) => (api.listening ? r() : api.once("listening", () => r())));
    url = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});

after(async () => {
    process.env.HOME = originalHome;
    api.close();
    fs.rmSync(fakeHome, { recursive: true, force: true });
});

const j = (r: Response) => r.json() as Promise<Record<string, any>>;

test("C05: snapshot exige token local e rejeita Origin de navegador", async () => {
    assert.equal((await fetch(`${url}/v1/desktop/status`)).status, 401);
    assert.equal((await fetch(`${url}/v1/desktop/status`, { headers: { ...auth, Origin: "http://evil.example" } })).status, 403);
    assert.equal((await fetch(`${url}/v1/desktop/status`, { headers: auth })).status, 200);
});

test("C05: connected não é inferido de socket; confirmed exige frame real recebido", async () => {
    agentState = { status: "connected", lastMessageAt: undefined };
    let body = await j(await fetch(`${url}/v1/desktop/status`, { headers: auth }));
    assert.equal(body.backend.connected, true);
    assert.equal(body.backend.confirmed, false);
    assert.equal(body.device.lastCommunicationAt, undefined);

    agentState = { status: "connected", lastMessageAt: "2026-01-01T00:00:01.000Z" };
    body = await j(await fetch(`${url}/v1/desktop/status`, { headers: auth }));
    assert.equal(body.backend.confirmed, true);
    assert.equal(body.device.lastCommunicationAt, "2026-01-01T00:00:01.000Z");
});

test("C05: payload não contém credenciais, JWT, ticket, token de ação nem machineName", async () => {
    const text = await (await fetch(`${url}/v1/desktop/status`, { headers: auth })).text();
    for (const secret of SECRETS) assert.equal(text.includes(secret), false, `vazou: ${secret}`);
    assert.equal(/"token/i.test(text), false);
    assert.equal(/"credential/i.test(text), false);
    assert.equal(/"machineName/i.test(text), false);
    const body = JSON.parse(text);
    assert.equal(body.device.deviceId, "device-opaco-123");
    assert.equal(body.notifications.unread, 4);
});

test("C05: centro de execuções lê o registro real e cancelamento já encerrado responde 409 not_running", async () => {
    const snapshot = await j(await fetch(`${url}/v1/executions`, { headers: auth }));
    assert.equal(snapshot.active.length, 1);
    assert.equal(snapshot.active[0].correlationId, "exec-1");

    cancelCalls = [];
    cancelAccepted = true;
    const ok = await fetch(`${url}/v1/executions/exec-1/cancel`, { method: "POST", headers: auth });
    assert.equal(ok.status, 200);
    assert.deepEqual(await j(ok), { ok: true, correlationId: "exec-1", status: "cancellation_requested" });
    assert.deepEqual(cancelCalls, ["exec-1"]);

    cancelAccepted = false;
    const gone = await fetch(`${url}/v1/executions/exec-1/cancel`, { method: "POST", headers: auth });
    assert.equal(gone.status, 409);
    assert.equal((await j(gone)).status, "not_running");

    assert.equal((await fetch(`${url}/v1/executions/${encodeURIComponent("../etc")}/cancel`, { method: "POST", headers: auth })).status, 400);
});

test("C05: revogação de grant persiste pela política e erros são tipados", async () => {
    revokeCalls = [];
    revokeResult = { ok: true };
    const ok = await fetch(`${url}/v1/automation/grants/g-1/revoke`, { method: "POST", headers: auth });
    assert.equal(ok.status, 200);
    assert.deepEqual(await j(ok), { ok: true, grantId: "g-1" });
    assert.deepEqual(revokeCalls, ["g-1"]);

    revokeResult = { ok: false, code: "grant_not_found" };
    const missing = await fetch(`${url}/v1/automation/grants/g-404/revoke`, { method: "POST", headers: auth });
    assert.equal(missing.status, 409);
    assert.equal((await j(missing)).error, "grant_not_found");
});

test("C05: buildDesktopStatus não confia em backendConfigured fixo e limita erro do agente", () => {
    const status = buildDesktopStatus({
        version: "v", startedAt: "s",
        getState: () => ({ whatsapp: { status: "disconnected" }, telegram: { status: "disconnected" }, machineAgent: { status: "error", error: "x".repeat(500) } }),
        isLoggedIn: () => false,
        backendConfigured: () => false,
        device: () => undefined,
        automation: () => ({ enabled: false, skills: 0, readySkills: 0, grants: 0, enabledGrants: 0, pendingApprovals: 0 }),
        executions: () => ({ active: 0, recent: [] }),
        unreadNotifications: () => 0,
        mcpEnabled: false,
    });
    assert.equal(status.backend.configured, false);
    assert.equal(status.device.hasIdentity, false);
    assert.equal(status.device.paired, false);
    assert.equal(status.device.agentError?.length, 240);
    // C06: erro do agente é redigido antes de ser exposto à central desktop.
    const redacted = buildDesktopStatus({
        version: "v", startedAt: "s",
        getState: () => ({ whatsapp: { status: "disconnected" }, telegram: { status: "disconnected" }, machineAgent: { status: "error", error: "ws ticket hdev1_abcdef1234567890 para dono@example.com" } }),
        isLoggedIn: () => false,
        backendConfigured: () => false,
        device: () => undefined,
        automation: () => ({ enabled: false, skills: 0, readySkills: 0, grants: 0, enabledGrants: 0, pendingApprovals: 0 }),
        executions: () => ({ active: 0, recent: [] }),
        unreadNotifications: () => 0,
        mcpEnabled: false,
    });
    assert.equal(redacted.device.agentError?.includes("dono@example.com"), false);
    assert.equal(redacted.device.agentError?.includes("hdev1_abcdef1234567890"), false);
    assert.ok(redacted.device.agentError?.includes("<credencial-de-dispositivo>"));
    assert.ok(redacted.device.agentError?.includes("<email>"));
});
