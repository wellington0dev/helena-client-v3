/**
 * Eventos de ciclo de vida das operações locais da máquina.
 *
 * Contrato deliberadamente estreito: só `status`, ids e timestamp ISO. O cliente NÃO conhece o
 * `turnId`/`sessionId` (quem os tem é o backend, via contexto autenticado) e NUNCA envia
 * `command`, `payload`, caminho, saída, erro cru ou prompt. O gateway correlaciona pelo
 * `requestId`/`jobId` e escolhe o texto humanizado.
 */

export type LocalActivityStatus = "running" | "completed" | "failed" | "cancelled";

export interface LocalActivityEvent {
    type: "exec-activity";
    requestId?: string;
    jobId?: string;
    activityId: string;
    status: LocalActivityStatus;
    at: string;
}

/** Única fábrica de eventos — nenhum campo livre entra no wire. */
export function localActivityEvent(correlation: { requestId?: string; jobId?: string }, activityId: string, status: LocalActivityStatus, now = new Date()): LocalActivityEvent {
    return {
        type: "exec-activity",
        ...(correlation.requestId && { requestId: correlation.requestId }),
        ...(correlation.jobId && { jobId: correlation.jobId }),
        activityId,
        status,
        at: now.toISOString(),
    };
}

/** Emite somente se o socket estiver aberto; falha de reporte visual nunca derruba a operação local. */
export function emitLocalActivity(socket: { readyState: number; OPEN: number; send(data: string): void }, event: LocalActivityEvent): void {
    if (socket.readyState !== socket.OPEN) return;
    try {
        socket.send(JSON.stringify(event));
    } catch {
        // best-effort
    }
}
