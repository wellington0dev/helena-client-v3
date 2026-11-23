import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AutomationAction } from "../automation-contracts.ts";
import type { ToolContext } from "../tool-context.ts";
import { filesTool } from "./files-tool.ts";

/**
 * Todos os arquivos são criados numa pasta temporária descartável — nunca
 * arquivos pessoais do usuário. `resolveGuardedPath` usa a política local do
 * dono; o diretório temporário fica dentro da área permitida por padrão.
 */
const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "helena-c04-files-"));
after(() => {
    fs.rmSync(raiz, { recursive: true, force: true });
});

let sequencia = 0;
function area(nome: string): string {
    sequencia += 1;
    const dir = path.join(raiz, `${nome}-${sequencia}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

const permitir = (): { ok: true } => ({ ok: true });
const negar = (): { ok: false; code: string; message: string } => ({ ok: false, code: "permission_denied", message: "negado" });

function contexto(overrides: Partial<ToolContext> = {}): ToolContext {
    return {
        signal: new AbortController().signal,
        authorize: permitir,
        deviceId: "test-device",
        ...overrides,
    };
}

function contadores(outcome: { result?: unknown }): Record<string, number> {
    return outcome.result as Record<string, number>;
}

function texto(outcome: { summary: string }): string {
    return outcome.summary;
}

test("files.list, files.search e files.inventory: prévia e execução sem mutação", async () => {
    const dir = area("leitura");
    fs.writeFileSync(path.join(dir, "a.txt"), "aaa");
    fs.writeFileSync(path.join(dir, "b.txt"), "bbb");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "c.md"), "ccc");

    const acoes: AutomationAction[] = [
        { kind: "files.list", path: dir },
        { kind: "files.search", path: dir, pattern: "^a\\.txt$" },
        { kind: "files.inventory", path: dir },
    ];
    const esperados = [3, 1, 3]; // listagem inclui a pasta "sub"; inventário é recursivo

    for (let i = 0; i < acoes.length; i += 1) {
        const acao = acoes[i];
        const previa = await filesTool.preview(acao, contexto());
        assert.equal(previa.checkResource, fs.realpathSync(dir));
        assert.equal(previa.itemCount, esperados[i]);
        assert.equal(previa.resources.length, esperados[i]);
        assert.match(previa.summary, /item\(ns\)|Inventário|Busca|Listagem/);
        assert.ok(previa.effects.length > 0);

        const resultado = await filesTool.execute(acao, contexto());
        assert.equal(resultado.ok, true, texto(resultado));
        assert.equal(resultado.errorCode, undefined);
        assert.equal(contadores(resultado).itens, esperados[i]);
        assert.equal(resultado.resources.length, esperados[i]);
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), ["a.txt", "b.txt", "sub"]);
});

test("files.duplicates agrupa por SHA-256 e nunca exclui automaticamente", async () => {
    const dir = area("duplicatas");
    const iguais = [path.join(dir, "um.txt"), path.join(dir, "dois.txt")];
    fs.writeFileSync(iguais[0], "conteúdo repetido");
    fs.writeFileSync(iguais[1], "conteúdo repetido");
    const diferente = path.join(dir, "diferente.txt");
    fs.writeFileSync(diferente, "outro conteúdo");

    const acao: AutomationAction = { kind: "files.duplicates", path: dir };
    const previa = await filesTool.preview(acao, contexto());
    assert.equal(previa.itemCount, 1);
    assert.equal(previa.resources.length, 2);
    assert.match(previa.summary, /duplicatas/i);
    assert.match(previa.effects.join(" "), /nenhuma exclusão automática/i);

    const resultado = await filesTool.execute(acao, contexto());
    assert.equal(resultado.ok, true, texto(resultado));
    assert.deepEqual(contadores(resultado), {
        grupos: 1,
        arquivosDuplicados: 2,
        arquivosExaminados: 3,
    });
    for (const arquivo of [...iguais, diferente]) {
        assert.equal(fs.existsSync(arquivo), true, "duplicatas não podem ser excluídas");
    }
});

test("files.mkdir + files.copy + files.rename + files.move", async () => {
    const dir = area("transferencias");
    const base = path.join(dir, "base");
    fs.mkdirSync(base);
    const origem = path.join(base, "origem.txt");
    fs.writeFileSync(origem, "conteúdo original");

    const novaPasta = path.join(base, "saida");
    const acaoMkdir: AutomationAction = { kind: "files.mkdir", path: novaPasta };
    const previaMkdir = await filesTool.preview(acaoMkdir, contexto());
    assert.equal(fs.existsSync(novaPasta), false, "preview não pode criar pastas");
    assert.equal(previaMkdir.itemCount, 1);
    const mkdir = await filesTool.execute(acaoMkdir, contexto());
    assert.equal(mkdir.ok, true, texto(mkdir));
    assert.equal(contadores(mkdir).criados, 1);
    assert.equal(fs.statSync(novaPasta).isDirectory(), true);

    const copia = path.join(novaPasta, "copia.txt");
    const copiar: AutomationAction = { kind: "files.copy", source: origem, target: copia };
    const copiado = await filesTool.execute(copiar, contexto());
    assert.equal(copiado.ok, true, texto(copiado));
    assert.equal(contadores(copiado).copiados, 1);
    assert.equal(fs.readFileSync(copia, "utf8"), "conteúdo original");
    assert.equal(fs.readFileSync(origem, "utf8"), "conteúdo original");

    const renomeado = path.join(novaPasta, "renomeado.txt");
    const renomear: AutomationAction = { kind: "files.rename", source: copia, target: renomeado };
    const renomeadoResult = await filesTool.execute(renomear, contexto());
    assert.equal(renomeadoResult.ok, true, texto(renomeadoResult));
    assert.equal(contadores(renomeadoResult).movidos, 1);
    assert.equal(fs.existsSync(copia), false);
    assert.equal(fs.existsSync(renomeado), true);

    const destino = path.join(base, "saida2");
    fs.mkdirSync(destino);
    const mover: AutomationAction = { kind: "files.move", source: renomeado, target: destino };
    const movido = await filesTool.execute(mover, contexto());
    assert.equal(movido.ok, true, texto(movido));
    assert.equal(contadores(movido).movidos, 1);
    assert.equal(fs.existsSync(path.join(destino, "renomeado.txt")), true);
    assert.equal(fs.existsSync(renomeado), false);
});

test("files.organize cria subpastas por extensão", async () => {
    const dir = area("organizar");
    const entrada = path.join(dir, "entrada");
    const destino = path.join(dir, "organizado");
    fs.mkdirSync(entrada);
    fs.mkdirSync(destino);
    fs.writeFileSync(path.join(entrada, "a.txt"), "a");
    fs.writeFileSync(path.join(entrada, "b.txt"), "b");
    fs.writeFileSync(path.join(entrada, "c.pdf"), "c");

    const acao: AutomationAction = {
        kind: "files.organize",
        source: entrada,
        target: destino,
        criterion: "extension",
    };
    const previa = await filesTool.preview(acao, contexto());
    assert.equal(previa.checkResource, fs.realpathSync(entrada));
    assert.equal(previa.itemCount, 3);
    assert.equal(fs.readdirSync(destino).length, 0, "preview não pode organizar arquivos");

    const resultado = await filesTool.execute(acao, contexto());
    assert.equal(resultado.ok, true, texto(resultado));
    assert.equal(contadores(resultado).movidos, 3);
    assert.deepEqual(fs.readdirSync(path.join(destino, "txt")).sort(), ["a.txt", "b.txt"]);
    assert.deepEqual(fs.readdirSync(path.join(destino, "pdf")), ["c.pdf"]);
    assert.deepEqual(fs.readdirSync(entrada), []);
});

test("files.delete exige confirmed e exclui somente arquivos", async () => {
    const dir = area("excluir");
    const arquivos = [path.join(dir, "um.txt"), path.join(dir, "dois.txt")];
    for (const arquivo of arquivos) fs.writeFileSync(arquivo, "x");

    const acao: AutomationAction = { kind: "files.delete", paths: arquivos, confirmed: true };
    const previa = await filesTool.preview(acao, contexto());
    assert.equal(previa.itemCount, 2);
    assert.equal(fs.existsSync(arquivos[0]), true, "preview não pode excluir");

    const resultado = await filesTool.execute(acao, contexto());
    assert.equal(resultado.ok, true, texto(resultado));
    assert.equal(contadores(resultado).excluidos, 2);
    for (const arquivo of arquivos) assert.equal(fs.existsSync(arquivo), false);

    const semConfirmacao = { kind: "files.delete", paths: [path.join(dir, "outro.txt")], confirmed: false } as AutomationAction;
    const recusado = await filesTool.execute(semConfirmacao, contexto());
    assert.equal(recusado.ok, false);
    assert.equal(recusado.errorCode, "invalid_action");
});

test("authorize negado: nenhum arquivo é alterado", async () => {
    const dir = area("negado");
    const origem = path.join(dir, "origem.txt");
    const destino = path.join(dir, "destino.txt");
    fs.writeFileSync(origem, "intacto");

    const copiar: AutomationAction = { kind: "files.copy", source: origem, target: destino };
    const copiado = await filesTool.execute(copiar, contexto({ authorize: negar }));
    assert.equal(copiado.ok, false);
    assert.equal(copiado.errorCode, "permission_denied");
    assert.equal(fs.existsSync(destino), false);
    assert.equal(fs.readFileSync(origem, "utf8"), "intacto");

    const novaPasta = path.join(dir, "nao-criada");
    const mkdir = await filesTool.execute({ kind: "files.mkdir", path: novaPasta }, contexto({ authorize: negar }));
    assert.equal(mkdir.errorCode, "permission_denied");
    assert.equal(fs.existsSync(novaPasta), false);
});

test("symlink para fora da área é ignorado e nunca seguido", async () => {
    const dentro = area("symlink-dentro");
    const fora = area("symlink-fora");
    const segredo = path.join(fora, "segredo.txt");
    fs.writeFileSync(segredo, "SEGREDO");
    const link = path.join(dentro, "link.txt");
    fs.symlinkSync(segredo, link);

    const copiar: AutomationAction = { kind: "files.copy", source: link, target: path.join(dentro, "copia.txt") };
    const copiado = await filesTool.execute(copiar, contexto());
    assert.equal(copiado.ok, false);
    assert.equal(copiado.errorCode, "partial_failure");
    assert.equal(fs.existsSync(path.join(dentro, "copia.txt")), false);
    assert.equal(fs.readFileSync(segredo, "utf8"), "SEGREDO");

    const listagem = await filesTool.execute({ kind: "files.list", path: dentro }, contexto());
    assert.equal(listagem.resources.some((recurso) => recurso.includes("segredo.txt")), false);

    const excluir: AutomationAction = { kind: "files.delete", paths: [link], confirmed: true };
    const excluido = await filesTool.execute(excluir, contexto());
    assert.equal(excluido.ok, false);
    assert.equal(excluido.errorCode, "partial_failure");
    assert.equal(fs.existsSync(link), true);
    assert.equal(fs.existsSync(segredo), true);
});

test("path traversal (../) é rejeitado antes de qualquer escrita", async () => {
    const dir = area("traversal");
    const escapou = dir + path.sep + ".." + path.sep + "helena-c04-escapou.txt";
    const alvoReal = path.join(path.dirname(dir), "helena-c04-escapou.txt");

    const criar = await filesTool.execute({ kind: "files.mkdir", path: escapou }, contexto());
    assert.equal(criar.ok, false);
    assert.equal(criar.errorCode, "invalid_action");
    assert.equal(fs.existsSync(alvoReal), false);

    const origem = path.join(dir, "origem.txt");
    fs.writeFileSync(origem, "x");
    const copiar = await filesTool.execute({ kind: "files.copy", source: origem, target: escapou }, contexto());
    assert.equal(copiar.ok, false);
    assert.equal(fs.existsSync(alvoReal), false);
});

test("abort antes da execução devolve cancelled e não cria nada", async () => {
    const dir = area("abort");
    const controlador = new AbortController();
    controlador.abort();
    const destino = path.join(dir, "nao-criada");

    const resultado = await filesTool.execute(
        { kind: "files.mkdir", path: destino },
        contexto({ signal: controlador.signal }),
    );
    assert.equal(resultado.ok, false);
    assert.equal(resultado.errorCode, "cancelled");
    assert.equal(fs.existsSync(destino), false);
});

test("falha parcial: itens seguros continuam e contadores são devolvidos", async () => {
    const dir = area("parcial");
    const fora = area("parcial-fora");
    const segredo = path.join(fora, "alvo.txt");
    fs.writeFileSync(segredo, "fora");
    const link = path.join(dir, "link.txt");
    fs.symlinkSync(segredo, link);
    const seguroUm = path.join(dir, "um.txt");
    const seguroDois = path.join(dir, "dois.txt");
    fs.writeFileSync(seguroUm, "um");
    fs.writeFileSync(seguroDois, "dois");

    const acao: AutomationAction = {
        kind: "files.delete",
        paths: [seguroUm, link, seguroDois],
        confirmed: true,
    };
    const resultado = await filesTool.execute(acao, contexto());
    assert.equal(resultado.ok, true, texto(resultado));
    assert.equal(resultado.partial, true);
    assert.deepEqual(contadores(resultado), {
        criados: 0,
        copiados: 0,
        movidos: 0,
        excluidos: 2,
        ignorados: 0,
        falhas: 1,
    });
    assert.equal(fs.existsSync(seguroUm), false);
    assert.equal(fs.existsSync(seguroDois), false);
    assert.equal(fs.existsSync(link), true);
    assert.equal(fs.existsSync(segredo), true);
});

test("onActivity é curto, factual e limitado a três frases", async () => {
    const dir = area("atividade");
    const mensagens: string[] = [];
    fs.writeFileSync(path.join(dir, "a.txt"), "a");
    fs.writeFileSync(path.join(dir, "b.txt"), "b");
    const destino = path.join(dir, "destino");
    fs.mkdirSync(destino);

    await filesTool.execute(
        { kind: "files.organize", source: dir, target: destino, criterion: "extension" },
        contexto({ onActivity: (mensagem) => mensagens.push(mensagem) }),
    );
    assert.ok(mensagens.length >= 1 && mensagens.length <= 3);
    for (const mensagem of mensagens) {
        assert.ok(!mensagem.includes(dir), "onActivity não pode revelar paths completos");
        assert.ok(mensagem.length <= 80);
    }
});
