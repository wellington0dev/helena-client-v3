import { WebSocket } from "ws";
import { isWsTicket } from "../ws-ticket.ts";
import type { EventHub } from "./event-hub.ts";
import type { BackendNotificationFrame } from "../notifications/notification-service.ts";

/**
 * UMA conexão com `/ws/chat-progress` do backend, repassada ao hub — N TUIs abertas não abrem N conexões.
 * Reconexão com backoff exponencial aqui, no daemon.
 *
 * C02: a credencial da querystring é um TICKET de 60 s (`POST /auth/ws-ticket`, `purpose:"ws"`),
 * nunca o JWT de sessão de 24 h. `getTicket` é injetado pelo daemon e a validação defensiva abaixo
 * recusa qualquer token que não declare `purpose:"ws"` — um regresso acidental não vaza a sessão
 * para access logs do backend/proxy.
 */
export interface ProgressUpstreamOptions {
    backendUrl: string;
    hub: EventHub;
    getTicket: () => string | undefined | Promise<string | undefined>;
    /** C03: frame `notification` autenticado no mesmo WS; o daemon valida e reduz antes do SO. */
    onNotification?: (frame: BackendNotificationFrame) => void;
    minDelayMs?: number;
    maxDelayMs?: number;
}

export function startProgressUpstream(options: ProgressUpstreamOptions): { stop(): void } {
    const { hub } = options;
    const minDelay = options.minDelayMs ?? 1_000;
    const maxDelay = options.maxDelayMs ?? 30_000;
    let stopped = false;
    let attempt = 0;
    let socket: WebSocket | undefined;
    let timer: NodeJS.Timeout | undefined;

    async function connect(): Promise<void> {
        if (stopped) return;
        let ticket: string | undefined;
        try { ticket = await options.getTicket(); } catch { ticket = undefined; }
        if (!ticket || !isWsTicket(ticket)) {
            hub.setState("backend", "unauth");
            timer = setTimeout(connect, minDelay * 5);
            return;
        }
        const url = `${options.backendUrl.replace(/^http/, "ws")}/ws/chat-progress?token=${encodeURIComponent(ticket)}`;
        socket = new WebSocket(url);
        socket.on("open", () => {
            attempt = 0;
            hub.setState("backend", "ok");
        });
        socket.on("message", (raw) => {
            try {
                const event = JSON.parse(String(raw)) as { type?: string };
                hub.publish("chat.progress", event);
                // eventos de fim de tarefa também viram tipos próprios (entram no buffer de "perdidos")
                if (event.type === "job_done") hub.publish(event.type, event);
                if (event.type === "notification" && options.onNotification) {
                    // O renderer NÃO recebe este frame diretamente: o serviço publica uma visão pública.
                    options.onNotification(event as BackendNotificationFrame);
                }
            } catch {
                // frame inválido: ignora.
            }
        });
        const retry = () => {
            if (stopped) return;
            hub.setState("backend", "down");
            const delay = Math.min(maxDelay, minDelay * 2 ** attempt++);
            timer = setTimeout(connect, delay);
        };
        socket.on("close", retry);
        socket.on("error", () => socket?.terminate());
    }

    connect();
    return {
        stop() {
            stopped = true;
            if (timer) clearTimeout(timer);
            socket?.terminate();
        },
    };
}
