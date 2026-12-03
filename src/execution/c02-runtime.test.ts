import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DurableOutbox, minimizeOutboxPayload } from "./execution-outbox.ts";
import { ExecutionRegistry } from "./execution-registry.ts";
import { publicExecutionError, publicErrorMessage, safeExecutionDetail } from "./error-redaction.ts";
import { IncrementalTextReader } from "./incremental-reader.ts";
import { ProgressDelivery } from "./progress-delivery.ts";
import { isWsTicket } from "../ws-ticket.ts";
import { AesGcmOutboxProtector } from "./outbox-protection.ts";

function tempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), "helena-c02-"));
}

const testProtector = new AesGcmOutboxProtector(() => Buffer.alloc(32, 7));

test("registry: cancel chama o abort real e publica transição terminal", () => {
    const events: string[] = [];
    const registry = new ExecutionRegistry((t) => events.push(`${t.correlationId}:${t.status}`));
    let aborted = 0;
    registry.start({ requestId: "req-1", kind: "foreground", activityId: "act-1", abort: () => { aborted++; } });
    assert.equal(registry.size, 1);
    assert.equal(registry.cancel("req-1"), true);
    assert.equal(aborted, 1, "cancelamento real, não apenas troca de estado");
    assert.equal(registry.size, 0);
    assert.deepEqual(events, ["req-1:running", "req-1:cancelled"]);
    assert.equal(registry.cancel("req-1"), false, "idempotente");
});

test("registry: concorrência — IDs distintos coexistem e finish não afeta os outros", () => {
    const registry = new ExecutionRegistry();
    registry.start({ requestId: "r1", kind: "foreground", activityId: "a1" });
    registry.start({ jobId: "j1", kind: "background", activityId: "a2" });
    assert.equal(registry.size, 2);
    assert.equal(registry.finish("r1", "completed"), true);
    assert.equal(registry.has("r1"), false);
    assert.equal(registry.has("j1"), true);
    assert.deepEqual(registry.cancelAll(), ["j1"]);
    assert.equal(registry.size, 0);
});

test("registry: redelivery do mesmo operationId não aborta nem substitui operação em voo", () => {
    const registry = new ExecutionRegistry();
    let aborted = 0;
    const original = registry.start({ jobId: "operation-1", kind: "background", activityId: "activity-1", abort: () => { aborted++; } });
    const duplicate = registry.start({ jobId: "operation-1", kind: "background", activityId: "activity-1", abort: () => { aborted++; } });

    assert.equal(duplicate, original);
    assert.equal(registry.size, 1);
    assert.equal(aborted, 0);
    assert.equal(registry.finish("operation-1", "completed"), true);
});

test("outbox: ACK remove, replay preserva ordem e dedupe por chave estável", async () => {
    const dir = tempDir();
    const file = path.join(dir, "outbox.json");
    const outbox = new DurableOutbox({ filePath: file, protector: testProtector });
    outbox.enqueue({ type: "exec-result", correlationId: "r1", payload: { requestId: "r1", ok: true } });
    outbox.enqueue({ type: "exec-activity", correlationId: "r1", payload: { requestId: "r1", status: "completed" } });
    outbox.enqueue({ type: "exec-result", correlationId: "r1", payload: { requestId: "r1", ok: true } });
    assert.equal(outbox.size, 2, "reenfileirar o mesmo resultado não duplica");

    const sent: string[] = [];
    const replay = await outbox.replay((msg) => { sent.push(msg.dedupeKey); return true; });
    assert.deepEqual(sent, ["exec-result:r1", "exec-activity:r1:completed"]);
    assert.equal(replay.sent, 2);
    assert.equal(outbox.ack("exec-result:r1"), true);
    assert.equal(outbox.ack("exec-result:r1"), false, "ACK idempotente");
    assert.equal(outbox.size, 1);
});

test("outbox sensível é cifrado antes de persistir e pode ser recuperado após reinício", () => {
    const dir = tempDir();
    const file = path.join(dir, "protected-outbox.json");
    const outbox = new DurableOutbox({ filePath: file, protector: testProtector });
    outbox.enqueue({
        type: "exec-result",
        correlationId: "request-secret",
        payload: { requestId: "request-secret", ok: true, result: { stdout: "sensitive stdout" } },
    });

    const onDisk = fs.readFileSync(file, "utf8");
    assert.equal(onDisk.includes("sensitive stdout"), false);
    assert.deepEqual(new DurableOutbox({ filePath: file, protector: testProtector }).pending()[0]?.payload.result, { stdout: "sensitive stdout" });
});

test("outbox legado v1 é migrado para envelope cifrado ao abrir com credencial do SO", () => {
    const dir = tempDir();
    const file = path.join(dir, "legacy-outbox.json");
    fs.writeFileSync(file, JSON.stringify({
        version: 1,
        seq: 1,
        entries: [{
            type: "exec-result", correlationId: "legacy-1",
            payload: { requestId: "legacy-1", result: { stdout: "legacy output" } },
            dedupeKey: "exec-result:legacy-1", seq: 1, createdAt: new Date().toISOString(), attempts: 0,
        }],
    }));

    const migrated = new DurableOutbox({ filePath: file, protector: testProtector });

    assert.equal(migrated.pending().length, 1);
    assert.equal(fs.readFileSync(file, "utf8").includes("legacy output"), false);
    assert.deepEqual(new DurableOutbox({ filePath: file, protector: testProtector }).pending()[0]?.payload.result, { stdout: "legacy output" });
});

test("outbox não persiste resultados em claro se o armazenamento seguro do SO não estiver disponível", () => {
    const dir = tempDir();
    const file = path.join(dir, "unprotected-outbox.json");
    const outbox = new DurableOutbox({
        filePath: file,
        protector: new AesGcmOutboxProtector(() => undefined),
    });

    outbox.enqueue({
        type: "exec-result",
        correlationId: "request-secret",
        payload: { requestId: "request-secret", ok: true, result: { stdout: "must not hit disk" } },
    });

    assert.equal(fs.existsSync(file), false);
    assert.equal(outbox.pending().length, 1, "continua entregável em memória durante o processo atual");
});

test("outbox limita stdout/stderr retidos sem alterar a mensagem viva", () => {
    const live = { requestId: "r", ok: true, result: { stdout: "x".repeat(9_000), stderr: "", code: 0 } };
    const stored = minimizeOutboxPayload("exec-result", live);
    assert.equal((stored.result as { stdout: string }).stdout.length < 9_000, true);
    assert.match((stored.result as { stdout: string }).stdout, /truncated for offline delivery/);
    assert.equal((live.result.stdout).length, 9_000);
});

test("outbox: sobrevive ao reinício do processo e expira tentativas", async () => {
    const dir = tempDir();
    const file = path.join(dir, "outbox.json");
    const first = new DurableOutbox({ filePath: file, maxAttempts: 2, protector: testProtector });
    first.enqueue({ type: "exec-result", correlationId: "r2", payload: { requestId: "r2", ok: false } });
    const restarted = new DurableOutbox({ filePath: file, maxAttempts: 2, protector: testProtector });
    assert.equal(restarted.size, 1, "estado persistido após reinício");
    let sends = 0;
    await restarted.replay(() => { sends++; return false; });
    await restarted.replay(() => { sends++; return false; });
    assert.equal(sends, 2);
    const third = await restarted.replay(() => { sends++; return false; });
    assert.equal(sends, 2, "após o teto não tenta de novo");
    assert.equal(third.expired, 1, "teto de tentativas evita replay infinito");
    assert.equal(restarted.size, 0);
});

test("outbox: limite de tamanho e limite de retenção", () => {
    const dir = tempDir();
    const outbox = new DurableOutbox({ filePath: path.join(dir, "o.json"), maxMessageBytes: 64, maxEntries: 2, protector: testProtector });
    const tooBig = outbox.enqueue({ type: "exec-result", correlationId: "big", payload: { requestId: "big", result: "x".repeat(500) } });
    assert.equal(tooBig.seq, -1, "payload gigante nunca entra no wire");
    for (const id of ["a", "b", "c"]) {
        outbox.enqueue({ type: "exec-result", correlationId: id, payload: { requestId: id } });
    }
    assert.equal(outbox.size, 2);
    assert.deepEqual(outbox.pending().map((m) => m.correlationId), ["b", "c"], "FIFO limitado, descarta o mais antigo");
});

test("C06 outbox: reenqueue zera tentativas, expirados persistem com fila não vazia e saúde é sanitizada", async () => {
    const dir = tempDir();
    const file = path.join(dir, "o.json");
    let clock = Date.parse("2026-11-22T12:00:00.000Z");
    const now = () => new Date(clock);
    const outbox = new DurableOutbox({ filePath: file, maxAttempts: 2, maxAgeMs: 60_000, now, protector: testProtector });

    outbox.enqueue({ type: "exec-result", correlationId: "a", payload: { ok: true } });
    outbox.enqueue({ type: "exec-result", correlationId: "b", payload: { ok: true } });
    await outbox.replay(() => false);
    await outbox.replay(() => false);
    // Reenfileirar 'a' começa do zero (nova entrega), sem herdar as 2 tentativas falhas.
    outbox.enqueue({ type: "exec-result", correlationId: "a", payload: { ok: true } });
    assert.equal(outbox.pending().find((m) => m.correlationId === "a")!.attempts, 0);

    // 'b' estourou as tentativas; 'a' segue pendente. A remoção de 'b' precisa sobreviver ao restart.
    const replay = await outbox.replay(() => false);
    assert.equal(replay.expired, 1);
    const restarted = new DurableOutbox({ filePath: file, maxAttempts: 2, maxAgeMs: 60_000, now, protector: testProtector });
    assert.deepEqual(restarted.pending().map((m) => m.correlationId), ["a"], "expirado não volta após restart com fila não vazia");

    // TTL: após 60 s o pendente restante também expira.
    clock += 60_001;
    assert.equal(restarted.health().size, 0);
    assert.equal(restarted.health().expired >= 1, true);

    // Payload gigante é contabilizado em saúde, nunca silenciado.
    const big = restarted.enqueue({ type: "exec-result", correlationId: "big", payload: { x: "y".repeat(100) } });
    // maxMessageBytes default é 64 KiB; força queda com teto explícito em outro outbox.
    assert.equal(big.seq > 0, true);
    const capped = new DurableOutbox({ filePath: path.join(dir, "capped.json"), maxMessageBytes: 16, protector: testProtector });
    const dropped = capped.enqueue({ type: "exec-result", correlationId: "big", payload: { x: "y".repeat(100) } });
    assert.equal(dropped.seq, -1);
    assert.equal(capped.health().dropped, 1);
    const health = capped.health();
    assert.equal(health.size, 0);
    assert.equal(health.bytes, 0);
    assert.equal(JSON.stringify(health).includes("big"), false, "saúde não expõe correlationId/payload");
});

test("C06 outbox: teto agregado de bytes preserva as mensagens mais recentes", () => {
    const dir = tempDir();
    const outbox = new DurableOutbox({
        filePath: path.join(dir, "o.json"),
        maxEntries: 100,
        maxMessageBytes: 512,
        maxAggregateBytes: 100,
        protector: testProtector,
        maxAgeMs: 0,
    });
    for (let i = 0; i < 5; i++) {
        outbox.enqueue({ type: "exec-result", correlationId: `m${i}`, payload: { requestId: `m${i}`, pad: "x".repeat(40) } });
    }
    const ids = outbox.pending().map((m) => m.correlationId);
    assert.equal(ids.length < 5, true);
    assert.equal(ids.at(-1), "m4", "mais recente sempre preservada");
    assert.equal(outbox.health().bytes <= 100, true, "teto agregado respeitado");
});

test("incremental reader: chunks não se repetem; offset é monotônico; rotação reinicia", () => {
    const dir = tempDir();
    const file = path.join(dir, "stream.log");
    fs.writeFileSync(file, "abc");
    const reader = new IncrementalTextReader();
    assert.deepEqual(reader.read(file), { text: "abc", offset: 3 });
    assert.deepEqual(reader.read(file), { text: "", offset: 3 }, "sem append não reemite conteúdo");
    fs.appendFileSync(file, "def");
    assert.deepEqual(reader.read(file), { text: "def", offset: 6 });
    fs.writeFileSync(file, "novo");
    assert.deepEqual(reader.read(file), { text: "novo", offset: 4 }, "arquivo menor = rotação, não repetição");
});

test("incremental reader: UTF-8 multibyte dividido entre leituras é reconstruído", () => {
    const dir = tempDir();
    const file = path.join(dir, "utf8.log");
    fs.writeFileSync(file, Buffer.from([0xF0, 0x9F, 0x98, 0x80])); // 😀
    const reader = new IncrementalTextReader(1);
    const parts: string[] = [];
    for (let i = 0; i < 4; i++) {
        const { text } = reader.read(file);
        // O leitor lê até 1 byte por vez a partir do offset atual.
        if (text) parts.push(text);
    }
    assert.equal(parts.join(""), "😀");
});

test("progress delivery: backpressure consolida chunks preservando ordem/offset/final", () => {
    const sent: string[] = [];
    const socket = {
        readyState: 1,
        OPEN: 1,
        bufferedAmount: 0,
        send: (data: string) => sent.push(data),
    };
    const delivery = new ProgressDelivery(socket as never, 1024, 3);
    delivery.enqueue({ requestId: "r", stream: "stdout", offset: 1, stdoutChunk: "a" });
    delivery.enqueue({ requestId: "r", stream: "stdout", offset: 2, stdoutChunk: "b" });
    delivery.enqueue({ requestId: "r", stream: "stderr", offset: 1, stderrChunk: "e" });
    delivery.enqueue({ requestId: "r", stream: "stdout", offset: 3, stdoutChunk: "c" });
    assert.equal(delivery.pending, 3, "fila limitada a 3 — chunks intermediários consolidados");
    assert.equal(delivery.flush(), 3);
    const frames = sent.map((raw) => JSON.parse(raw));
    assert.deepEqual(frames.map((f) => [f.stream, f.offset]), [["stdout", 2], ["stderr", 1], ["stdout", 3]], "ordem original preservada");
    assert.ok(frames.some((f) => f.coalescedCount >= 1), "consolidação declarada ao cliente");

    delivery.enqueue({ requestId: "r", stream: "stdout", offset: 0, stdoutChunk: "", final: true });
    assert.equal(delivery.flush(), 1);
    assert.equal(JSON.parse(sent.at(-1)!).final, true);
});

test("erro público: código/mensagem estáveis e detalhe local redigido", () => {
    const secret = "Bearer abcdef1234567890";
    const err = new Error(`spawn ENOENT /home/weber/.config/helena/${secret}`);
    (err as NodeJS.ErrnoException).code = "ENOENT";
    const pub = publicExecutionError(err);
    assert.equal(pub.code, "SPAWN_FAILED");
    assert.equal(publicErrorMessage(err), "Não foi possível iniciar o processo solicitado.");
    assert.ok(!JSON.stringify(pub).includes("/home/weber"));
    assert.ok(!JSON.stringify(pub).includes(secret));
    const detail = safeExecutionDetail(err);
    assert.ok(detail.includes("ENOENT"));
    assert.ok(!detail.includes("Bearer abcdef1234567890"), "token nunca aparece nem no detalhe local");
});

test("erro público: timeout e cancelamento viram códigos distintos", () => {
    const timeout = new Error("comando excedeu o tempo limite (30s)");
    assert.equal(publicExecutionError(timeout).code, "TIMEOUT");
    const abort = new Error("Operação cancelada.");
    abort.name = "AbortError";
    assert.equal(publicExecutionError(abort).code, "CANCELLED");
});

test("ws-ticket: session JWT nunca entra na querystring (helper único do Cliente)", () => {
    const payload = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
    assert.equal(isWsTicket(payload({ sub: "u1", purpose: "ws", exp: 1 })), true);
    assert.equal(isWsTicket(payload({ sub: "u1", exp: 9999999999 })), false, "JWT de sessão rejeitado");
    assert.equal(isWsTicket("dev-token"), false);
    assert.equal(isWsTicket("h.%%%.s"), false);
});
