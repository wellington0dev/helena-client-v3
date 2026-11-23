import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NamedDesktopApp } from "../automation-policy.ts";
import type { ToolContext } from "../tool-context.ts";
import { resolveGuardedPath } from "../../local-files.ts";
import { desktopPlatformInfo, desktopTool, setDesktopAppResolver } from "./desktop-tool.ts";

const IS_LINUX = process.platform === "linux";

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
    return {
        deviceId: "test-device",
        signal: new AbortController().signal,
        authorize: () => ({ ok: true as const }),
        ...overrides,
    };
}

function clearResolver(): void {
    setDesktopAppResolver(() => undefined);
}

test("desktopPlatformInfo: formato, capacidades e notas por plataforma", () => {
    const info = desktopPlatformInfo();

    assert.equal(info.platform, process.platform);
    assert.equal(typeof info.session, "string");
    assert.equal(typeof info.wayland, "boolean");
    assert.equal(typeof info.x11, "boolean");
    assert.deepEqual(Object.keys(info.capabilities).sort(), [
        "desktop.apps", "desktop.open_app", "desktop.open_file", "desktop.processes", "desktop.windows",
    ]);
    assert.ok(Object.values(info.capabilities).every((value) => typeof value === "boolean"));
    assert.ok(info.notes.every((note) => typeof note === "string"));
    if (!IS_LINUX) {
        assert.ok(Object.values(info.capabilities).every((value) => value === false));
    }
});

test("desktop.processes: em Linux devolve só {pid,name}, sem cmdline", async (t) => {
    if (!IS_LINUX) { t.skip("requer /proc"); return; }

    const outcome = await desktopTool.execute({ kind: "desktop.processes" }, makeContext());

    assert.equal(outcome.ok, true);
    const result = outcome.result as { available: boolean; processes: Array<{ pid: number; name: string }> };
    assert.equal(result.available, true);
    assert.ok(result.processes.some((entry) => entry.pid === process.pid), "o próprio processo deve aparecer");
    for (const entry of result.processes) {
        assert.deepEqual(Object.keys(entry).sort(), ["name", "pid"]);
    }
    assert.ok(!JSON.stringify(result).includes("/proc/"), "nenhum caminho/cmdline vaza");
    assert.ok(!JSON.stringify(result).includes("cmdline"));
});

test("desktop.apps: query inválida é recusada antes de qualquer spawn", async (t) => {
    if (!IS_LINUX) { t.skip("consulta de apps homologada apenas em Linux"); return; }

    const outcome = await desktopTool.execute({ kind: "desktop.apps", query: "echo; echo INJECTED" }, makeContext());

    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorCode, "invalid_action");
});

test("desktop.apps: comando nomeado 'which' é resolvido via argv fixo", async (t) => {
    if (!IS_LINUX) { t.skip("consulta de apps homologada apenas em Linux"); return; }

    const outcome = await desktopTool.execute({ kind: "desktop.apps", query: "echo" }, makeContext());

    assert.equal(outcome.ok, true);
    const result = outcome.result as { available: boolean; method: string; apps: Array<{ name: string; path: string }> };
    assert.equal(result.available, true);
    assert.ok(["which", "command -v"].includes(result.method));
    assert.equal(result.apps[0]?.name, "echo");
});

test("desktop.windows: preview é descritiva e sem efeito colateral", async () => {
    const preview = await desktopTool.preview({ kind: "desktop.windows" }, makeContext());

    assert.equal(preview.checkResource, "desktop:windows");
    assert.deepEqual(preview.resources, ["desktop:windows"]);
    assert.equal(preview.itemCount, 1);
    assert.deepEqual(preview.effects, ["Consulta informação do desktop; nenhuma ação é disparada."]);
});

test("desktop.open_app: appKey não autorizado é recusado (nenhum aplicativo é aberto)", async (t) => {
    const app: NamedDesktopApp = { key: "test-app", executable: "/bin/true", description: "App inofensivo de teste" };
    setDesktopAppResolver((key) => (key === app.key ? app : undefined));
    t.after(clearResolver);
    let authorized: string | undefined;

    const outcome = await desktopTool.execute({ kind: "desktop.open_app", appKey: app.key }, makeContext({
        authorize: (resource) => {
            authorized = resource;
            return { ok: false as const, code: "permission_denied", message: "appKey não autorizado" };
        },
    }));

    assert.equal(authorized, app.key);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorCode, "permission_denied");
    assert.deepEqual(outcome.resources, [app.key]);
});

test("desktop.open_app: preview usa a descrição do manifesto da política", async (t) => {
    const app: NamedDesktopApp = { key: "test-app", executable: "/bin/true", description: "Descrição da política local" };
    setDesktopAppResolver((key) => (key === app.key ? app : undefined));
    t.after(clearResolver);

    const preview = await desktopTool.preview({ kind: "desktop.open_app", appKey: app.key }, makeContext());

    assert.equal(preview.checkResource, app.key);
    assert.deepEqual(preview.resources, [app.key]);
    assert.match(preview.summary, /Descrição da política local/);
});

test("desktop.open_file: arquivo fora do escopo (authorize negando) não é aberto", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "helena-desktop-test-"));
    const filePath = path.join(directory, "documento.txt");
    fs.writeFileSync(filePath, "conteudo de teste");
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const guarded = resolveGuardedPath(filePath, undefined, "file");
    assert.equal(guarded.ok, true);
    const canonical = guarded.ok ? guarded.path : filePath;
    let authorized: string | undefined;

    const outcome = await desktopTool.execute({ kind: "desktop.open_file", path: filePath }, makeContext({
        authorize: (resource) => {
            authorized = resource;
            return { ok: false as const, code: "permission_denied", message: "fora do escopo" };
        },
    }));

    assert.equal(authorized, canonical, "autorização deve usar o caminho canônico");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.errorCode, "permission_denied");
    assert.deepEqual(outcome.resources, [canonical]);

    const preview = await desktopTool.preview({ kind: "desktop.open_file", path: filePath }, makeContext());
    assert.equal(preview.checkResource, canonical);
});
