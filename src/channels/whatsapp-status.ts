import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WASocket } from "baileys";

export const STATUS_RECIPIENT_LIMIT = 5_000;
export const STATUS_TEXT_MAX_LENGTH = 700;
const STATUS_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const STATUS_VIDEO_MAX_BYTES = 16 * 1024 * 1024;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export type WhatsappStatusContent =
    | { text: string }
    | { text: string; media: { kind: "image" | "video"; mimeType: string; base64: string } };

function isPhoneJid(value: unknown): value is string {
    return typeof value === "string" && /^\d{6,20}@s\.whatsapp\.net$/.test(value);
}

export function loadStatusRecipients(authDir: string): Set<string> {
    try {
        const parsed: unknown = JSON.parse(readFileSync(join(authDir, "status-recipients.json"), "utf8"));
        if (!Array.isArray(parsed)) return new Set();
        return new Set(parsed.filter(isPhoneJid).slice(0, STATUS_RECIPIENT_LIMIT));
    } catch {
        return new Set();
    }
}

export function saveStatusRecipient(authDir: string, recipients: Set<string>, jid: string): boolean {
    if (!isPhoneJid(jid) || recipients.has(jid)) return false;
    recipients.add(jid);
    while (recipients.size > STATUS_RECIPIENT_LIMIT) {
        const oldest = recipients.values().next().value as string | undefined;
        if (!oldest) break;
        recipients.delete(oldest);
    }
    mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const path = join(authDir, "status-recipients.json");
    const temp = `${path}.tmp`;
    writeFileSync(temp, JSON.stringify([...recipients]), { encoding: "utf8", mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
    return true;
}

export function validateWhatsappStatus(content: WhatsappStatusContent): string | undefined {
    if (typeof content.text !== "string" || content.text.trim().length === 0 || content.text.length > STATUS_TEXT_MAX_LENGTH) {
        return `O texto do Status deve ter entre 1 e ${STATUS_TEXT_MAX_LENGTH} caracteres.`;
    }
    if (!("media" in content)) return undefined;
    if (content.media.kind === "image" && !["image/jpeg", "image/png", "image/webp"].includes(content.media.mimeType)) {
        return "Formato de imagem de Status não suportado.";
    }
    if (content.media.kind === "video" && content.media.mimeType !== "video/mp4") {
        return "Status em vídeo aceita apenas MP4.";
    }
    if (typeof content.media.base64 !== "string" || !BASE64_PATTERN.test(content.media.base64)) {
        return "A mídia do Status está em base64 inválido.";
    }
    const bytes = Buffer.byteLength(content.media.base64, "base64");
    const maxBytes = content.media.kind === "image" ? STATUS_IMAGE_MAX_BYTES : STATUS_VIDEO_MAX_BYTES;
    if (bytes === 0 || bytes > maxBytes) return `A mídia do Status está vazia ou excede ${Math.floor(maxBytes / 1024 / 1024)} MB.`;
    return undefined;
}

/** Isolado do socket para testes: testes passam somente um transporte falso. */
export async function publishWhatsappStatus(
    sock: Pick<WASocket, "sendMessage">,
    recipients: readonly string[],
    content: WhatsappStatusContent,
): Promise<{ published: true; recipientCount: number } | { published: false; error: string }> {
    const validationError = validateWhatsappStatus(content);
    if (validationError) return { published: false, error: validationError };
    const statusJidList = [...new Set(recipients.filter(isPhoneJid))];
    if (statusJidList.length === 0) {
        return { published: false, error: "Ainda não há contatos com JID de WhatsApp disponível que já tenham enviado mensagem." };
    }

    const payload = "media" in content
        ? content.media.kind === "image"
            ? { image: Buffer.from(content.media.base64, "base64"), mimetype: content.media.mimeType, caption: content.text }
            : { video: Buffer.from(content.media.base64, "base64"), mimetype: content.media.mimeType, caption: content.text }
        : { text: content.text };
    try {
        await sock.sendMessage("status@broadcast", payload, { statusJidList });
        return { published: true, recipientCount: statusJidList.length };
    } catch {
        return { published: false, error: "O WhatsApp não confirmou a publicação do Status." };
    }
}
