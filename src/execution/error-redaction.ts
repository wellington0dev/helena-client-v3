import { redact } from "../telemetry.ts";

/**
 * Fronteira de erro entre a execução local e o wire do `/ws/agent`.
 *
 * Antes, `err.message` viajava em `exec-result.error` e `captureError` imprimia o erro cru no
 * console: caminhos absolutos, argumentos de comando e tokens podiam chegar ao backend e aos logs.
 * Aqui o erro é separado em (a) código estável, (b) mensagem pública fixa, (c) detalhe local
 * redigido apenas para diagnóstico autorizado na máquina do dono.
 */

export type ExecutionErrorCode =
    | "TIMEOUT"
    | "CANCELLED"
    | "PATH_DENIED"
    | "SPAWN_FAILED"
    | "INVALID_REQUEST"
    | "UNKNOWN";

export interface PublicExecutionError {
    code: ExecutionErrorCode;
    message: string;
}

const PUBLIC_MESSAGES: Record<ExecutionErrorCode, string> = {
    TIMEOUT: "A operação excedeu o tempo limite e foi interrompida.",
    CANCELLED: "A operação foi cancelada.",
    PATH_DENIED: "O caminho solicitado não é permitido pela política desta máquina.",
    SPAWN_FAILED: "Não foi possível iniciar o processo solicitado.",
    INVALID_REQUEST: "A solicitação de execução é inválida.",
    UNKNOWN: "A operação local falhou.",
};

function codeOf(err: unknown): ExecutionErrorCode {
    if (!err || typeof err !== "object") return "UNKNOWN";
    const candidate = err as { name?: unknown; code?: unknown; message?: unknown };
    const name = typeof candidate.name === "string" ? candidate.name.toLowerCase() : "";
    const code = typeof candidate.code === "string" ? candidate.code.toUpperCase() : "";
    const message = typeof candidate.message === "string" ? candidate.message.toLowerCase() : "";

    if (name === "abort" || name === "aborterror" || code.includes("CANCEL") || message.includes("cancelad")) return "CANCELLED";
    if (code.includes("TIMEOUT") || code.includes("ETIMEDOUT") || message.includes("tempo limite")) return "TIMEOUT";
    if (message.includes("acesso negado") || code.includes("PATH_DENIED") || code.includes("EACCES")) return "PATH_DENIED";
    if (code === "ENOENT" || code.includes("SPAWN") || message.includes("spawn")) return "SPAWN_FAILED";
    if (message.includes("desconhecida") || message.includes("inválid") || message.includes("ausente")) return "INVALID_REQUEST";
    return "UNKNOWN";
}

/** Código + mensagem pública. Nenhum campo do erro original entra no retorno. */
export function publicExecutionError(err: unknown): PublicExecutionError {
    const code = codeOf(err);
    return { code, message: PUBLIC_MESSAGES[code] };
}

/** Texto curto para o campo `error` do contrato existente (ainda uma string pública e fixa). */
export function publicErrorMessage(err: unknown): string {
    return publicExecutionError(err).message;
}

/** Detalhe para logs LOCAIS autorizados. Redigido; nunca enviado no wire nem usado como título. */
export function safeExecutionDetail(err: unknown): string {
    if (err === undefined) return "";
    const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return redact(raw).slice(0, 2000);
}
