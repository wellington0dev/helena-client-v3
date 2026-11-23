/**
 * Allowlist de destinos de navegação. Uma notificação (local ou do backend) NUNCA escolhe rota livre:
 * o valor recebido é apenas um identificador desta lista. Qualquer valor fora da lista cai em `/dashboard`.
 */
export const NOTIFICATION_ROUTES = [
    "/dashboard",
    "/chat",
    "/documents",
    "/automations",
    "/machines",
    "/agenda",
    "/notifications",
    "/settings",
] as const;

export type NotificationRoute = (typeof NOTIFICATION_ROUTES)[number];

/** Aceita tanto `/chat` quanto `chat` (o backend pode enviar ambos). Nunca aceita `..`, `://` ou query. */
export function resolveNotificationRoute(value: string | undefined | null): string {
    if (typeof value !== "string") return "/dashboard";
    const candidate = value.startsWith("/") ? value : `/${value}`;
    if (candidate.includes("..") || candidate.includes("?") || candidate.includes("#") || candidate.includes("://")) return "/dashboard";
    return (NOTIFICATION_ROUTES as readonly string[]).includes(candidate) ? candidate : "/dashboard";
}

/** Rotas com recurso específico: apenas ID opaco validado pelo chamador (nunca texto livre). */
export function resolveNotificationResourceRoute(kind: "chat" | "document" | "automation" | "machine", id: string): string {
    const opaque = /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : "";
    if (!opaque) return `/${kind === "document" ? "documents" : kind}`;
    switch (kind) {
        case "chat": return `/chat/${opaque}`;
        case "document": return `/documents/view/${opaque}`;
        case "automation": return "/automations";
        case "machine": return "/machines";
    }
}
