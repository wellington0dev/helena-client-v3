/**
 * Registro local de execuções em voo.
 *
 * Este módulo não conhece WebSocket, Electron, notificações nem automações: ele apenas guarda a
 * relação `requestId`/`jobId` → operação cancelável e publica transições de ciclo de vida para quem
 * injetou o callback (na prática, `machine-agent.ts` → `EventHub` → futuro NotificationService).
 *
 * Uma execução só é considerada encerrada quando `finish()` é chamado pelo caminho real de
 * conclusão (resultado, erro, cancelamento ou morte do processo). `Promise.race`/timeout de
 * resposta NUNCA é usado como prova de que a operação parou — o timeout apenas pede o abort.
 */

export type ExecutionKind = "foreground" | "background";
export type ExecutionLifecycleStatus = "running" | "completed" | "failed" | "cancelled";

export interface ExecutionCorrelation {
    requestId?: string;
    jobId?: string;
}

export interface ExecutionTransition {
    correlationId: string;
    kind: ExecutionKind;
    activityId: string;
    status: ExecutionLifecycleStatus;
    at: string;
}

export interface ExecutionEntry {
    readonly correlationId: string;
    readonly kind: ExecutionKind;
    readonly activityId: string;
    readonly startedAt: string;
    status: ExecutionLifecycleStatus;
    /** Pede o cancelamento real da operação (abort do filho/da capability). */
    abort(): void;
}

export interface StartExecutionInput extends ExecutionCorrelation {
    kind: ExecutionKind;
    activityId: string;
    abort?: () => void;
    startedAt?: Date;
}

export function correlationIdOf(correlation: ExecutionCorrelation): string {
    const id = correlation.requestId ?? correlation.jobId;
    if (!id) throw new Error("exec sem requestId/jobId não pode ser registrado");
    return id;
}

export class ExecutionRegistry {
    private readonly entries = new Map<string, ExecutionEntry>();
    private readonly onTransition?: (transition: ExecutionTransition) => void;

    constructor(onTransition?: (transition: ExecutionTransition) => void) {
        this.onTransition = onTransition;
    }

    start(input: StartExecutionInput): ExecutionEntry {
        const correlationId = correlationIdOf(input);
        if (this.entries.has(correlationId)) {
            // IDs de correlação são estáveis e únicos por despacho. Um segundo `start` com o mesmo
            // id indicaria duplicação de frame; cancela a operação antiga antes de substituí-la.
            this.cancel(correlationId);
        }
        const entry: ExecutionEntry = {
            correlationId,
            kind: input.kind,
            activityId: input.activityId,
            startedAt: (input.startedAt ?? new Date()).toISOString(),
            status: "running",
            abort: input.abort ?? (() => undefined),
        };
        this.entries.set(correlationId, entry);
        this.transition(entry);
        return entry;
    }

    get(correlationId: string): ExecutionEntry | undefined {
        return this.entries.get(correlationId);
    }

    /** Visão somente leitura das operações em voo — usada pelo centro de controle local (C05). */
    listActive(): ExecutionEntry[] {
        return [...this.entries.values()].map((entry) => ({ ...entry }));
    }

    has(correlationId: string): boolean {
        return this.entries.has(correlationId);
    }

    get size(): number {
        return this.entries.size;
    }

    /** Cancela de verdade: chama o abort registrado e só então marca o estado terminal. */
    cancel(correlationId: string): boolean {
        const entry = this.entries.get(correlationId);
        if (!entry || entry.status !== "running") return false;
        try {
            entry.abort();
        } finally {
            entry.status = "cancelled";
            this.transition(entry);
            this.entries.delete(correlationId);
        }
        return true;
    }

    finish(correlationId: string, status: Exclude<ExecutionLifecycleStatus, "running">): boolean {
        const entry = this.entries.get(correlationId);
        if (!entry || entry.status !== "running") return false;
        entry.status = status;
        this.transition(entry);
        this.entries.delete(correlationId);
        return true;
    }

    /** Usado no shutdown: aborta todas as operações em voo e devolve os ids afetados. */
    cancelAll(): string[] {
        return [...this.entries.keys()].filter((id) => this.cancel(id));
    }

    private transition(entry: ExecutionEntry): void {
        this.onTransition?.({
            correlationId: entry.correlationId,
            kind: entry.kind,
            activityId: entry.activityId,
            status: entry.status,
            at: new Date().toISOString(),
        });
    }
}
