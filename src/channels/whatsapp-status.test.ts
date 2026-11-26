import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    loadStatusRecipients,
    publishWhatsappStatus,
    saveStatusRecipient,
    validateWhatsappStatus,
} from "./whatsapp-status.ts";

const contact = "5511999999999@s.whatsapp.net";

test("status recipients persist only phone JIDs with private file permissions", () => {
    const dir = mkdtempSync(join(tmpdir(), "helena-status-"));
    try {
        const recipients = new Set<string>();
        assert.equal(saveStatusRecipient(dir, recipients, contact), true);
        assert.equal(saveStatusRecipient(dir, recipients, "123@lid"), false);
        assert.deepEqual([...loadStatusRecipients(dir)], [contact]);
        assert.equal(statSync(join(dir, "status-recipients.json")).mode & 0o777, 0o600);
        assert.deepEqual(JSON.parse(readFileSync(join(dir, "status-recipients.json"), "utf8")), [contact]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("text, image and MP4 status payloads are validated without touching WhatsApp", async () => {
    const calls: unknown[][] = [];
    const fake = { sendMessage: async (...args: unknown[]) => { calls.push(args); return {} as never; } };
    const image = Buffer.from("imag").toString("base64");
    const video = Buffer.from("vide").toString("base64");
    assert.equal(validateWhatsappStatus({ text: "Olá" }), undefined);
    assert.equal(validateWhatsappStatus({ text: "Veja", media: { kind: "image", mimeType: "image/png", base64: image } }), undefined);
    assert.equal(validateWhatsappStatus({ text: "Veja", media: { kind: "video", mimeType: "video/mp4", base64: video } }), undefined);
    assert.match(validateWhatsappStatus({ text: "Veja", media: { kind: "video", mimeType: "video/webm", base64: video } }) ?? "", /MP4/);

    const result = await publishWhatsappStatus(fake as never, [contact, contact, "bad@lid"], { text: "Olá" });
    assert.deepEqual(result, { published: true, recipientCount: 1 });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.[0], "status@broadcast");
    assert.deepEqual(calls[0]?.[2], { statusJidList: [contact] });

    const mediaResult = await publishWhatsappStatus(fake as never, [contact], {
        text: "Veja",
        media: { kind: "image", mimeType: "image/png", base64: image },
    });
    assert.deepEqual(mediaResult, { published: true, recipientCount: 1 });
    assert.deepEqual(calls[1]?.[1], {
        image: Buffer.from("imag"),
        mimetype: "image/png",
        caption: "Veja",
    });
});

test("status fails closed when there are no known recipients or content is invalid", async () => {
    const fake = { sendMessage: async () => { throw new Error("must not call"); } };
    assert.deepEqual(await publishWhatsappStatus(fake as never, [], { text: "Olá" }), {
        published: false,
        error: "Ainda não há contatos com JID de WhatsApp disponível que já tenham enviado mensagem.",
    });
    assert.equal(validateWhatsappStatus({ text: "  " }), "O texto do Status deve ter entre 1 e 700 caracteres.");
    assert.equal(validateWhatsappStatus({ text: "Oi", media: { kind: "image", mimeType: "image/png", base64: "not base64!" } }), "A mídia do Status está em base64 inválido.");
});
