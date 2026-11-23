import { test } from "node:test";
import assert from "node:assert/strict";
import type { NamedShellCommand } from "../automation-policy.ts";
import type { AutomationAction, ShellAction } from "../automation-contracts.ts";
import type { ToolContext } from "../tool-context.ts";
import { setShellCommandResolver, shellTool } from "./shell-tool.ts";

const IS_LINUX = process.platform === "linux";

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
    return {
        deviceId: "test-device",
        signal: new AbortController().signal,
        authorize: () => ({ ok: true as const }),
        ...overrides,
    };
}

function makeAction(commandKey: string, extra: Partial<ShellAction> = {}): AutomationAction {
    return { kind: "shell.run", commandKey, ...extra };
}

function makeCommand(argv: string[], overrides: Partial<NamedShellCommand> = {}): NamedShellCommand {
    return { key: "echo-ok", argv, description: "Descrição do manifesto da política", ...overrides };
}

function useCommands(commands: NamedShellCommand[]): void {
    const byKey = new Map(commands.map((command) => [command.key, command]));
    setShellCommandResolver((key) => byKey.get(key));
}

function clearResolver(): void {
    setShellCommandResolver(() => undefined);
}

function publicCode(error: unknown): string | undefined {
    return (error as { code?: string } | null)?.code;
}

test("shellTool.preview: sem resolver injetado falha com código público permission_denied", async (t) => {
    clearResolver();
    t.after(clearResolver);
    await assert.rejects(
        () => shellTool.preview(makeAction("echo-ok"), makeContext()),
        (error: unknown) => publicCode(error) === "permission_denied",
    );
});

test("shellTool.preview: descreve a chave e usa a descrição da política, sem executar nada", async (t) => {
    useCommands([makeCommand(["/bin/echo", "segredo-do-argv"])]);
    t.after(clearResolver);
    const preview = await shellTool.preview(makeAction("echo-ok"), makeContext());

    assert.equal(preview.checkResource, "echo-ok");
    assert.deepEqual(preview.resources, ["echo-ok"]);
    assert.equal(preview.itemCount, 1);
    assert.deepEqual(preview.effects, ["Executa comando nomeado autorizado."]);
    assert.match(preview.summary, /Descrição do manifesto da política/);
    assert.ok(!preview.summary.includes("segredo-do-argv"), "descrição do SKILL.md/argv nunca entra na prévia");
});

test("shellTool.execute: sucesso com argv nomeado, args literais e exitCode", async (t) => {
    if (!IS_LINUX) { t.skip("requer /bin/echo"); return; }
    useCommands([makeCommand(["/bin/echo", "ok"])]);
    t.after(clearResolver);
    const activities: string[] = [];

    const outcome = await shellTool.execute(
        makeAction("echo-ok", { args: ["argumento"] }),
        makeContext({ onActivity: (message) => activities.push(message) }),
    );

    assert.equal(outcome.ok, true);
    assert.deepEqual(outcome.resources, ["echo-ok"]);
    const result = outcome.result as { stdout: string; stderr: string; exitCode: number };
    assert.equal(result.stdout.trim(), "ok argumento");
    assert.equal(result.exitCode, 0);
    assert.ok(activities.length <= 2, "máximo de 2 frases de atividade");
});

test("shellTool.execute: exitCode diferente de zero é devolvido no result", async (t) => {
    if (!IS_LINUX) { t.skip("requer /bin/false"); return; }
    useCommands([makeCommand(["/bin/false"], { key: "falha" })]);
    t.after(clearResolver);

    const outcome = await shellTool.execute(makeAction("falha"), makeContext());

    assert.equal(outcome.ok, true);
    assert.equal((outcome.result as { exitCode: number }).exitCode, 1);
});

test("shellTool.execute: timeout mata o processo e devolve errorCode timeout", async (t) => {
    if (!IS_LINUX) { t.skip("requer /bin/sleep"); return; }
    useCommands([makeCommand(["/bin/sleep", "5"], { key: "lento" })]);
    t.after(clearResolver);
    const start = Date.now();

    const outcome = await shellTool.execute(makeAction("lento", { timeoutMs: 200 }), makeContext());

    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorCode, "timeout");
    assert.ok(Date.now() - start < 3_000, "não pode esperar os 5s do dorminho");
});

test("shellTool.execute: AbortSignal cancela e devolve errorCode cancelled", async (t) => {
    if (!IS_LINUX) { t.skip("requer /bin/sleep"); return; }
    useCommands([makeCommand(["/bin/sleep", "5"], { key: "lento" })]);
    t.after(clearResolver);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);

    let outcome;
    try {
        outcome = await shellTool.execute(makeAction("lento"), makeContext({ signal: controller.signal }));
    } finally {
        clearTimeout(timer);
    }

    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorCode, "cancelled");
});

test("shellTool.execute: chave não autorizada é recusada com o código da política", async (t) => {
    useCommands([makeCommand(["/bin/echo", "ok"])]);
    t.after(clearResolver);
    let authorized: string | undefined;

    const outcome = await shellTool.execute(makeAction("echo-ok"), makeContext({
        authorize: (resource) => {
            authorized = resource;
            return { ok: false as const, code: "permission_denied", message: "Chave não autorizada nesta máquina." };
        },
    }));

    assert.equal(authorized, "echo-ok");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorCode, "permission_denied");
    assert.deepEqual(outcome.resources, ["echo-ok"]);
});

test("shellTool.execute: argv[0] com metacaracteres de shell é recusado", async (t) => {
    useCommands([makeCommand(["/bin/echo; echo INJECTED"], { key: "perigoso" })]);
    t.after(clearResolver);

    const outcome = await shellTool.execute(makeAction("perigoso"), makeContext());

    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorCode, "permission_denied");
});

test("shellTool.execute: args com caracteres perigosos são recusados", async (t) => {
    useCommands([makeCommand(["/bin/echo", "ok"])]);
    t.after(clearResolver);

    const outcome = await shellTool.execute(
        makeAction("echo-ok", { args: ["$(echo INJECTED)"] }),
        makeContext(),
    );

    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorCode, "permission_denied");
});

test("shellTool.execute: token na saída é redigido antes de voltar ao chamador", async (t) => {
    if (!IS_LINUX) { t.skip("requer /bin/echo"); return; }
    useCommands([makeCommand(["/bin/echo", "Bearer abcdef0123456789abcdef0123456789"])]);
    t.after(clearResolver);

    const outcome = await shellTool.execute(makeAction("echo-ok"), makeContext());

    assert.equal(outcome.ok, true);
    const stdout = (outcome.result as { stdout: string }).stdout;
    assert.ok(!stdout.includes("abcdef0123456789abcdef0123456789"), "token bruto vazou");
    assert.match(stdout, /Bearer <token>/);
});
