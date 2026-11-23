/**
 * Defesa em profundidade para o handshake WebSocket: a credencial da querystring
 * precisa ser um ticket curto (`POST /auth/ws-ticket`, `purpose:"ws"`), nunca o
 * JWT de sessão de 24 h. O backend valida o claim; o Cliente valida de novo antes
 * de colocar QUALQUER valor na URL, para um regresso acidental não vazar a sessão
 * em access logs/crashes.
 */
export function isWsTicket(token: string): boolean {
    try {
        const segment = token.split(".")[1];
        if (!segment) return false;
        const payload = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as { purpose?: unknown };
        return payload.purpose === "ws";
    } catch {
        return false;
    }
}
