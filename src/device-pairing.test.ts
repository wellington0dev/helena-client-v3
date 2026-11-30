import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pairDeviceAfterLogin } from "./device-pairing.ts";
import { loadDeviceIdentity, saveDeviceIdentity } from "./device-identity.ts";

test("visual approval keeps possession proof on Client and activates then returns for WS reconnection", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "helena-pairing-"));
    const previousConfigDir = process.env.HELENA_CONFIG_DIR;
    process.env.HELENA_CONFIG_DIR = directory;
    const calls: Array<{ path: string; init?: RequestInit }> = [];
    let reads = 0;
    const fetcher = (async (pathValue: string, init?: RequestInit) => {
        calls.push({ path: pathValue, init });
        if (pathValue.endsWith("/pairing-status")) {
            reads++;
            if (reads === 1) return new Response("{}", { status: 404 });
            if (reads === 2) return Response.json({ status: "pending" });
            if (reads === 3) return Response.json({ status: "approved" });
            return Response.json({ status: "active" });
        }
        if (pathValue === "/machines/devices/pairing-requests") {
            return Response.json({ possessionSecret: Buffer.alloc(32, 3).toString("base64url") });
        }
        if (pathValue.endsWith("/activate")) return Response.json({ active: true });
        return new Response("not found", { status: 404 });
    }) as typeof fetch;
    try {
        const result = await pairDeviceAfterLogin({
            backendUrl: "https://api.example.test",
            fetch: fetcher,
            wait: async () => undefined,
        });
        const identity = loadDeviceIdentity();
        assert.equal(result, "paired");
        assert.match(identity?.credential ?? "", /^hdev1_[A-Za-z0-9_-]{43}$/);
        assert.equal(identity?.possessionSecret, undefined);
        const activation = calls.find((call) => call.path.endsWith("/activate"));
        const activationBody = JSON.parse(String(activation?.init?.body)) as { credential: string; possessionSecret: string };
        assert.equal(activationBody.credential, identity?.credential);
        assert.match(activationBody.possessionSecret, /^[A-Za-z0-9_-]{43}$/);
    } finally {
        if (previousConfigDir === undefined) delete process.env.HELENA_CONFIG_DIR;
        else process.env.HELENA_CONFIG_DIR = previousConfigDir;
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("identidade de outro servidor é rotacionada e pareia no servidor atual sem vazar a credencial antiga", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "helena-pairing-server-"));
    const previousConfigDir = process.env.HELENA_CONFIG_DIR;
    process.env.HELENA_CONFIG_DIR = directory;
    const oldCredential = `hdev1_${Buffer.alloc(32, 7).toString("base64url")}`;
    const oldDeviceId = "11111111-1111-4111-8111-111111111111";
    saveDeviceIdentity({ deviceId: oldDeviceId, backendUrl: "http://localhost:4510", credential: oldCredential });
    const calls: Array<{ path: string; init?: RequestInit }> = [];
    let reads = 0;
    const fetcher = (async (pathValue: string, init?: RequestInit) => {
        calls.push({ path: pathValue, init });
        if (pathValue.endsWith("/pairing-status")) {
            reads++;
            if (reads === 1) return new Response("{}", { status: 404 });
            if (reads === 2) return Response.json({ status: "approved" });
            return Response.json({ status: "active" });
        }
        if (pathValue === "/machines/devices/pairing-requests") {
            return Response.json({ possessionSecret: Buffer.alloc(32, 9).toString("base64url") });
        }
        if (pathValue.endsWith("/activate")) return Response.json({ active: true });
        return new Response("not found", { status: 404 });
    }) as typeof fetch;
    try {
        const result = await pairDeviceAfterLogin({
            backendUrl: "https://api.example.test",
            fetch: fetcher,
            wait: async () => undefined,
        });
        const identity = loadDeviceIdentity();
        assert.equal(result, "paired");
        assert.equal(identity?.backendUrl, "https://api.example.test");
        assert.notEqual(identity?.deviceId, oldDeviceId);
        // Nem a credencial nem o deviceId do servidor antigo podem ser enviados ao novo.
        assert.equal(calls.some((call) => call.path.includes(oldDeviceId)), false);
        assert.equal(calls.some((call) => JSON.stringify(call.init?.body ?? "").includes(oldCredential)), false);
        assert.ok(calls.some((call) => call.path === "/machines/devices/pairing-requests"));
    } finally {
        if (previousConfigDir === undefined) delete process.env.HELENA_CONFIG_DIR;
        else process.env.HELENA_CONFIG_DIR = previousConfigDir;
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test("solicitação vencida é reaberta com o mesmo deviceId e conclui o pareamento", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "helena-pairing-expired-"));
    const previousConfigDir = process.env.HELENA_CONFIG_DIR;
    process.env.HELENA_CONFIG_DIR = directory;
    const deviceId = "22222222-2222-4222-8222-222222222222";
    const oldSecret = Buffer.alloc(32, 3).toString("base64url");
    const freshSecret = Buffer.alloc(32, 4).toString("base64url");
    saveDeviceIdentity({ deviceId, backendUrl: "https://api.example.test", possessionSecret: oldSecret });
    const calls: Array<{ path: string; init?: RequestInit }> = [];
    let reads = 0;
    const fetcher = (async (pathValue: string, init?: RequestInit) => {
        calls.push({ path: pathValue, init });
        if (pathValue.endsWith("/pairing-status")) {
            reads++;
            // 1ª leitura: pendente e vencida — a aprovação no navegador sempre falharia.
            if (reads === 1) return Response.json({ status: "pending", expiresAt: new Date(Date.now() - 60_000).toISOString() });
            if (reads === 2) return Response.json({ status: "approved" });
            return Response.json({ status: "active" });
        }
        if (pathValue === "/machines/devices/pairing-requests") {
            return Response.json({ possessionSecret: freshSecret });
        }
        if (pathValue.endsWith("/activate")) return Response.json({ active: true });
        return new Response("not found", { status: 404 });
    }) as typeof fetch;
    try {
        const result = await pairDeviceAfterLogin({
            backendUrl: "https://api.example.test",
            fetch: fetcher,
            wait: async () => undefined,
        });
        const identity = loadDeviceIdentity();
        assert.equal(result, "paired");
        assert.equal(identity?.deviceId, deviceId);
        const reopened = calls.find((call) => call.path === "/machines/devices/pairing-requests");
        assert.ok(reopened, "solicitação vencida precisa ser reaberta");
        assert.equal(JSON.parse(String(reopened?.init?.body)).deviceId, deviceId);
        const activated = calls.find((call) => call.path.endsWith("/activate"));
        assert.ok(String(activated?.init?.body).includes(freshSecret));
    } finally {
        if (previousConfigDir === undefined) delete process.env.HELENA_CONFIG_DIR;
        else process.env.HELENA_CONFIG_DIR = previousConfigDir;
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
