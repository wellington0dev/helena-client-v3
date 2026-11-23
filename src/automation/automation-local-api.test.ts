import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import type { AutomationRuntime } from "./automation-runtime.ts";
import type { AutomationPolicySettings } from "./automation-policy.ts";

/**
 * Integração REAL das rotas `/v1/automation/*` num workspace descartável.
 *
 *Não é mock nem teste de contrato: o servidor HTTP local sobe com token real e
 * o runtime de automação executa operações de verdade em arquivos temporários.
 * Nenhum arquivo pessoal do usuário é tocado.
 */
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c04-api-home-"));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c04-api-ws-"));
const originalHome = process.env.HOME;
process.env.HOME = fakeHome;

const { startLocalApi } = await import("../local-api/server.ts");
const { createEventHub } = await import("../local-api/event-hub.ts");
const { createAutomationRuntime } = await import("./automation-runtime.ts");
const { DEFAULT_AUTOMATION_POLICY } = await import("./automation-policy.ts");
const { validateAutomationRequest } = await import("./automation-contracts.ts");

const OWNER = "user-c04";
const DEVICE = "device-c04";
const LOCAL_TOKEN = "c04-local-token-" + "a".repeat(48);
let policy: AutomationPolicySettings;
let runtime: AutomationRuntime;
let api: Server;
let apiUrl: string;
let historyEvents = 0;

const auth = { Authorization: `Bearer ${LOCAL_TOKEN}`, "Content-Type": "application/json" };

before(async () => {
    fs.writeFileSync(path.join(workspace, "relatorio.txt"), "conteúdo de exemplo");
    fs.writeFileSync(path.join(workspace, "notas.md"), "# notas");
    fs.mkdirSync(path.join(workspace, "subpasta"));
    fs.writeFileSync(path.join(workspace, "subpasta", "outro.txt"), "mais conteúdo");

    policy = {
        ...structuredClone(DEFAULT_AUTOMATION_POLICY),
        enabled: true,
        grants: [
            {
                id: "grant-leitura", ownerId: OWNER, deviceId: DEVICE, skillId: "*",
                capability: "files.read", resource: workspace, maxRisk: "low",
                actions: ["files.list", "files.inventory"], enabled: true,
            },
            {
                id: "grant-escrita", ownerId: OWNER, deviceId: DEVICE, skillId: "*",
                capability: "files.write", resource: workspace, maxRisk: "moderate",
                actions: ["files.mkdir"], enabled: true,
            },
        ],
    };

    runtime = createAutomationRuntime({
        getPolicy: () => policy,
        getAccountId: () => OWNER,
        getDeviceId: () => DEVICE,
        localSkills: { list: async () => [], load: async () => { throw new Error("sem skills no teste"); } },
        onHistory: () => { historyEvents += 1; },
    });
    await runtime.refresh();

    const session = {
        isLoggedIn: () => true,
        hasRefreshSession: () => false,
        login: async () => ({ user: {} }),
        register: async () => ({ user: {} }),
        getAccessToken: async () => "jwt-teste",
        logout: () => {},
        adoptToken: () => {},
        authedFetch: async () => new Response("{}", { status: 200 }),
    };
    api = startLocalApi({
        port: 0,
        version: "test",
        localToken: LOCAL_TOKEN,
        session,
        hub: createEventHub(),
        automation: runtime,
    });
    await new Promise<void>((resolve) => (api.listening ? resolve() : api.once("listening", resolve)));
    apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
});

after(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    process.env.HOME = originalHome;
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
});

const get = (p: string, headers: Record<string, string> = auth) => fetch(`${apiUrl}${p}`, { headers });
const post = (p: string, body: unknown, headers: Record<string, string> = auth) =>
    fetch(`${apiUrl}${p}`, { method: "POST", headers, body: JSON.stringify(body) });
const json = (r: Response) => r.json() as Promise<Record<string, any>>;

test("rotas /v1/automation exigem o token local antes de qualquer leitura", async () => {
    assert.equal((await get("/v1/automation/capabilities", {})).status, 401);
    assert.equal((await get("/v1/automation/skills", { Authorization: "Bearer errada" })).status, 401);
    assert.equal((await post("/v1/automation/run", { operation: "run" }, {})).status, 401);
});

test("GET capabilities/skills/policy/previews/history devolvem estado real do runtime", async () => {
    const caps = await json(await get("/v1/automation/capabilities"));
    assert.equal(caps.version, 1);
    assert.ok(Array.isArray(caps.capabilities) && caps.capabilities.includes("files.read"));
    assert.ok(Array.isArray(caps.operations) && caps.operations.includes("files.inventory"));

    const skills = await json(await get("/v1/automation/skills"));
    assert.ok(Array.isArray(skills.skills));

    const shownPolicy = await json(await get("/v1/automation/policy"));
    assert.equal(shownPolicy.enabled, true);
    assert.equal(shownPolicy.grants.length, 2);

    assert.deepEqual(await json(await get("/v1/automation/previews")), { items: [] });
    assert.deepEqual(await json(await get("/v1/automation/history?limit=5")), { items: [] });
});

test("run manual de baixo risco executa de verdade, sem preview e com executionId real", async () => {
    const response = await post("/v1/automation/run", {
        operation: "run",
        action: { kind: "files.inventory", path: workspace, recursive: true, limit: 50 },
        origin: "manual",
    });
    assert.equal(response.status, 200);
    const body = await json(response);
    assert.equal(body.ok, true);
    assert.equal(body.status, "completed");
    assert.match(body.executionId, /^exec_/);
    assert.deepEqual(body.result, { itens: 3, bytes: 41 });
    assert.equal(body.preview, undefined);
    assert.ok(historyEvents > 0);
});

test("ação de risco moderado devolve prévia 202 e NÃO muta nada antes da aprovação", async () => {
    const target = path.join(workspace, "criada-pela-automacao");
    const response = await post("/v1/automation/run", {
        operation: "run",
        action: { kind: "files.mkdir", path: target },
        origin: "manual",
        correlation: { requestId: "req-c04-1" },
    });
    assert.equal(response.status, 202);
    const body = await json(response);
    assert.equal(body.status, "awaiting_approval");
    assert.equal(body.ok, false);
    assert.equal(body.preview.risk, "moderate");
    assert.equal(body.preview.requiresConfirmation, true);
    assert.match(body.preview.previewId, /^ap_[0-9a-f]{32}$/);
    assert.equal(fs.existsSync(target), false, "nenhuma mutação antes da aprovação");

    const previews = await json(await get("/v1/automation/previews"));
    assert.equal(previews.items.length, 1);
    assert.equal(previews.items[0].previewId, body.preview.previewId);
    assert.ok(previews.items[0].effects.length > 0);
});

test("approve executa a ação aprovada, vincula a prévia e é one-shot", async () => {
    const previews = await json(await get("/v1/automation/previews"));
    const previewId = previews.items[0].previewId as string;
    const target = path.join(workspace, "criada-pela-automacao");

    const response = await post("/v1/automation/approve", { previewId });
    assert.equal(response.status, 200);
    const body = await json(response);
    assert.equal(body.ok, true);
    assert.equal(body.status, "completed");
    assert.equal(fs.statSync(target).isDirectory(), true);

    const reused = await post("/v1/automation/approve", { previewId });
    assert.equal(reused.status, 422);
    const reusedBody = await json(reused);
    assert.equal(reusedBody.error, "not_found");
    assert.equal((await json(await get("/v1/automation/previews"))).items.length, 0);
});

test("reject remove a prévia e não executa nada; previewId inválido é recusado", async () => {
    const target = path.join(workspace, "recusada");
    const pending = await post("/v1/automation/run", {
        operation: "run",
        action: { kind: "files.mkdir", path: target },
        origin: "manual",
    });
    assert.equal(pending.status, 202);
    const previewId = ((await json(pending)).preview as { previewId: string }).previewId;

    assert.equal((await post("/v1/automation/reject", { previewId: "curto" })).status, 400);
    assert.equal((await json(await post("/v1/automation/reject", { previewId }))).ok, true);
    assert.equal(fs.existsSync(target), false);
    assert.equal((await json(await get("/v1/automation/previews"))).items.length, 0);
});

test("mudança de parâmetros após a prévia exige nova validação (token vinculado)", async () => {
    const primeiro = path.join(workspace, "vinculada-a");
    const segundo = path.join(workspace, "vinculada-b");
    const pending = await post("/v1/automation/run", {
        operation: "run",
        action: { kind: "files.mkdir", path: primeiro },
        origin: "manual",
    });
    const preview = ((await json(pending)).preview as { previewId: string; paramsHash: string });
    assert.ok(preview.paramsHash);

    // Tentativa de reutilizar a aprovação com outro destino: o token do binding
    // é validado contra actionJson/paramsHash e a mutação é recusada.
    const binding = runtime.approvals.get(preview.previewId);
    assert.ok(binding);
    const altered = await runtime.run({
        operation: "run",
        action: { kind: "files.mkdir", path: segundo },
        origin: "manual",
        approvalToken: binding!.token,
    });
    assert.equal(altered.ok, false);
    assert.equal(altered.errorCode, "approval_stale");
    assert.equal(fs.existsSync(segundo), false);
    assert.equal(fs.existsSync(primeiro), false);

    // A prévia original continua íntegra e pode ser aprovada uma única vez.
    // A rota devolve o corpo do resultado da engine (já sem envelope).
    const approvedBody = await json(await post("/v1/automation/approve", { previewId: preview.previewId }));
    assert.equal(approvedBody.ok, true);
    assert.equal(approvedBody.status, "completed");
    assert.equal(fs.statSync(primeiro).isDirectory(), true);
});

test("política desabilitada falha fechada mesmo comParâmetros válidos", async () => {
    policy = { ...policy, enabled: false };
    try {
        const response = await post("/v1/automation/run", {
            operation: "run",
            action: { kind: "files.inventory", path: workspace },
            origin: "manual",
        });
        assert.equal(response.status, 422);
        assert.equal((await json(response)).errorCode, "policy_disabled");
    } finally {
        policy = { ...policy, enabled: true };
    }
});

test("payload não autorizado não atravessa a fronteira (path policy e action kind)", async () => {
    assert.equal(validateAutomationRequest({
        operation: "run",
        action: { kind: "files.delete", paths: [workspace], confirmed: true },
    }).ok, true, "ação tipada é aceita na fronteira");
    assert.equal(validateAutomationRequest({
        operation: "run",
        action: { kind: "shell.run", command: "rm -rf /" },
    }).ok, false, "comando livre é recusado");

    // Um diretório real, mas FORA do grant do dono, é barrado pela política
    // antes de qualquer leitura — não basta o path ser válido no filesystem.
    const traversal = await post("/v1/automation/run", {
        operation: "run",
        action: { kind: "files.inventory", path: fakeHome },
        origin: "manual",
    });
    assert.equal(traversal.status, 422);
    assert.equal((await json(traversal)).errorCode, "permission_denied");

    // Travessia explícita também falha fechada (caminho inexistente/fora de escopo).
    const outside = await post("/v1/automation/run", {
        operation: "run",
        action: { kind: "files.inventory", path: path.join(workspace, "..", "nao-autorizado-c04") },
        origin: "manual",
    });
    assert.equal(outside.status, 422);
    assert.ok(["permission_denied", "unavailable"].includes((await json(outside)).errorCode));
});

test("histórico correlaciona requestId e mantém IDs reais", async () => {
    const items = ((await json(await get("/v1/automation/history?limit=20"))).items) as Array<Record<string, any>>;
    assert.ok(items.length >= 2);
    const correlated = items.find((entry) => entry.correlation?.requestId === "req-c04-1");
    assert.ok(correlated);
    assert.equal(correlated.status, "completed");
    assert.match(correlated.executionId, /^exec_/);
    for (const entry of items) assert.ok(entry.executionId && typeof entry.executionId === "string");
});
