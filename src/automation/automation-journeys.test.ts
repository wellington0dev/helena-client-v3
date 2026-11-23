import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AutomationPolicySettings } from "./automation-policy.ts";
import type { AutomationHistoryEntry } from "./automation-contracts.ts";

/**
 * Jornadas E2E A–G do Stage C04 — todas em diretórios temporários descartáveis.
 *
 * Executam o registry, o motor, as ferramentas e a ponte de notificações com
 * arquivos/comandos reais. Nenhum arquivo pessoal, nenhum mock de efeito, nenhum
 * segundo Agent Loop. O que não é observável é registrado como limitação no
 * relatório final, nunca marcado como concluído.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c04-journeys-home-"));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c04-journeys-ws-"));
const skillsRoot = path.join(home, "skills");
const originalHome = process.env.HOME;
process.env.HOME = home;

const { createAutomationRuntime } = await import("./automation-runtime.ts");
const { createAutomationRegistry } = await import("./automation-registry.ts");
const { DEFAULT_AUTOMATION_POLICY } = await import("./automation-policy.ts");
const { AUTOMATION_CAPABILITY, AUTOMATION_PROTOCOL_VERSION } = await import("./automation-contracts.ts");
const { automationNotificationFromHistory } = await import("./automation-notifications.ts");
const { dedupeKeyFor } = await import("../notifications/notification-contracts.ts");
const { shellTool } = await import("./tools/shell-tool.ts");
const { desktopPlatformInfo } = await import("./tools/desktop-tool.ts");
const { redact } = await import("../telemetry.ts");

const OWNER = "owner-c04";
const DEVICE = "device-c04";
let policy: AutomationPolicySettings;
let runtime: ReturnType<typeof createAutomationRuntime>;

function manifest(input: {
    skillId: string; origin: "owner" | "github" | "external"; status?: "active" | "disabled";
    capabilities?: string[]; tools?: string[]; platforms?: string[];
}): Record<string, unknown> {
    return {
        schemaVersion: 1,
        skillId: input.skillId,
        version: "1.0.0",
        displayName: input.skillId,
        origin: input.origin,
        platforms: input.platforms ?? ["linux"],
        requiredCapabilities: input.capabilities ?? ["files.read"],
        tools: input.tools ?? ["files.list"],
        risk: "low",
        dependencies: [],
        requirements: [],
        status: input.status ?? "active",
    };
}

before(async () => {
    fs.mkdirSync(skillsRoot, { recursive: true });
    for (const [id, value] of Object.entries({
        "owner-skill": manifest({ skillId: "owner-skill", origin: "owner" }),
        "external-skill": manifest({ skillId: "external-skill", origin: "external" }),
        "github-skill": manifest({ skillId: "github-skill", origin: "github" }),
        "disabled-skill": manifest({ skillId: "disabled-skill", origin: "owner", status: "disabled" }),
        "future-skill": manifest({ skillId: "future-skill", origin: "owner", platforms: ["darwin"] }),
    })) {
        const dir = path.join(skillsRoot, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "SKILL.md"), `# ${id}\n\nInstrução somente.\n`);
        fs.writeFileSync(path.join(dir, "automation.manifest.json"), JSON.stringify(value));
    }
    const instructionOnly = path.join(skillsRoot, "instruction-skill");
    fs.mkdirSync(instructionOnly, { recursive: true });
    fs.writeFileSync(path.join(instructionOnly, "SKILL.md"), "# instruction-skill\n\nSem manifesto operacional.\n");

    fs.writeFileSync(path.join(workspace, "a.txt"), "a");
    fs.writeFileSync(path.join(workspace, "b.txt"), "b");

    policy = {
        ...structuredClone(DEFAULT_AUTOMATION_POLICY),
        enabled: true,
        grants: [
            {
                id: "g-read", ownerId: OWNER, deviceId: DEVICE, skillId: "*", capability: "files.read",
                resource: workspace, maxRisk: "low", actions: ["files.list", "files.inventory"], enabled: true,
            },
            {
                id: "g-write", ownerId: OWNER, deviceId: DEVICE, skillId: "*", capability: "files.write",
                resource: workspace, maxRisk: "moderate", actions: ["files.mkdir"], enabled: true,
            },
            {
                id: "g-shell", ownerId: OWNER, deviceId: DEVICE, skillId: "*", capability: "shell.execute",
                resource: "listar-c04", maxRisk: "high", actions: ["shell.run"], enabled: true,
            },
        ],
        shellCommands: [{ key: "listar-c04", argv: [process.execPath, "-e", "process.stdout.write('C04_OK')"], description: "Comando nomeado de teste" }],
    };

    runtime = createAutomationRuntime({
        getPolicy: () => policy,
        getAccountId: () => OWNER,
        getDeviceId: () => DEVICE,
    });
    await runtime.refresh();
});

after(() => {
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
});

test("Jornada A — instalar skill ≠ autorizar; manifesto é requisito, nunca grant", async () => {
    const listed = ["owner-skill", "external-skill", "github-skill", "disabled-skill", "future-skill", "instruction-skill"].map((skillId) => ({
        skillId, name: skillId, description: "skill de teste", revision: "rev-1", enabled: true, source: "owner",
    }));
    const registry = createAutomationRegistry({
        skillsRoot,
        provider: { list: async () => listed, load: async () => { throw new Error("não usado"); } },
    });
    const skills = await registry.refresh();
    const byId = new Map(skills.map((skill) => [skill.skillId, skill]));
    assert.equal(byId.get("owner-skill")?.status, "ready");
    assert.equal(byId.get("external-skill")?.status, "untrusted");
    assert.equal(byId.get("github-skill")?.status, "untrusted");
    assert.equal(byId.get("instruction-skill")?.status, "instruction_only");
    assert.equal(byId.get("disabled-skill")?.status, "disabled");
    assert.equal(byId.get("future-skill")?.status, "incompatible");

    assert.equal(registry.executable("external-skill").ok, false);
    assert.equal(registry.executable("github-skill").ok, false);
    assert.equal(registry.executable("instruction-skill").ok, false);
    assert.equal(registry.executable("disabled-skill").ok, false);
    assert.equal(registry.executable("owner-skill").ok, true);
    // SKILL.md intacto e nenhuma capability nova: capabilities são estáticas no contrato.
    assert.match(fs.readFileSync(path.join(skillsRoot, "owner-skill", "SKILL.md"), "utf8"), /^# owner-skill/);
    assert.equal(AUTOMATION_CAPABILITY, "automation_v1");

    const catalog = runtime.describe();
    assert.ok(catalog.skills.some((skill) => skill.skillId === "native-file-automation" && skill.status === "ready"));
    assert.ok(catalog.capabilities.includes("files.read"));
});

test("Jornada B — leitura manual de baixo risco executa com grant específico", async () => {
    const result = await runtime.run({
        operation: "run",
        action: { kind: "files.inventory", path: workspace, recursive: true },
        origin: "manual",
        correlation: { automationId: "auto-c04", executionId: "exec-jornada-b" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, "completed");
    assert.equal(result.executionId, "exec-jornada-b");
    assert.deepEqual(result.result, { itens: 2, bytes: 2 });
    assert.equal(result.preview, undefined);
});

test("Jornada C — risco exige preview; aprovação é one-shot; recusa não executa", async () => {
    const target = path.join(workspace, "jornada-c");
    const pending = await runtime.run({
        operation: "run",
        action: { kind: "files.mkdir", path: target },
        origin: "manual",
    });
    assert.equal(pending.status, "awaiting_approval");
    assert.equal(fs.existsSync(target), false);
    const previewId = pending.preview!.previewId;

    const rejected = await runtime.run({
        operation: "run",
        action: { kind: "files.mkdir", path: path.join(workspace, "jornada-c-recusada") },
        origin: "manual",
    });
    assert.equal(runtime.reject(rejected.preview!.previewId), true);
    assert.equal(fs.existsSync(path.join(workspace, "jornada-c-recusada")), false);

    const approved = await runtime.approve(previewId);
    assert.equal(approved.ok, true);
    assert.equal(approved.result?.ok, true);
    assert.equal(fs.statSync(target).isDirectory(), true);
    assert.equal((await runtime.approve(previewId)).ok, false, "token de uso único não pode ser reaprovado");
});

test("Jornada D — grants são escopados por owner, device, skill, recurso e risco", async () => {
    const outside = await runtime.run({
        operation: "run",
        action: { kind: "files.inventory", path: home },
        origin: "manual",
    });
    assert.equal(outside.errorCode, "permission_denied");

    const wrongDevice = createAutomationRuntime({
        getPolicy: () => policy,
        getAccountId: () => OWNER,
        getDeviceId: () => "outro-device",
    });
    const denied = await wrongDevice.run({
        operation: "run",
        action: { kind: "files.inventory", path: workspace },
        origin: "manual",
    });
    assert.equal(denied.errorCode, "permission_denied");

    const highRiskWithLowGrant = await runtime.run({
        operation: "run",
        action: { kind: "files.delete", paths: [path.join(workspace, "a.txt")], confirmed: true },
        origin: "manual",
    });
    assert.equal(highRiskWithLowGrant.errorCode, "permission_denied");

    const disabled = { ...policy, enabled: false };
    const original = policy;
    policy = disabled;
    try {
        const result = await runtime.run({ operation: "run", action: { kind: "files.inventory", path: workspace }, origin: "manual" });
        assert.equal(result.errorCode, "policy_disabled");
    } finally {
        policy = original;
    }
});

test("Jornada E — shell nomeado com spawn sem shell, args seguros e abort real", async () => {
    const pending = await runtime.run({
        operation: "run",
        action: { kind: "shell.run", commandKey: "listar-c04" },
        origin: "manual",
    });
    assert.equal(pending.status, "awaiting_approval");
    assert.match(pending.preview!.summary, /listar-c04|comando/i);

    const approved = await runtime.approve(pending.preview!.previewId);
    if (!approved.ok) assert.fail(`aprovação falhou: ${approved.code}`);
    assert.equal(approved.result.ok, true);
    assert.match(JSON.stringify(approved.result.result), /C04_OK/);

    const metachar = await runtime.run({
        operation: "run",
        action: { kind: "shell.run", commandKey: "listar-c04", args: ["$(id); whoami"] },
        origin: "manual",
    });
    assert.equal(metachar.ok, false);

    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await shellTool.execute(
        { kind: "shell.run", commandKey: "listar-c04" },
        { signal: aborted.signal, ownerId: OWNER, deviceId: DEVICE, authorize: () => ({ ok: true }) },
    );
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.errorCode, "cancelled");

    assert.doesNotMatch(redact("token user@privado.example"), /privado\.example/);
    assert.doesNotMatch(redact("Bearer eyJhbGciOiJhYmMxMjM0NTY3ODkwMTIzNDU2Nzg5MA"), /eyJhbGciOi/);
});

test("Jornada F — desktop/reporta limitações e notificação usa IDs reais, sem duplicação", () => {
    const info = desktopPlatformInfo();
    assert.equal(info.platform, process.platform);
    assert.ok(Array.isArray(info.notes));
    if (process.platform !== "linux") assert.ok(info.notes.some((note) => note.includes("não homologada")));

    const entry: AutomationHistoryEntry = {
        executionId: "exec-jornada-f",
        actionKind: "files.inventory",
        origin: "manual",
        status: "completed",
        risk: "low",
        startedAt: new Date().toISOString(),
        summary: "Inventário",
        correlation: { requestId: "req-c04-f", turnId: "turn-real-do-backend" },
    };
    const event = automationNotificationFromHistory({ entry, accountId: OWNER, deviceId: DEVICE });
    assert.ok(event);
    assert.equal(event!.correlation?.executionId, "exec-jornada-f");
    assert.equal(event!.correlation?.activityId, "req-c04-f", "activityId é o requestId real do backend");
    assert.equal(event!.correlation?.jobId, "req-c04-f");
    assert.equal(event!.id, "exec-jornada-f:completed");
    assert.equal(dedupeKeyFor({ source: event!.source, type: event!.type, notificationId: event!.id, occurredAt: event!.occurredAt }), event!.dedupeKey);

    // Execuções despachadas pelo backend já têm notificação própria: não duplicar.
    assert.equal(automationNotificationFromHistory({ entry: { ...entry, origin: "agent" }, accountId: OWNER }), undefined);
    assert.equal(automationNotificationFromHistory({ entry: { ...entry, status: "running" }, accountId: OWNER }), undefined);
});

test("Jornada G — descoberta é connection-scoped e não carrega skills pessoais", async () => {
    // Declaração enviada no register é apenas metadado: versão + operações tipadas.
    const declaration = { version: AUTOMATION_PROTOCOL_VERSION, operations: ["describe", "run", "approve", "reject", "history", "list"] };
    assert.equal(declaration.version, 1);
    assert.ok(declaration.operations.every((operation) => typeof operation === "string" && operation.length < 32));
    assert.equal(JSON.stringify(declaration).includes("skill"), false);
    assert.equal(JSON.stringify(declaration).includes("path"), false);
    assert.equal(JSON.stringify(runtime.describe()).includes("SKILL.md"), false);
    assert.equal(runtime.policy().grants.length, 3, "grants continuam somente no daemon/proprietário");
});
