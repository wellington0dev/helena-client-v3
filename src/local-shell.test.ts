import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand, runCommandInternal, type StreamChunk } from "./local-shell.ts";

test("runCommand: stdout/código de saída de um comando simples", async () => {
    const result = await runCommand("echo ola-mundo");
    assert.equal(result.stdout.trim(), "ola-mundo");
    assert.equal(result.code, 0);
});

test("runCommand: código de saída não-zero e stderr de um comando que falha", async () => {
    const result = await runCommand("echo deu-erro >&2; exit 3");
    assert.equal(result.code, 3);
    assert.equal(result.stderr.trim(), "deu-erro");
});

test("runCommand: respeita cwd", async () => {
    const result = await runCommand("pwd", "/tmp");
    assert.equal(result.stdout.trim(), "/tmp");
});

test("runCommand: expande '~' pro home do usuário", async () => {
    const result = await runCommand("pwd", "~");
    assert.equal(result.stdout.trim(), os.homedir());
});

test("runCommand: comando não encontrado vira código de saída do shell (127), não trava", async () => {
    const result = await runCommand("um-comando-que-nao-existe-de-verdade-12345");
    assert.equal(result.code, 127);
});

test("runCommand: comando em SEGUNDO PLANO (ex: 'comando &') resolve rápido — bug real corrigido (não trava até o timeout de 30s)", async () => {
    const start = Date.now();
    // O processo em segundo plano herda o MESMO stdout/stderr — antes da
    // correção, isso travava até TIMEOUT_MS porque exec()/execFile()
    // esperavam o pipe fechar de vez, o que só aconteceria quando ESSE
    // processo (que dorme de propósito bem mais que o teste toleraria)
    // terminasse.
    const result = await runCommand("sleep 5 &");
    const elapsedMs = Date.now() - start;

    assert.ok(elapsedMs < 3000, `esperava resolver em bem menos de 3s (comando em segundo plano), levou ${elapsedMs}ms`);
    assert.equal(result.code, 0);
});

test("runCommand: processo em segundo plano que escreve no stdout DEPOIS da resposta não quebra por EPIPE — segundo bug real corrigido (pipe vira EPIPE quando o leitor solta; arquivo não)", async () => {
    const marker = path.join(os.tmpdir(), `helena-shell-test-marker-${Date.now()}`);
    await runCommand(`(sleep 0.3; echo oi-depois-do-retorno; touch ${marker}) &`);

    // Dá tempo do processo em segundo plano terminar de verdade — se ele
    // morresse por EPIPE ao tentar escrever no stdout (bug real: pipe sem
    // leitor gera EPIPE; arquivo não), o `touch` depois do `echo` nunca
    // rodaria e o marcador nunca apareceria.
    await new Promise((resolve) => setTimeout(resolve, 900));

    assert.ok(fs.existsSync(marker), "processo em segundo plano deveria ter completado (escrito no stdout e criado o marcador) sem morrer por EPIPE");
    fs.unlinkSync(marker);
});

test("runCommand: saída MUITO longa é truncada, não devolvida inteira", async () => {
    const result = await runCommand("yes x | head -c 30000");
    assert.ok(result.stdout.length < 25000);
    assert.match(result.stdout, /saída truncada/);
});

test("runCommand: cwd que ainda não existe é criado automaticamente — bug real corrigido (antes virava 'spawn /bin/sh ENOENT', confuso, em vez de rodar)", async () => {
    const dir = path.join(os.tmpdir(), `helena-shell-test-newdir-${Date.now()}`);
    assert.equal(fs.existsSync(dir), false);

    const result = await runCommand("pwd", dir);

    assert.equal(result.stdout.trim(), dir);
    assert.equal(result.code, 0);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("runCommand: cwd impossível de criar devolve erro claro (não 'spawn ENOENT')", async () => {
    // Um arquivo comum no meio do caminho nunca vira diretório — mkdir recursivo falha de verdade.
    const blocker = path.join(os.tmpdir(), `helena-shell-test-blocker-${Date.now()}`);
    fs.writeFileSync(blocker, "");

    const result = await runCommand("pwd", path.join(blocker, "sub"));

    assert.equal(result.code, null);
    assert.match(result.stderr, /não existe e não foi possível criá-lo/);
    fs.unlinkSync(blocker);
});

test("runCommand: timeoutMs customizado é respeitado (mais curto que o default de 30s) — usado pelo modo background com teto próprio", async () => {
    const start = Date.now();
    const result = await runCommand("sleep 5", undefined, 500);
    const elapsedMs = Date.now() - start;

    assert.ok(elapsedMs < 3000, `esperava matar o comando bem antes dos 5s reais, levou ${elapsedMs}ms`);
    assert.match(result.stderr, /excedeu o tempo limite \(0\.5s\)/);
});

test("runCommandInternal: AbortSignal cancela de verdade — processo morre e efeito posterior não acontece", async () => {
    const marker = path.join(os.tmpdir(), `helena-shell-abort-${Date.now()}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120);
    const started = Date.now();
    await assert.rejects(
        runCommandInternal(`sleep 5; touch ${marker}`, undefined, 10_000, undefined, controller.signal),
        /Operação cancelada/,
    );
    clearTimeout(timer);
    assert.ok(Date.now() - started < 3000, "não esperou os 5s do comando");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(fs.existsSync(marker), false, "efeito colateral posterior ao abort não ocorreu");
});

test("runCommandInternal: streaming incremental usa offsets monotônicos e não duplica texto", async () => {
    const chunks: StreamChunk[] = [];
    const result = await runCommandInternal(
        "printf a; sleep 0.15; printf b; sleep 0.15; printf c",
        undefined,
        5000,
        { onStdoutChunk: (chunk) => chunks.push(chunk) },
    );
    assert.equal(result.code, 0);
    assert.ok(chunks.length >= 2, "houve mais de um chunk incremental");
    const text = chunks.map((chunk) => chunk.text).join("");
    assert.equal(text, "abc", "nenhum trecho repetido nem perdido");
    const offsets = chunks.filter((chunk) => chunk.text.length > 0).map((chunk) => chunk.offset);
    assert.deepEqual(offsets, [...offsets].sort((a, b) => a - b), "offsets monotônicos");
    assert.equal(new Set(offsets).size, offsets.length, "offsets únicos");
});

test("runCommandInternal: streaming interrompido por abort mantém offsets coerentes e rejeita", async () => {
    const chunks: StreamChunk[] = [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 250);
    await assert.rejects(
        runCommandInternal(
            "for i in 1 2 3 4 5 6 7 8 9 10; do printf x; sleep 0.2; done",
            undefined,
            5000,
            { onStdoutChunk: (chunk) => chunks.push(chunk) },
            controller.signal,
        ),
        /Operação cancelada/,
    );
    clearTimeout(timer);
    const seen = chunks.map((chunk) => chunk.text).join("");
    assert.ok(seen.length <= 10, "nenhum chunk repetido após a interrupção");
    assert.ok(chunks.every((chunk) => Number.isFinite(chunk.offset) && chunk.offset >= 0));
});

test("runCommandInternal: falha de processo preserva stderr e código de saída", async () => {
    const result = await runCommandInternal("echo deu-erro >&2; exit 7", undefined, 5000, undefined, new AbortController().signal);
    assert.equal(result.code, 7);
    assert.match(result.stderr, /deu-erro/);
});
