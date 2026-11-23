import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEventHub } from "./event-hub.ts";
import { createSessionManager, type SessionStore } from "./session-manager.ts";
import { getState, updateMachineAgent } from "./status-bus.ts";
import { stopMachineAgent } from "../machine-agent.ts";
import { createActionSigner } from "../notifications/notification-actions.ts";
import { createNotificationService } from "../notifications/notification-service.ts";
import type { NotificationEvent } from "../notifications/notification-contracts.ts";
import { createNotificationStore } from "../notifications/notification-store.ts";
import { createPreferencesStore } from "../notifications/notification-preferences.ts";

const jwt = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.s`;

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "hl-lifecycle-"));
}

test("C06: logout/expiração entregam o accountId do JWT descartado ao onLogout", () => {
    let loaded: { accessToken: string; refreshToken?: string } | undefined = { accessToken: jwt("user-anterior"), refreshToken: "rt" };
    const store: SessionStore = {
        load: () => loaded,
        save: (accessToken, refreshToken) => { loaded = { accessToken, refreshToken }; },
        clear: () => { loaded = undefined; },
    };
    const received: Array<string | undefined> = [];
    const session = createSessionManager({
        backendUrl: "http://127.0.0.1:1",
        hub: createEventHub(),
        store,
        fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch,
        onLogout: (accountId) => { received.push(accountId); },
    });
    session.logout();
    assert.deepEqual(received, ["user-anterior"]);
    assert.equal(loaded, undefined);
});

test("C06: clear(accountOverride) apaga histórico e rota pendente da conta descartada", () => {
    const dir = tempDir();
    const store = createNotificationStore({ filePath: path.join(dir, "notifications.json") });
    const event: NotificationEvent = {
        id: "n-lifecycle", dedupeKey: "local|exec.completed|n-lifecycle||t",
        type: "exec.completed", severity: "success", title: "Execução", body: "ok",
        accountId: "user-anterior", occurredAt: "2026-11-22T12:00:00.000Z",
        source: "local", sensitive: false, category: "system",
    };
    store.put(event);
    store.setPendingRoute("user-anterior", "/chat");
    // Simula o estado real do logout: o accountId global já é undefined.
    let current: string | undefined;
    const service = createNotificationService({
        hub: createEventHub(), store,
        preferences: createPreferencesStore({ filePath: path.join(dir, "preferences.json") }),
        signer: createActionSigner("segredo-local-de-teste-0123456789"),
        sinks: [], getAccountId: () => current,
    });
    service.clear("user-anterior");
    assert.equal(store.page("user-anterior", {}).items.length, 0);
    assert.equal(store.pendingRoute("user-anterior"), undefined);
});

test("C06: parar o agente limpa o retrato de conexão (sem connected/confirmed obsoleto)", () => {
    updateMachineAgent({ status: "connected", lastMessageAt: new Date().toISOString(), error: undefined });
    assert.equal(getState().machineAgent.status, "connected");
    stopMachineAgent();
    assert.equal(getState().machineAgent.status, "disconnected");
    assert.equal(getState().machineAgent.lastMessageAt, undefined);
});
