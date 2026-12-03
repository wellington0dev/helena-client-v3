/**
 * Cliente HTTP pro backend-v2 (Nest, multiusuário — ver
 * docs/architecture-v2.md) — chama `POST /channels/inbound`, autenticado
 * pelo JWT de sessão mantido e renovado pelo daemon. Deliberadamente simples (`fetch` cru, sem WS): o backend-v2
 * ainda não tem streaming pro chat de canal nesta fase — a resposta vem
 * inteira, de uma vez, na própria resposta HTTP.
 *
 * Função pura em vez de classe de propósito: uma classe com parâmetro de
 * construtor (`constructor(private x: T)`) não roda sob
 * `--experimental-strip-types` (o modo nativo de TS deste pacote, ver
 * package.json) — aquele açúcar sintático gera código de verdade (atribui
 * o campo), não é só apagar tipo, e o modo strip-only recusa com
 * `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. Mesmo padrão funcional já usado em
 * todo o resto do projeto (contact-store.ts, notes-store.ts etc no backend
 * single-owner nunca usam classe).
 */
import { backendSessionFetch } from "../backend-session.ts";

export interface InboundImagePayload {
    mimeType: string;
    base64: string;
    caption?: string;
}

export interface InboundAudioPayload {
    mimeType: string;
    base64: string;
}

export interface InboundDocumentPayload {
    mimeType: string;
    filename: string;
    base64: string;
}

export interface InboundStickerPayload {
    mimeType: string;
    base64: string;
    /** Animada (WhatsApp webp-animado, Telegram TGS/vídeo) — backend não tenta descrever o conteúdo nesse caso, ver docs do plano em .claude/plans. */
    animated?: boolean;
    /** Só Telegram manda. */
    emoji?: string;
    telegramFileId?: string;
}

export type InboundQuotedMediaPayload =
    | { kind: "image" | "audio"; mimeType: string; base64: string }
    | { kind: "document"; mimeType: string; filename: string; base64: string };

export interface InboundMessagePayload {
    channel: "whatsapp" | "telegram";
    contactId: string;
    senderName?: string;
    /** Ausente quando a mensagem é imagem/figurinha sem legenda — ver `image`/`sticker`. */
    text?: string;
    image?: InboundImagePayload;
    audio?: InboundAudioPayload;
    document?: InboundDocumentPayload;
    sticker?: InboundStickerPayload;
    /** Texto e mídia acessíveis da mensagem respondida; o backend trata ambos como conteúdo não confiável. */
    quotedContext?: string;
    quotedMedia?: InboundQuotedMediaPayload;
}

export interface InboundMessageResult {
    sessionId: string;
    text: string;
    /** Presente quando a Helena decidiu (send_sticker) mandar uma figurinha junto da resposta — vai ALÉM do texto, nunca no lugar dele. */
    sticker?: { mimeType: string; base64: string };
    image?: { mimeType: string; filename: string; base64: string };
    /** Arquivos locais que a Helena anexou à resposta do WhatsApp do próprio dono. */
    files?: { filename: string; mimeType: string; base64: string; size: number }[];
}

export async function sendInboundMessage(payload: InboundMessagePayload): Promise<InboundMessageResult | { blocked: true }> {
    const response = await backendSessionFetch("/channels/inbound", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`backend-v2 respondeu ${response.status}: ${body}`);
    }

    return response.json() as Promise<InboundMessageResult | { blocked: true }>;
}

export interface GroupInboundMessagePayload {
    channel: "whatsapp" | "telegram";
    groupId: string;
    groupName: string;
    senderName: string;
    text: string;
    mentioned: boolean;
    document?: InboundDocumentPayload;
    quotedContext?: string;
    quotedMedia?: InboundQuotedMediaPayload;
}

/** `mentioned` já resolvido pelo chamador (client/) — ver channels/whatsapp.ts/telegram.ts, únicos lugares com acesso às estruturas específicas de canal pra detectar menção/reply. */
export async function sendGroupInboundMessage(payload: GroupInboundMessagePayload): Promise<InboundMessageResult | { blocked: true } | { noReply: true }> {
    const response = await backendSessionFetch("/channels/group-inbound", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`backend-v2 respondeu ${response.status}: ${body}`);
    }

    return response.json() as Promise<InboundMessageResult | { blocked: true } | { noReply: true }>;
}

export interface PendingOutboundMessage {
    id: string;
    workflowOperationId?: string;
    channel: "whatsapp" | "telegram";
    contactId: string;
    /** Ausente quando a mensagem é só figurinha (ver `sticker`) — sempre pelo menos um dos dois preenchido. */
    text?: string;
    image?: { mimeType: string; filename: string; base64: string };
    sticker?: { mimeType: string; base64: string };
}

/** Consultado periodicamente pelo outbound-poller — ver outbound-poller.ts. */
export async function fetchPendingOutbound(): Promise<PendingOutboundMessage[]> {
    const response = await backendSessionFetch("/channels/pending-outbound");

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`backend-v2 respondeu ${response.status}: ${body}`);
    }

    const { messages } = (await response.json()) as { messages: PendingOutboundMessage[] };
    return messages;
}

/**
 * Reporta o desfecho REAL da entrega. Aditivo: se o backend ainda não tem a
 * rota (client/ mais novo que backend-v2), uma 404 é engolida — clients
 * antigos continuam funcionando exatamente como antes. O primeiro ACK
 * terminal vence no backend (first-terminal-ack-wins).
 */
export async function reportOutboundAck(
    id: string,
    status: "sent" | "delivered" | "failed",
    error?: string,
): Promise<boolean> {
    try {
        const response = await backendSessionFetch(`/channels/outbound/${encodeURIComponent(id)}/ack`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status, ...(error ? { error } : {}) }),
        });
        if (response.status === 404) return false; // backend antigo sem a rota
        if (!response.ok) return false;
        const body = (await response.json()) as { ok?: boolean };
        return body.ok === true;
    } catch {
        return false; // ACK é best-effort; nunca derruba o poller
    }
}
