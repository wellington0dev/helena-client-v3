import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { downloadMediaMessage, isJidGroup, makeWASocket, useMultiFileAuthState, DisconnectReason, normalizeMessageContent } from "baileys";
import type { WAMessage, WASocket } from "baileys";
import pino from "pino";
import QRCode from "qrcode";
import { config } from "../config.ts";
import { getState, updateWhatsapp } from "../local-api/status-bus.ts";
import { sendGroupInboundMessage, sendInboundMessage } from "./backend-client.ts";
import { exceedsMediaLimit, mediaTooLargeMessage } from "./media-limit.ts";
import { toWhatsappText } from "./markdown-format.ts";
import { captureError } from "../telemetry.ts";
import { quotedTextOf } from "./whatsapp-reply-context.ts";
import { loadStatusRecipients, publishWhatsappStatus, saveStatusRecipient, type WhatsappStatusContent } from "./whatsapp-status.ts";
import { channelBridgeConnected, channelBridgeDisconnected, reportChannelEvent } from "./bridge-transport.ts";

const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
const DOCUMENT_MIME_BY_EXTENSION: Record<string, string> = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    txt: "text/plain",
    csv: "text/csv",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function supportedDocumentMime(filename: string, mimeType?: string | null): string | undefined {
    const extension = filename.split(".").pop()?.toLowerCase();
    const expected = extension ? DOCUMENT_MIME_BY_EXTENSION[extension] : undefined;
    if (!expected) return undefined;
    return !mimeType || mimeType === "application/octet-stream" || mimeType === expected ? expected : undefined;
}

/**
 * Ponte de WhatsApp pro backend-v2 (Fase 5 — ver docs/architecture-v2.md
 * §4), agora rodando dentro do client/ (não mais um processo `cli/`
 * separado) — o QR vai pro painel local (`status-bus.ts`) em vez de só
 * terminal, e a falta de config vira um status "disconnected" reportado no
 * painel em vez de `process.exit` (este processo também sobe o painel e,
 * possivelmente, o Telegram — encerrar o processo inteiro por falta de UM
 * canal configurado derrubaria os outros).
 *
 * Mesma simplificação da leva anterior no cli/, deliberada: mensagem 1:1
 * vira contato EXTERNO pro backend-v2 (sempre restrictedChatAgent) — a
 * conversa do próprio tenant com a Helena é só pelo painel web (JWT).
 * Mensagem de GRUPO (seção de Grupos do doc de arquitetura) tem seu
 * próprio fluxo — detecção de menção/reply mora AQUI (só o client/ tem
 * acesso a `contextInfo.mentionedJid`/`contextInfo.participant` do
 * Baileys), o backend-v2 só recebe `mentioned: boolean` já resolvido.
 */

const RECONNECT_DELAY_MS = 3000;
const logger = pino({ level: "silent" });

/** Instância ativa, pro outbound-poller conseguir mandar mensagem por iniciativa do backend (lembrete de calendário, aviso de pagamento — ver outbound-poller.ts). `undefined` enquanto não conectado. */
let currentSock: WASocket | undefined;
/** Socket em andamento (inclusive antes do `open`, ex.: aguardando o QR) — `currentSock` só existe depois de conectado, então parar/desvincular durante o QR precisa desta. */
let activeSock: WASocket | undefined;

/**
 * `true` só durante um `stopWhatsapp()` em andamento — evita que o handler
 * de `connection === "close"` (disparado pelo PRÓPRIO `sock.end()` do
 * shutdown) agende uma reconexão brigando com o processo saindo.
 */
let shuttingDown = false;

/**
 * Última gravação de credenciais em andamento (`useMultiFileAuthState`
 * escreve com `fs/promises.writeFile` puro, sem escrita atômica — confirmado
 * lendo o próprio código-fonte do Baileys) — bug real reportado: toda vez
 * que `update.sh` reinicia o serviço (`systemctl restart`, manda SIGTERM),
 * se o processo morrer no MEIO dessa escrita, o arquivo de credencial fica
 * truncado/corrompido, e a sessão aparece desvinculada (exige QR novo) na
 * próxima subida — não é "às vezes trava", é uma corrida de verdade contra
 * qualquer `creds.update` (que dispara a cada rotação de chave, com
 * frequência). `stopWhatsapp()` espera essa promise antes de deixar o
 * processo sair, pra nunca interromper uma escrita no meio.
 */
let pendingCredsSave: Promise<void> = Promise.resolve();

/**
 * WhatsApp vem migrando conversa 1:1 pro formato "@lid" (identificador
 * interno, opaco — NÃO é o número de telefone) em vez do clássico
 * "<número>@s.whatsapp.net" — bug real reportado: o dono cadastrou o
 * próprio número (`PATCH /auth/me/owner-identity`), mas a mensagem chegava
 * com `remoteJid` tipo "23115665015007@lid", que nunca bate com nenhum
 * número — a Helena tratava o próprio dono como contato externo.
 *
 * Tentativa anterior (removida): escutar `contacts.upsert`/`contacts.update`
 * pra aprender o par lid↔telefone. Não funcionou ao vivo pra este caso real
 * — investigando o código do backend single-owner de antes desta migração
 * (`identity.ts`, removido do monorepo legado em 7630e6f9 mas recuperável
 * via git), o mecanismo que REALMENTE funcionava era outro: Baileys anexa
 * o telefone de verdade em `msg.key.senderPn` (não é evento de sync de
 * contato — é um campo que o SERVIDOR do WhatsApp decide incluir ou não em
 * CADA mensagem individual; confirmado no próprio código-fonte do Baileys,
 * `WAMessageKey.senderPn`). A ausência de `senderPn` numa mensagem não
 * significa "só na primeira" — pra alguns contatos ele nunca aparece (ver
 * WhiskeySockets/Baileys#1718, #1768) — por isso pina o mapeamento em disco
 * assim que aparecer uma vez, e reusa o pin quando faltar depois (mesma
 * estratégia do código antigo, adaptada: aqui não decide dono/convidado,
 * só resolve o `contactId` que vai pro backend-v2, que decide dono via
 * `whatsappOwnerNumber`). Isso NUNCA afeta pra onde a resposta é enviada de
 * volta (`sendWhatsappMessage` continua usando o `remoteJid` cru — é o
 * único endereço que o Baileys aceita pra rotear de volta, LID ou não).
 */
function isLidJid(jid: string): boolean {
    return jid.endsWith("@lid");
}

function loadLidPins(): Record<string, string> {
    try {
        return JSON.parse(readFileSync(config.whatsappLidPinsFile, "utf8")) as Record<string, string>;
    } catch {
        return {};
    }
}

let lidPins: Record<string, string> = loadLidPins();
let statusRecipients = loadStatusRecipients(config.whatsappAuthDir);

/**
 * Decide o `contactId` a partir do `remoteJid`/`senderPn` e do que já se
 * sabe em `pins` — pura (sem I/O, sem mutar nada), pra testar sem depender
 * de arquivo real. `senderPn` presente sempre vence (é o dado mais fresco);
 * sem ele, cai pro pin conhecido; sem pin nenhum, devolve o próprio `@lid`
 * de entrada — nunca inventa número.
 */
export function resolveContactIdPure(remoteJid: string, senderPn: string | undefined, pins: Readonly<Record<string, string>>): string {
    if (!isLidJid(remoteJid)) return remoteJid;
    if (senderPn) return senderPn;
    return pins[remoteJid] ?? remoteJid;
}

/** Efeito colateral de resolveContactIdPure: aprende e persiste o pin em disco quando `senderPn` traz informação nova. Nunca lança — falha de disco não pode derrubar o processamento da mensagem. */
function resolvePhoneContactId(remoteJid: string, senderPn: string | undefined): string {
    const resolved = resolveContactIdPure(remoteJid, senderPn, lidPins);

    if (senderPn && isLidJid(remoteJid) && lidPins[remoteJid] !== senderPn) {
        lidPins = { ...lidPins, [remoteJid]: senderPn };
        try {
            writeFileSync(config.whatsappLidPinsFile, JSON.stringify(lidPins, null, 2), "utf8");
        } catch (error) {
            captureError("whatsapp", "falha ao gravar pin de lid→telefone", error, "warn");
        }
    }

    return resolved;
}

export async function sendWhatsappMessage(jid: string, text: string): Promise<void> {
    if (!currentSock) throw new Error("WhatsApp não está conectado.");
    for (const chunk of toWhatsappText(text).split("\n\n")) {
        await currentSock.sendMessage(jid, { text: chunk });
    }
}

export async function sendWhatsappFile(jid: string, file: { filename: string; mimeType: string; base64: string }): Promise<void> {
    if (!currentSock) throw new Error("WhatsApp não está conectado.");
    await currentSock.sendMessage(jid, {
        document: Buffer.from(file.base64, "base64"),
        mimetype: file.mimeType,
        fileName: file.filename,
    });
}

export async function sendWhatsappImage(jid: string, image: { filename: string; mimeType: string; base64: string }, caption?: string): Promise<void> {
    if (!currentSock) throw new Error("WhatsApp não está conectado.");
    const payload = Buffer.from(image.base64, "base64");
    await currentSock.sendMessage(jid, { image: payload, mimetype: image.mimeType, ...(caption && caption.length <= 1024 ? { caption } : {}), fileName: image.filename });
    if (caption && caption.length > 1024) await sendWhatsappMessage(jid, caption);
}

/**
 * Valida se um número existe no WhatsApp (`onWhatsApp`, mesmo mecanismo que
 * o dono usa pra checar antes de salvar um contato novo). Chamado pela
 * capability `whatsapp_check_number` do machine-agent (backend-v2
 * ContactMessagingService#checkWhatsappNumber) — devolve `{exists:false}`
 * quando o próprio WhatsApp responde que o número não está lá, e LANÇA
 * quando o socket não está conectado (o backend traduz isso em
 * "unavailable" e REJEITA criar o contato: sem validação, não se cria um
 * contato "no escuro"). `jid` só vem quando existe.
 */
export async function checkWhatsappNumber(number: string): Promise<{ exists: boolean; jid?: string }> {
    if (!currentSock) throw new Error("WhatsApp não está conectado.");
    const results = await currentSock.onWhatsApp(number);
    const match = results?.[0];
    return match?.exists ? { exists: true, jid: match.jid } : { exists: false };
}

/** Mesmo formato aceito no reply de um turno normal (ver handleMessage) — usado tanto ali quanto pelo outbound-poller (message_contact com stickerId). */
export async function sendWhatsappSticker(jid: string, base64: string): Promise<void> {
    if (!currentSock) throw new Error("WhatsApp não está conectado.");
    await currentSock.sendMessage(jid, { sticker: Buffer.from(base64, "base64") });
}

/** Publica somente para contatos diretos que já iniciaram uma conversa com esta conta. */
export async function sendWhatsappStatus(content: WhatsappStatusContent): Promise<{ published: true; recipientCount: number } | { published: false; error: string }> {
    if (!currentSock) return { published: false, error: "WhatsApp não está conectado." };
    return publishWhatsappStatus(currentSock, [...statusRecipients], content);
}

const IGNORED_MESSAGE_TYPES = new Set([
    "messageContextInfo",
    "protocolMessage",
    "reactionMessage",
    "senderKeyDistributionMessage",
    "pollUpdateMessage",
]);

/** Baileys may wrap real user content in ephemeral/view-once/document-caption envelopes. Normalize before examining it. */
export function normalizedInboundContent(msg: WAMessage): NonNullable<WAMessage["message"]> | undefined {
    return normalizeMessageContent(msg.message) ?? undefined;
}

export function textOf(msg: WAMessage): string | undefined {
    const content = normalizedInboundContent(msg);
    const nativeResponse = content?.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;
    let nativeResponseText: string | undefined;
    if (nativeResponse) {
        try {
            const parsed = JSON.parse(nativeResponse) as Record<string, unknown>;
            const value = parsed.title ?? parsed.label ?? parsed.text ?? parsed.id;
            if (typeof value === "string") nativeResponseText = value;
        } catch {
            // Invalid interactive payload is not useful as prompt text.
        }
    }
    return content?.conversation
        ?? content?.extendedTextMessage?.text
        ?? content?.imageMessage?.caption
        ?? content?.videoMessage?.caption
        ?? content?.documentMessage?.caption
        ?? content?.buttonsResponseMessage?.selectedDisplayText
        ?? content?.listResponseMessage?.singleSelectReply?.selectedRowId
        ?? content?.templateButtonReplyMessage?.selectedDisplayText
        ?? nativeResponseText;
}

/** fileLength do Baileys pode vir como number ou Long — normaliza pra number puro (mesmo helper do backend single-owner). */
function toNumber(value: number | { toString(): string } | null | undefined): number | undefined {
    if (value === null || value === undefined) return undefined;
    return typeof value === "number" ? value : Number(value.toString());
}

/** Genérico o bastante pra imagem E figurinha — downloadMediaMessage do Baileys não distingue tipo de mídia. */
async function downloadMedia(msg: WAMessage, sock: WASocket): Promise<Buffer> {
    return downloadMediaMessage(msg, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage });
}

async function downloadQuotedMedia(msg: WAMessage, sock: WASocket): Promise<
    | { kind: "image" | "audio"; mimeType: string; base64: string }
    | { kind: "document"; mimeType: string; filename: string; base64: string }
    | undefined
> {
    const content = normalizedInboundContent(msg);
    const contextInfo = content?.extendedTextMessage?.contextInfo
        ?? content?.imageMessage?.contextInfo
        ?? content?.videoMessage?.contextInfo
        ?? content?.documentMessage?.contextInfo
        ?? content?.audioMessage?.contextInfo
        ?? content?.stickerMessage?.contextInfo;
    const quoted = normalizeMessageContent(contextInfo?.quotedMessage) ?? contextInfo?.quotedMessage;
    const stanzaId = contextInfo?.stanzaId;
    if (!quoted || !stanzaId || !msg.key.remoteJid) return undefined;

    const image = quoted.imageMessage ?? quoted.stickerMessage;
    const audio = quoted.audioMessage;
    const document = quoted.documentMessage;
    if (document && !supportedDocumentMime(document.fileName ?? "", document.mimetype)) return undefined;
    const fileLength = toNumber(image?.fileLength ?? audio?.fileLength ?? document?.fileLength);
    if (fileLength !== undefined && exceedsMediaLimit(fileLength)) return undefined;
    if (document && (toNumber(document.fileLength) ?? 0) > DOCUMENT_MAX_BYTES) return undefined;
    if (!image && !audio && !document) return undefined;

    const quotedMessage = {
        key: {
            remoteJid: msg.key.remoteJid,
            id: stanzaId,
            ...(contextInfo.participant ? { participant: contextInfo.participant } : {}),
            fromMe: false,
        },
        message: quoted,
    } as WAMessage;
    let bytes: Buffer;
    try {
        bytes = await downloadMedia(quotedMessage, sock);
    } catch (error) {
        captureError("whatsapp", "mídia citada indisponível para download", error, "warn");
        return undefined;
    }
    if ((image || audio) && exceedsMediaLimit(bytes.length)) return undefined;
    if (document && bytes.length > DOCUMENT_MAX_BYTES) return undefined;
    const base64 = bytes.toString("base64");
    if (image) return { kind: "image", mimeType: image.mimetype || "image/jpeg", base64 };
    if (audio) return { kind: "audio", mimeType: audio.mimetype || "audio/ogg", base64 };
    const mimeType = supportedDocumentMime(document?.fileName ?? "", document?.mimetype);
    if (!document || !mimeType) return undefined;
    return { kind: "document", mimeType, filename: document.fileName || "documento", base64 };
}

async function handleMessage(msg: WAMessage, sock: WASocket): Promise<void> {
    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || msg.key.fromMe) return;
    reportChannelEvent("whatsapp", msg.key.id ?? undefined, remoteJid);
    if (!isJidGroup(remoteJid)) {
        const contactJid = resolvePhoneContactId(remoteJid, msg.key.senderPn);
        try {
            if (saveStatusRecipient(config.whatsappAuthDir, statusRecipients, contactJid)) {
                statusRecipients = loadStatusRecipients(config.whatsappAuthDir);
            }
        } catch (error) {
            captureError("whatsapp", "falha ao registrar contato elegível para Status", error, "warn");
        }
    }

    const content = normalizedInboundContent(msg);
    const text = textOf(msg);
    const imageMessage = content?.imageMessage;
    const stickerMessage = content?.stickerMessage;
    const audioMessage = content?.audioMessage;
    const documentMessage = content?.documentMessage;

    if (!text && !imageMessage && !stickerMessage && !audioMessage && !documentMessage) {
        const unsupportedType = Object.keys(content ?? {}).find((key) => !IGNORED_MESSAGE_TYPES.has(key));
        if (unsupportedType) {
            await sendWhatsappMessage(remoteJid, "Recebi sua mensagem, mas ainda não consigo processar esse formato. Envie texto, foto, áudio ou um documento PDF, DOCX, TXT, CSV ou XLSX.");
        }
        return;
    }

    try {
        if (imageMessage && exceedsMediaLimit(toNumber(imageMessage.fileLength))) {
            await sendWhatsappMessage(remoteJid, mediaTooLargeMessage());
            return;
        }
        if (stickerMessage && exceedsMediaLimit(toNumber(stickerMessage.fileLength))) {
            await sendWhatsappMessage(remoteJid, mediaTooLargeMessage());
            return;
        }
        if (audioMessage && exceedsMediaLimit(toNumber(audioMessage.fileLength))) {
            await sendWhatsappMessage(remoteJid, mediaTooLargeMessage("áudio"));
            return;
        }
        const documentMime = documentMessage
            ? supportedDocumentMime(documentMessage.fileName ?? "", documentMessage.mimetype)
            : undefined;
        if (documentMessage && (!documentMime || (toNumber(documentMessage.fileLength) ?? 0) > DOCUMENT_MAX_BYTES)) {
            await sendWhatsappMessage(remoteJid, documentMime ? "Esse documento excede o limite de 10 MB." : "Não consigo ler esse formato. Envie PDF, DOCX, TXT, CSV ou XLSX.");
            return;
        }

        const image = imageMessage
            ? { mimeType: imageMessage.mimetype || "image/jpeg", base64: (await downloadMedia(msg, sock)).toString("base64"), caption: imageMessage.caption ?? undefined }
            : undefined;

        // Estática ou animada, o formato de verdade continua sendo webp (diferente do Telegram, onde animado é TGS/Lottie — outro formato) — ver stickerMimeType em telegram.ts pro caso diferente.
        const sticker = stickerMessage
            ? { mimeType: stickerMessage.mimetype || "image/webp", base64: (await downloadMedia(msg, sock)).toString("base64"), animated: stickerMessage.isAnimated ?? false }
            : undefined;

        const audio = audioMessage
            ? { mimeType: audioMessage.mimetype || "audio/ogg", base64: (await downloadMedia(msg, sock)).toString("base64") }
            : undefined;

        const document = documentMessage
            ? {
                  mimeType: documentMime!,
                  filename: documentMessage.fileName!,
                  base64: (await downloadMedia(msg, sock)).toString("base64"),
              }
            : undefined;
        const quotedContext = quotedTextOf(msg);
        const quotedMedia = await downloadQuotedMedia(msg, sock);

        const result = await sendInboundMessage({
            channel: "whatsapp",
            contactId: resolvePhoneContactId(remoteJid, msg.key.senderPn),
            senderName: msg.pushName || undefined,
            text,
            image,
            audio,
            document,
            sticker,
            quotedContext,
            quotedMedia,
        });
        if ("blocked" in result) {
            await sendWhatsappMessage(remoteJid, "Recebi sua mensagem, mas este chat atingiu o limite temporário de mensagens. Tente novamente mais tarde.");
            return;
        }

        await sendWhatsappMessage(remoteJid, result.text);
        if (result.sticker) await sendWhatsappSticker(remoteJid, result.sticker.base64);
        for (const file of result.files ?? []) await sendWhatsappFile(remoteJid, file);
    } catch (error) {
        captureError("whatsapp", "falha ao processar mensagem", error);
        await sendWhatsappMessage(remoteJid, "Recebi sua mensagem, mas não consegui processá-la agora. Tente enviar novamente em alguns instantes.")
            .catch((replyError) => captureError("whatsapp", "falha ao avisar sobre mensagem não processada", replyError, "warn"));
    }
}

/** Remove o sufixo de dispositivo (":12" em "5511...:12@s.whatsapp.net") — sem isso, o mesmo número em dois aparelhos nunca bateria como "é a própria Helena mencionada". */
function normalizeJid(jid: string): string {
    return `${jid.split(":")[0]!.split("@")[0]}@s.whatsapp.net`;
}

function isMentioned(msg: WAMessage): boolean {
    if (!currentSock?.user?.id) return false;
    const ownJid = normalizeJid(currentSock.user.id);

    const content = normalizedInboundContent(msg);
    const contextInfo = content?.extendedTextMessage?.contextInfo
        ?? content?.imageMessage?.contextInfo
        ?? content?.videoMessage?.contextInfo
        ?? content?.documentMessage?.contextInfo
        ?? content?.audioMessage?.contextInfo;
    const mentionedJids = contextInfo?.mentionedJid ?? [];
    if (mentionedJids.some((jid) => normalizeJid(jid) === ownJid)) return true;

    const repliedParticipant = contextInfo?.participant;
    return repliedParticipant ? normalizeJid(repliedParticipant) === ownJid : false;
}

async function handleGroupMessage(msg: WAMessage, sock: WASocket): Promise<void> {
    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || msg.key.fromMe) return;

    const content = normalizedInboundContent(msg);
    const documentMessage = content?.documentMessage;
    const text = textOf(msg) ?? documentMessage?.caption ?? (documentMessage ? "Leia o documento anexado." : undefined);
    if (!text) {
        const unsupportedType = Object.keys(content ?? {}).find((key) => !IGNORED_MESSAGE_TYPES.has(key));
        if (unsupportedType) {
            await sendWhatsappMessage(remoteJid, "Recebi sua mensagem, mas ainda não consigo processar esse formato. Envie texto ou um documento PDF, DOCX, TXT, CSV ou XLSX.");
        }
        return;
    }

    const mentioned = isMentioned(msg);

    // Nome do grupo não vem em toda mensagem — busca via API do Baileys.
    // Falha (grupo saiu da lista, erro de rede) cai pro JID cru como
    // fallback, nunca bloqueia o processamento da mensagem por causa disso.
    let groupName = remoteJid;
    try {
        const metadata = await currentSock?.groupMetadata(remoteJid);
        if (metadata?.subject) groupName = metadata.subject;
    } catch (error) {
        captureError("whatsapp", "falha ao buscar nome do grupo", error, "warn");
    }

    try {
        const documentMime = documentMessage
            ? supportedDocumentMime(documentMessage.fileName ?? "", documentMessage.mimetype)
            : undefined;
        if (documentMessage && (!documentMime || (toNumber(documentMessage.fileLength) ?? 0) > DOCUMENT_MAX_BYTES)) {
            await sendWhatsappMessage(remoteJid, documentMime ? "Esse documento excede o limite de 10 MB." : "Não consigo ler esse formato. Envie PDF, DOCX, TXT, CSV ou XLSX.");
            return;
        }
        const document = documentMessage
            ? {
                  mimeType: documentMime!,
                  filename: documentMessage.fileName!,
                  base64: (await downloadMedia(msg, sock)).toString("base64"),
              }
            : undefined;
        const quotedContext = quotedTextOf(msg);
        const quotedMedia = await downloadQuotedMedia(msg, sock);
        const result = await sendGroupInboundMessage({
            channel: "whatsapp",
            groupId: remoteJid,
            groupName,
            senderName: msg.pushName || "alguém",
            text,
            mentioned,
            document,
            quotedContext,
            quotedMedia,
        });
        if ("noReply" in result) return;
        if ("blocked" in result) {
            await sendWhatsappMessage(remoteJid, "O grupo atingiu o limite temporário de mensagens. Tente novamente mais tarde.");
            return;
        }

        await sendWhatsappMessage(remoteJid, result.text);
    } catch (error) {
        captureError("whatsapp", "falha ao processar mensagem de grupo", error);
        await sendWhatsappMessage(remoteJid, "Recebi a mensagem do grupo, mas não consegui processá-la agora.")
            .catch((replyError) => captureError("whatsapp", "falha ao avisar sobre mensagem de grupo não processada", replyError, "warn"));
    }
}

async function connect(): Promise<void> {
    const { state, saveCreds } = await useMultiFileAuthState(config.whatsappAuthDir);
    const sock = makeWASocket({ auth: state, logger, printQRInTerminal: false });
    activeSock = sock;

    sock.ev.on("creds.update", () => {
        pendingCredsSave = saveCreds().catch((error) => captureError("whatsapp", "falha ao salvar credenciais", error));
    });

    sock.ev.on("connection.update", (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            updateWhatsapp({ status: "qr", qrText: qr });
            QRCode.toDataURL(qr)
                .then((qrDataUrl) => updateWhatsapp({ status: "qr", qrDataUrl, qrText: qr }))
                .catch((error) => captureError("whatsapp", "falha ao gerar QR pro painel", error, "warn"));
        }

        if (connection === "open") {
            console.log("[whatsapp] conectado.");
            currentSock = sock;
            channelBridgeConnected("whatsapp", sock.user?.id);
            updateWhatsapp({ status: "connected", qrDataUrl: undefined, qrText: undefined, error: undefined });
        }

        if (connection === "close") {
            currentSock = undefined;
            channelBridgeDisconnected("whatsapp");
            const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
            if (statusCode === DisconnectReason.loggedOut) {
                activeSock = undefined; // sessão morreu: permite `start`/`logout` pela API local sem ficar preso no guard de idempotência
                const message = "sessão desconectada (logout) — apague o diretório de auth e reinicie pra escanear um QR novo.";
                captureError("whatsapp", message, undefined, "warn");
                updateWhatsapp({ status: "error", error: message, qrDataUrl: undefined, qrText: undefined });
                return;
            }
            if (shuttingDown) return; // fomos nós que fechamos (stopWhatsapp) — não reconecta brigando com o processo saindo.
            updateWhatsapp({ status: "connecting", qrDataUrl: undefined, qrText: undefined });
            setTimeout(() => connect().catch((error) => captureError("whatsapp", "falha ao reconectar", error)), RECONNECT_DELAY_MS);
        }
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
        if (type !== "notify") return;
        for (const msg of messages) {
            const remoteJid = msg.key.remoteJid;
            if (remoteJid && isJidGroup(remoteJid)) {
                handleGroupMessage(msg, sock).catch((error) => captureError("whatsapp", "erro processando mensagem de grupo", error));
            } else {
                handleMessage(msg, sock).catch((error) => captureError("whatsapp", "erro processando mensagem", error));
            }
        }
    });

    // Usa mensagens diretas efetivamente sincronizadas pelo Baileys para recuperar
    // contatos que já haviam escrito antes desta versão, sem inferir da agenda.
    sock.ev.on("messaging-history.set", ({ messages }) => {
        let changed = false;
        for (const msg of messages) {
            const jid = msg.key.remoteJid;
            if (!jid || msg.key.fromMe || isJidGroup(jid)) continue;
            try {
                changed = saveStatusRecipient(config.whatsappAuthDir, statusRecipients, resolvePhoneContactId(jid, msg.key.senderPn)) || changed;
            } catch (error) {
                captureError("whatsapp", "falha ao registrar histórico de contatos elegíveis para Status", error, "warn");
            }
        }
        if (changed) statusRecipients = loadStatusRecipients(config.whatsappAuthDir);
    });
}

/** Não lança — falha de configuração só reporta status "error" no painel, deixando o resto do client/ (painel, Telegram) de pé. */
export function startWhatsapp(): void {
    if (!config.backendUrl) {
        updateWhatsapp({ status: "error", error: "URL do backend central não configurada." });
        return;
    }

    if (currentSock || activeSock) return; // já conectado/conectando — idempotente (start pela API local não duplica o socket)
    shuttingDown = false; // permite religar depois de um stop/logout feito pela API local
    updateWhatsapp({ status: "connecting" });
    connect().catch((error) => {
        captureError("whatsapp", "falha ao conectar", error);
        updateWhatsapp({ status: "error", error: error instanceof Error ? error.message : String(error) });
    });
}

/**
 * Chamada no shutdown (ver main.ts) — fecha a conexão de forma limpa
 * (`sock.end()`, NUNCA `sock.logout()`: logout invalidaria a sessão de
 * propósito, e um restart de rotina não deveria fazer isso) e espera
 * qualquer gravação de credenciais em andamento terminar antes do processo
 * sair de verdade. Sem isso, `systemctl restart` (usado por update.sh a
 * cada atualização) podia matar o processo no meio de uma escrita e
 * corromper o arquivo de auth — ver comentário de `pendingCredsSave`. Nunca
 * lança — melhor esperar até um timeout curto do que travar o shutdown pra
 * sempre se algo aqui falhar.
 */
export async function stopWhatsapp(): Promise<void> {
    shuttingDown = true;
    (activeSock ?? currentSock)?.end(undefined);
    activeSock = undefined;
    try {
        await pendingCredsSave;
    } catch {
        // já logado dentro do próprio saveCreds acima — aqui só garante que o await não derruba o shutdown.
    }
    // O handler de "close" sai cedo quando `shuttingDown` (pra não reconectar) e por isso NUNCA atualizava o status: cancelar
    // a conexão/QR pela API local deixava o estado preso em "qr"/"connecting" com o QR velho na tela. Sessão preservada; só o status muda.
    if (getState().whatsapp.status !== "error") updateWhatsapp({ status: "disconnected", qrDataUrl: undefined, qrText: undefined });
}

/**
 * Desvincula o aparelho de verdade (`sock.logout()` invalida a sessão no WhatsApp) e apaga o diretório de auth
 * local — o próximo `startWhatsapp()` pede um QR novo. Diferente de `stopWhatsapp` (restart de rotina, que
 * PRESERVA a sessão). Chamado só por ação explícita do usuário (`POST /v1/channels/whatsapp/logout`).
 */
export async function logoutWhatsapp(): Promise<void> {
    shuttingDown = true;
    const sock = activeSock ?? currentSock;
    try {
        await sock?.logout();
    } catch (error) {
        captureError("whatsapp", "logout no servidor falhou (segue apagando o auth local)", error, "warn");
    }
    sock?.end(undefined);
    activeSock = undefined;
    currentSock = undefined;
    channelBridgeDisconnected("whatsapp");
    try {
        await pendingCredsSave;
    } catch {
        // idem stopWhatsapp
    }
    rmSync(config.whatsappAuthDir, { recursive: true, force: true });
    updateWhatsapp({ status: "disconnected", qrDataUrl: undefined, qrText: undefined, error: undefined });
}
