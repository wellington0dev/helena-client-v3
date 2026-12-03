import { fetchPendingOutbound, reportOutboundAck, type PendingOutboundMessage } from "./channels/backend-client.ts";
import { sendTelegramImage, sendTelegramMessage, sendTelegramSticker } from "./channels/telegram.ts";
import { sendWhatsappImage, sendWhatsappMessage, sendWhatsappSticker } from "./channels/whatsapp.ts";
import { config, hasBackendConfig } from "./config.ts";
import { captureError } from "./telemetry.ts";

/**
 * Consulta periodicamente `GET /channels/pending-outbound` — o backend-v2
 * enfileira ali quando precisa falar por iniciativa própria com um contato
 * (lembrete de calendário, aviso de pagamento confirmado — ver
 * backend-v2/src/calendar/). Sem WebSocket/push de verdade nesta leva:
 * polling simples, mesmo espírito do resto do projeto (AsaasPollerService).
 *
 * Se o canal alvo não estiver conectado no momento (ex: WhatsApp ainda
 * reconectando), a entrega falha e o LOG registra — a mensagem já foi
 * marcada como entregue no backend-v2 no momento da busca (trade-off
 * aceito, ver OutboundQueueService), então não há nova tentativa
 * automática por essa mensagem específica.
 */
const POLL_INTERVAL_MS = 15_000;

/** `text`/`sticker` nunca vêm os dois ausentes (ver ChannelsController#pendingOutbound/message_contact) — manda os dois quando os dois vierem, igual uma pessoa real mandaria "oi" + uma figurinha. */
async function deliverOne(message: PendingOutboundMessage): Promise<void> {
    if (message.channel === "whatsapp") {
        const jid = `${message.contactId}@s.whatsapp.net`;
        if (message.image) await sendWhatsappImage(jid, message.image, message.text);
        else if (message.text) await sendWhatsappMessage(jid, message.text);
        if (message.sticker) await sendWhatsappSticker(jid, message.sticker.base64);
    } else if (message.channel === "telegram") {
        if (message.image) await sendTelegramImage(message.contactId, message.image, message.text);
        else if (message.text) await sendTelegramMessage(message.contactId, message.text);
        if (message.sticker) await sendTelegramSticker(message.contactId, message.sticker.base64);
    } else {
        captureError("outbound-poller", `canal desconhecido: ${message.channel}`, undefined, "warn");
    }
}

async function pollOnce(): Promise<void> {
    const messages = await fetchPendingOutbound();
    for (const message of messages) {
        try {
            await deliverOne(message);
            // The bridge call confirms provider acceptance, not recipient delivery.
            await reportOutboundAck(message.id, "sent");
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            captureError("outbound-poller", `falha ao entregar mensagem (${message.channel})`, error);
            await reportOutboundAck(message.id, "failed", detail.slice(0, 200));
        }
    }
}

export function startOutboundPoller(isAuthenticated: () => boolean = () => true): void {
    if (!hasBackendConfig()) return; // sem backend configurado, nada a consultar — mesmo critério de startWhatsapp/startTelegram.

    setInterval(() => {
        if (!isAuthenticated()) return;
        pollOnce().catch((error) => captureError("outbound-poller", "loop", error));
    }, POLL_INTERVAL_MS);
}
