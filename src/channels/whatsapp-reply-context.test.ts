import { test } from "node:test";
import assert from "node:assert/strict";
import { quotedTextOf } from "./whatsapp-reply-context.ts";

test("quotedTextOf extracts a quoted text message", () => {
    const message = {
        message: {
            extendedTextMessage: {
                text: "e a resposta?",
                contextInfo: { quotedMessage: { conversation: "texto original" } },
            },
        },
    } as never;

    assert.equal(quotedTextOf(message), "texto original");
});

test("quotedTextOf includes caption and media kind without inventing unavailable content", () => {
    const imageReply = {
        message: {
            extendedTextMessage: {
                text: "o que aparece?",
                contextInfo: { quotedMessage: { imageMessage: { caption: "foto da fachada" } } },
            },
        },
    } as never;
    const unsupportedQuote = {
        message: {
            extendedTextMessage: {
                contextInfo: { quotedMessage: { locationMessage: { degreesLatitude: 1, degreesLongitude: 2 } } },
            },
        },
    } as never;

    assert.equal(quotedTextOf(imageReply), "foto da fachada\n[mídia citada: imagem]");
    assert.equal(quotedTextOf(unsupportedQuote), undefined);
});

test("quotedTextOf bounds quoted prompt content and ignores messages without a quote", () => {
    const longQuote = {
        message: {
            extendedTextMessage: {
                contextInfo: { quotedMessage: { conversation: "x".repeat(5_000) } },
            },
        },
    } as never;
    const ordinary = { message: { conversation: "sem resposta" } } as never;

    assert.equal(quotedTextOf(longQuote)?.length, 4_000);
    assert.equal(quotedTextOf(ordinary), undefined);
});

test("quotedTextOf finds a reply inside an ephemeral wrapper", () => {
    const message = {
        message: {
            ephemeralMessage: {
                message: {
                    extendedTextMessage: {
                        contextInfo: { quotedMessage: { conversation: "original temporária" } },
                    },
                },
            },
        },
    } as never;

    assert.equal(quotedTextOf(message), "original temporária");
});
