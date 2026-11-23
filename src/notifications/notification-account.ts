/**
 * `accountId` é o `sub` do JWT da sessão — nunca e-mail, telefone ou ID de dispositivo.
 * Usado apenas como chave de isolamento do histórico local; nenhum token é persistido junto.
 */
export function accountIdFromJwt(token: string | undefined): string | undefined {
    if (!token || typeof token !== "string") return undefined;
    const parts = token.split(".");
    if (parts.length !== 3) return undefined;
    try {
        const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")) as { sub?: unknown };
        if (typeof payload.sub !== "string" || !payload.sub) return undefined;
        return /^[A-Za-z0-9_.:-]{1,128}$/.test(payload.sub) ? payload.sub : undefined;
    } catch {
        return undefined;
    }
}
