/**
 * Entrega de `exec-progress` com backpressure e ordenação.
 *
 * O contrato existente (`stdoutChunk`/`stderrChunk`) é preservado; `stream`, `offset`, `final` e
 * `coalescedCount` são campos aditivos, ignorados por clientes antigos. Quando o buffer do socket
 * cresce, os chunks ficam numa fila LIMITADA: em vez de duplicar ou enviar indefinidamente, os
 * chunks intermediários são consolidados por stream e o último carrega o offset final.
 */

export interface ProgressFrame {
    requestId: string;
    activityId?: string;
    stream: "stdout" | "stderr";
    offset: number;
    stdoutChunk?: string;
    stderrChunk?: string;
    final?: boolean;
    coalescedCount?: number;
}

interface SocketLike {
    readonly readyState: number;
    readonly OPEN: number;
    readonly bufferedAmount?: number;
    send(data: string): void;
}

export class ProgressDelivery {
    private queue: ProgressFrame[] = [];
    private readonly socket: SocketLike;
    private readonly maxBufferedBytes: number;
    private readonly maxQueue: number;

    constructor(socket: SocketLike, maxBufferedBytes = 1024 * 1024, maxQueue = 512) {
        this.socket = socket;
        this.maxBufferedBytes = maxBufferedBytes;
        this.maxQueue = maxQueue;
    }

    get pending(): number {
        return this.queue.length;
    }

    enqueue(frame: ProgressFrame): void {
        if (this.queue.length >= this.maxQueue) this.coalesce();
        this.queue.push(frame);
    }

    clear(): void {
        this.queue = [];
    }

    /** Envia o que couber no buffer do socket. Devolve o número de frames enviados. */
    flush(): number {
        let sent = 0;
        while (this.queue.length > 0 && this.canSend()) {
            const frame = this.queue.shift()!;
            try {
                this.socket.send(JSON.stringify({
                    type: "exec-progress",
                    requestId: frame.requestId,
                    ...(frame.activityId && { activityId: frame.activityId }),
                    ...(frame.stream === "stdout" ? { stdoutChunk: frame.stdoutChunk ?? "" } : { stderrChunk: frame.stderrChunk ?? "" }),
                    stream: frame.stream,
                    offset: frame.offset,
                    ...(frame.final && { final: true }),
                    ...(frame.coalescedCount && { coalescedCount: frame.coalescedCount }),
                }));
                sent++;
            } catch {
                // Socket morreu entre o `canSend` e o `send`: descarta a fila em vez de repetir frames.
                this.clear();
                break;
            }
        }
        return sent;
    }

    private canSend(): boolean {
        if (this.socket.readyState !== this.socket.OPEN) return false;
        return (this.socket.bufferedAmount ?? 0) < this.maxBufferedBytes;
    }

    private coalesce(): void {
        const lastByStream = new Map<ProgressFrame["stream"], ProgressFrame>();
        for (const frame of this.queue) lastByStream.set(frame.stream, frame);
        let dropped = 0;
        // Mantém a ORDEM ORIGINAL dos frames sobreviventes; um Map(values()) reordenaria
        // a interleaving de stdout/stderr e a Timeline receberia os chunks trocados.
        const kept = this.queue.filter((frame) => lastByStream.get(frame.stream) === frame);
        dropped = this.queue.length - kept.length;
        for (const frame of kept) frame.coalescedCount = (frame.coalescedCount ?? 0) + dropped;
        this.queue = kept;
    }
}
