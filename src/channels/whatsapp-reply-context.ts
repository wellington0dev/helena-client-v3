import { normalizeMessageContent, type WAMessage } from "baileys";

const CONTEXT_MESSAGE_KEYS = [
    "extendedTextMessage",
    "imageMessage",
    "videoMessage",
    "documentMessage",
    "audioMessage",
    "stickerMessage",
] as const;

/**
 * Extracts a bounded textual representation of a replied-to WhatsApp message.
 * Quoted text is untrusted input and must be wrapped as such by the backend.
 */
export function quotedTextOf(message: WAMessage): string | undefined {
    const content = normalizeMessageContent(message.message) ?? message.message;
    if (!content) return undefined;
    for (const key of CONTEXT_MESSAGE_KEYS) {
        const contextInfo = content[key]?.contextInfo;
        const quoted = contextInfo?.quotedMessage;
        if (!quoted) continue;

        const text = quoted.conversation
            ?? quoted.extendedTextMessage?.text
            ?? quoted.imageMessage?.caption
            ?? quoted.videoMessage?.caption
            ?? quoted.documentMessage?.caption;
        const type = quoted.imageMessage ? "imagem"
            : quoted.videoMessage ? "vídeo"
                : quoted.audioMessage ? "áudio"
                    : quoted.documentMessage ? "documento"
                        : quoted.stickerMessage ? "figurinha"
                            : undefined;
        const description = [text?.trim(), type && `[mídia citada: ${type}]`]
            .filter((part): part is string => Boolean(part))
            .join("\n");
        if (description) return description.slice(0, 4_000);
    }
    return undefined;
}
