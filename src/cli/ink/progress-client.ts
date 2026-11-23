/**
 * Consome `/ws/chat-progress` do backend-v2 (ver ChatProgressGateway lá) —
 * mesmo shape de evento que panel-app/src/app/core/chat-progress.service.ts
 * consome do lado do painel. Usa o `WebSocket` global do Node (nativo desde
 * o Node 22, sem depender do pacote `ws`).
 */

import { isWsTicket } from "../../ws-ticket.ts";

export type PlanStepStatus = "pending" | "in_progress" | "completed" | "failed" | "cancelled";

export interface PlanStep {
    id: string;
    title: string;
    description?: string;
    status: PlanStepStatus;
    startedAt?: string;
    completedAt?: string;
    error?: string;
}

export interface AgentPlan {
    id: string;
    title: string;
    description: string;
    status: "active" | "completed" | "archived";
    steps: PlanStep[];
    sessionId?: string;
    createdAt: string;
    updatedAt: string;
}

export type ChatProgressEvent =
    | { type: "turn_start"; sessionId?: string; turnId?: string; at: string }
    | { type: "tool_call"; sessionId?: string; turnId?: string; tool: string; input?: unknown; at: string }
    /** Pedaço da resposta em tempo real — só chega pro turno que ESTE cliente mandou com `turnId` (ver backend ChatService#streamOptions). */
    | { type: "text_delta"; sessionId?: string; turnId: string; text: string; at: string }
    /** Resumo do raciocínio do modelo (vem em inglês — é o Google que gera) — mostrado no "carregando" até o texto começar. */
    | { type: "reasoning_delta"; sessionId?: string; turnId: string; text: string; at: string }
    | { type: "tool_stream"; sessionId?: string; tool: string; stdoutChunk?: string; stderrChunk?: string; at: string }
    | { type: "turn_end"; sessionId?: string; turnId?: string; at: string }
    | { type: "turn_error"; sessionId?: string; turnId?: string; message: string; at: string }
    /** Conclusão de um comando `shell` rodado com `background:true` — ver ShellJobNotifierService no backend-v2. */
    | { type: "job_done"; jobId: string; ok: boolean; summary: string; at: string }
    /** Plano do agent criado/atualizado — permite painel visual no TUI. */
    | { type: "plan_created"; plan: AgentPlan; at: string }
    | { type: "plan_updated"; planId: string; stepId: string; step: PlanStep | undefined; at: string }
    | { type: "plan_status_changed"; planId: string; status: AgentPlan["status"]; at: string };

export interface ProgressHub {
    /** Devolve uma função pra cancelar SÓ esta inscrição — a conexão em si continua aberta pra outros assinantes. */
    subscribe(onEvent: (event: ChatProgressEvent) => void): () => void;
    /** Fecha a conexão de verdade — só quem CRIOU o hub (ver `app.ts`) deve chamar isto, nunca um assinante avulso. */
    close(): void;
}

/**
 * Ticket de 60 s para o handshake do WS de progresso. O JWT de sessão de 24 h
 * NUNCA entra na querystring — ele vai no header Authorization desta troca.
 */
export async function requestWsTicket(backendUrl: string, accessToken: string): Promise<string | undefined> {
    try {
        const response = await fetch(`${backendUrl.replace(/\/$/, "")}/auth/ws-ticket`, {
            method: "POST",
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!response.ok) return undefined;
        const body = await response.json() as { ticket?: unknown };
        return typeof body.ticket === "string" && body.ticket.length > 0 ? body.ticket : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Conecta UMA VEZ e devolve um hub multi-assinante — `app.ts` cria a
 * conexão (uma só, no topo) e telas específicas assinam os MESMOS eventos sem abrir outro WebSocket.
 * Nunca lança — falha de conexão só significa "sem indicador ao vivo", o chat continua via REST.
 */
export function connectProgress(
    backendUrl: string,
    getTicket: () => string | undefined | Promise<string | undefined>,
): ProgressHub {
    const listeners = new Set<(event: ChatProgressEvent) => void>();
    let closed = false;
    let socket: WebSocket | undefined;

    void (async () => {
        let ticket: string | undefined;
        try { ticket = await getTicket(); } catch { ticket = undefined; }
        if (closed || !ticket || !isWsTicket(ticket)) return;
        const wsUrl = `${backendUrl.replace(/^http/, "ws")}/ws/chat-progress?token=${encodeURIComponent(ticket)}`;
        try {
            socket = new WebSocket(wsUrl);
            socket.addEventListener("message", (event) => {
                let parsed: ChatProgressEvent;
                try {
                    parsed = JSON.parse(event.data.toString());
                } catch {
                    return; // Evento malformado — ignora, nunca derruba o CLI por isso.
                }
                for (const listener of listeners) listener(parsed);
            });
            socket.addEventListener("error", () => socket?.close());
        } catch {
            // Sem indicador ao vivo — o chat continua funcionando via REST puro.
        }
    })();

    return {
        subscribe(onEvent) {
            listeners.add(onEvent);
            return () => listeners.delete(onEvent);
        },
        close() {
            if (closed) return;
            closed = true;
            listeners.clear();
            socket?.close();
        },
    };
}
