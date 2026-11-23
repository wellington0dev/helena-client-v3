import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEventHub } from "../local-api/event-hub.ts";
import { createActionSigner, loadActionSecret } from "./notification-actions.ts";
import { isExpired, type NotificationEvent, type NotificationSink, type NotificationStage } from "./notification-contracts.ts";
import { createLinuxNotificationAdapter } from "./linux-notification-adapter.ts";
import { createPreferencesStore } from "./notification-preferences.ts";
import { resolveNotificationRoute } from "./notification-routes.ts";
import { createNotificationService, type BackendNotificationFrame } from "./notification-service.ts";
import { createNotificationStore } from "./notification-store.ts";

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "hl-notifications-"));
}

function event(overrides: Partial<NotificationEvent> = {}): NotificationEvent {
    return {
        id: "n1",
        dedupeKey: "local|exec.completed|n1||1795348800",
        type: "exec.completed",
        severity: "success",
        title: "Execução concluída",
        body: "Operação local completed.",
        accountId: "user-1",
        occurredAt: "2026-11-22T12:00:00.000Z",
        source: "local",
        sensitive: false,
        category: "system",
        ...overrides,
    };
}

function setup(dir: string, options: { sinks?: NotificationSink[]; account?: string } = {}) {
    const hub = createEventHub({ keepTypes: ["notification.created", "notification.accepted", "notification.delivery"] });
    const store = createNotificationStore({ filePath: path.join(dir, "notifications.json") });
    const preferences = createPreferencesStore({ filePath: path.join(dir, "preferences.json") });
    const signer = createActionSigner("teste-segredo-local-com-primavera-1234567890");
    const published: Array<{ type: string; data: unknown }> = [];
    hub.subscribe((item) => published.push({ type: item.type, data: item.data }));
    const service = createNotificationService({
        hub, store, preferences, signer,
        sinks: options.sinks ?? [],
        getAccountId: () => options.account ?? "user-1",
        now: () => "2026-11-22T12:00:05.000Z",
    });
    service.start();
    return { hub, store, preferences, signer, service, published };
}

test("histórico: isolamento por conta, dedupe, paginação e escrita 0600", () => {
    const dir = tempDir();
    const file = path.join(dir, "notifications.json");
    const store = createNotificationStore({ filePath: file });
    const first = event();
    store.put(first);
    const replay = store.put({ ...first, title: "OUTRO TÍTULO" });
    assert.equal(replay.id, first.id, "dedupe não cria novo registro");
    assert.equal(store.list("user-1").length, 1);
    assert.equal(store.list("user-2").length, 0, "isolamento por conta");
    for (let i = 0; i < 5; i++) {
        store.put(event({ id: `n${i}`, dedupeKey: `k${i}`, occurredAt: new Date(Date.UTC(2026, 10, 22, 12, 0, i)).toISOString() }));
    }
    const page = store.page("user-1", { limit: 2, offset: 1 });
    assert.equal(page.items.length, 2);
    assert.equal(page.total, 6);
    assert.deepEqual(page.items.map((item) => item.id), ["n3", "n2"]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    store.clear("user-1");
    assert.equal(store.list("user-1").length, 0);
    assert.equal(store.list("user-2").length, 0);
});

test("histórico: expiração é expícita, não reatribui deliveredAt", () => {
    const dir = tempDir();
    const store = createNotificationStore({ filePath: path.join(dir, "notifications.json") });
    const expires = Date.now() + 60_000;
    const record = store.put(event({ expiresAt: new Date(expires).toISOString() }));
    assert.equal(isExpired(record, expires - 1), false);
    assert.equal(isExpired(record, expires + 1), true);
    assert.equal(store.page("user-1").total, 1);
    assert.equal(store.page("user-1", { includeExpired: true }).total, 1);
    assert.equal(store.purgeExpired(expires + 1), 1);
    assert.equal(store.page("user-1", { includeExpired: true }).total, 0);
    assert.equal(record.stages.includes("created"), true);
    assert.equal(record.stages.includes("received"), true);
});

test("preferências por conta/categoria e rejeição de campo inválido", () => {
    const dir = tempDir();
    const prefs = createPreferencesStore({ filePath: path.join(dir, "preferences.json") });
    assert.equal(prefs.allows("user-1", event({ category: "automation" })), true);
    assert.deepEqual(prefs.patch("user-1", { enabled: { automation: false } }), {
        ok: true,
        preferences: { ...prefs.get("user-1"), enabled: { ...prefs.get("user-1").enabled, automation: false } },
    });
    assert.equal(prefs.allows("user-1", event({ category: "automation" })), false);
    assert.equal(prefs.allows("user-2", event({ category: "automation" })), true);
    assert.equal(prefs.patch("user-1", { enabled: { categoria_inexistente: true } as never }).ok, false);
});

test("ações: token opaco, HMAC válido, allowlist e conta correta", () => {
    const signer = createActionSigner("segredo-de-teste-com-32-caracteres-000");
    const base = event();
    const action = signer.create({ event: base, accountId: "user-1", actionId: "ver", label: "Ver", route: "/chat/session-1" });
    assert.equal(action.route, "/dashboard", "rota com recurso não é aceita como livre");
    const allowed = signer.create({ event: base, accountId: "user-1", actionId: "ver", label: "Ver", route: "/chat" });
    assert.equal(allowed.route, "/chat");
    assert.equal(allowed.token.startsWith("n1_"), true);
    assert.equal(allowed.token.includes("/chat"), false, "token não revela a rota");
    const record = { ...base, category: "system" as const, stages: ["created", "received"] as NotificationStage[], createdAt: base.occurredAt, actions: [allowed] };
    assert.deepEqual(signer.verify({ token: allowed.token, record, accountId: "user-1" }), { ok: true, route: "/chat", actionId: "ver" });
    assert.equal(signer.verify({ token: allowed.token, record, accountId: "user-2" }).ok, false);
    assert.equal(signer.verify({ token: allowed.token.slice(0, -1) + "x", record, accountId: "user-1" }).ok, false);
    assert.equal(resolveNotificationRoute("javascript:alert(1)"), "/dashboard");
    assert.equal(resolveNotificationRoute("/settings"), "/settings");
});

test("service: etapas separadas, dedupe no SO e publicação no hub", async () => {
    const dir = tempDir();
    let deliveries = 0;
    const sink: NotificationSink = {
        async deliver(reduced) {
            deliveries++;
            assert.equal(reduced.body, "", "sensitive=true reduz o corpo antes do SO");
            return { ok: true, at: "2026-11-22T12:00:06.000Z", osId: "os-42" };
        },
    };
    const { service, store, published } = setup(dir, { sinks: [sink] });
    const first = await service.receive(event({ sensitive: true, category: "reminder" }));
    assert.ok(first);
    assert.deepEqual(first.stages, ["created", "received", "accepted"]);
    assert.equal(first.receivedAt, "2026-11-22T12:00:05.000Z");
    assert.equal(first.acceptedAt, "2026-11-22T12:00:06.000Z");
    await service.receive(event({ sensitive: true, category: "reminder" }));
    assert.equal(deliveries, 1, "reenvio não mostra segunda notificação no SO");
    assert.equal(store.list("user-1").length, 1);
    assert.ok(published.some((item) => item.type === "notification.created"));
    assert.ok(published.some((item) => item.type === "notification.accepted"));
    assert.equal(service.markRead(first.id), true);
    assert.equal(service.unreadCount(), 0);
    assert.equal(service.page({ unreadOnly: true }).total, 0);
    service.stop();
});

test("service: frame backend vira evento autenticado com correlação real e ação validável", async () => {
    const dir = tempDir();
    const { service, signer } = setup(dir);
    const frame: BackendNotificationFrame = {
        type: "notification",
        notificationId: "auto-123",
        category: "automation",
        severity: "success",
        title: "Automação concluída",
        body: "Token Bearer abcdefghijklmnop e senha 1234567890 foram redigidos",
        route: "../../etc/passwd",
        occurredAt: "2026-11-22T12:00:00.000Z",
        correlation: { executionId: "exec-real-1", turnId: "turn-real-1" },
        actions: [{ id: "abrir", label: "Abrir", route: "/automations" }],
    };
    const record = await service.fromBackend(frame);
    assert.ok(record);
    assert.equal(record.source, "backend-ws");
    assert.equal(record.route, "/dashboard");
    assert.equal(record.category, "automation");
    assert.deepEqual(record.correlation, { executionId: "exec-real-1", turnId: "turn-real-1" });
    assert.ok(!record.body.includes("abcdefghijklmnop"), "token bruto não aparece no corpo");
    assert.ok(!record.body.includes("1234567890"), "número longo é redigido");
    const action = record.actions?.[0];
    assert.ok(action);
    const opened = service.open(action.token);
    assert.equal(opened.ok, true);
    assert.equal(opened.route, "/automations", "ação usa rota própria, também validada pela allowlist");
    assert.equal(service.consumePendingRoute(), "/automations");
    assert.equal(service.consumePendingRoute(), undefined);
    assert.equal(signer.verify({ token: "n1_invalido", record, accountId: "user-1" }).ok, false);
    service.stop();
});

test("service: sem conta autenticada nada é gravado nem executado", async () => {
    const dir = tempDir();
    const { service, store } = setup(dir, { account: "" });
    assert.equal(await service.receive(event()), undefined);
    assert.equal(service.list().length, 0);
    assert.equal(store.list("").length, 0);
    assert.equal(service.open("qualquer").ok, false);
    service.stop();
});

test("adaptador Linux: argv sem shell, sem sessão falha, sem root", async () => {
    const calls: Array<{ command: string; args: string[]; options: { shell?: boolean } }> = [];
    const fakeSpawn = ((command: string, args: string[], options: { shell?: boolean }) => {
        calls.push({ command, args, options });
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        queueMicrotask(() => {
            child.stdout.emit("data", "(uint32 77,)");
            child.emit("close", 0);
        });
        return child;
    }) as never;

    const offline = createLinuxNotificationAdapter({
        spawnFn: fakeSpawn,
        getenv: (name) => name === "PATH" ? process.env.PATH : undefined,
    });
    assert.deepEqual(offline.available(), { ok: false, reason: "no_session" });
    assert.equal((await offline.deliver(event())).reason, "no_session");
    assert.equal(calls.length, 0);

    const online = createLinuxNotificationAdapter({
        spawnFn: fakeSpawn,
        getenv: (name) => {
            if (name === "PATH") return process.env.PATH;
            if (name === "DBUS_SESSION_BUS_ADDRESS") return "unix:path=/run/user/1000/bus";
            return undefined;
        },
    });
    assert.equal(online.available().ok, true);
    const result = await online.deliver(event({ title: "Olá; echo HACK", body: "corpo", category: "reminder" }));
    assert.equal(result.ok, true);
    assert.equal(result.osId, "77");
    const call = calls[0];
    assert.equal(call.command, "gdbus");
    assert.equal(call.options.shell, false);
    assert.equal(call.args[1], "--session");
    assert.ok(call.args.includes("org.freedesktop.Notifications.Notify"));
    assert.ok(call.args.includes("Olá; echo HACK"), "conteúdo é um argv, nunca concatenação de shell");
    assert.ok(!call.args.some((arg) => arg.includes("shell:true")));
    assert.equal((await online.close("77")).ok, true);
    const closed = calls[1];
    assert.ok(closed.args.includes("org.freedesktop.Notifications.CloseNotification"));
});

test("adaptador Linux: monitor converte ActionInvoked/NotificationClosed em sinais de volta ao daemon", () => {
    const calls: Array<{ args: string[]; options: { shell?: boolean } }> = [];
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    let killed = false;
    child.kill = () => { killed = true; };
    const fakeSpawn = ((_command: string, args: string[], options: { shell?: boolean }) => {
        calls.push({ args, options });
        return child;
    }) as never;
    const adapter = createLinuxNotificationAdapter({ spawnFn: fakeSpawn });
    const signals: Array<{ kind: string; id: string; key?: string }> = [];
    const monitor = adapter.monitor((signal) => signals.push(signal));

    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.shell, false);
    assert.ok(calls[0].args.includes("monitor"));
    child.stdout.emit("data", "ActionInvoked(uint32 77, 'abrir')\n");
    child.stdout.emit("data", "NotificationClosed(uint32 77, 2)\nparcial");
    assert.deepEqual(signals, [
        { kind: "action", id: "77", key: "abrir" },
        { kind: "closed", id: "77" },
    ]);
    monitor.stop();
    assert.equal(killed, true);
});

test("adaptador Linux: corpo sensível nunca chega ao notificador do SO", async () => {
    const calls: string[][] = [];
    const fakeSpawn = ((_command: string, args: string[], _options: unknown) => {
        calls.push(args);
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        queueMicrotask(() => {
            child.stdout.emit("data", "(uint32 99,)");
            child.emit("close", 0);
        });
        return child;
    }) as never;
    const adapter = createLinuxNotificationAdapter({
        spawnFn: fakeSpawn,
        getenv: (name) => name === "DBUS_SESSION_BUS_ADDRESS" ? "unix:path=/run/user/1000/bus" : name === "PATH" ? process.env.PATH : undefined,
    });
    const result = await adapter.deliver(event({ title: "Segredo do usuário", body: "senha=abc123", sensitive: true }));
    assert.equal(result.ok, true);
    const argv = calls[0] ?? [];
    assert.ok(argv.includes("Helena — atualização de execução"));
    assert.ok(!argv.includes("senha=abc123"));
    assert.ok(!argv.includes("Segredo do usuário"));
});

test("chave local de ações é persistida com 0600 e estável", () => {
    const dir = tempDir();
    const previous = process.env.HELENA_CONFIG_DIR;
    process.env.HELENA_CONFIG_DIR = dir;
    try {
        const first = loadActionSecret();
        const second = loadActionSecret();
        assert.equal(first, second);
        const file = path.join(dir, "notification-actions.key");
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    } finally {
        if (previous === undefined) delete process.env.HELENA_CONFIG_DIR;
        else process.env.HELENA_CONFIG_DIR = previous;
    }
});
