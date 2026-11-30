/**
 * Fala o MESMO protocolo REST que o painel Angular fala com o backend-v2
 * (ver client/panel-app/src/app/core/{auth,chat}.service.ts) — login por
 * email/senha, JWT no header `Authorization`, `/chat/messages`/
 * `/chat/sessions/:id/resolve`. Função pura, não classe — mesma razão de
 * client/src/channels/backend-client.ts (este pacote roda `.ts` nativo,
 * sem build; classe com parâmetro de construtor não sobrevive ao
 * strip-only do Node).
 *
 * `authed`/`parseOrThrow`/`UnauthorizedError` vivem em `api/http.ts`
 * (compartilhado com os módulos de domínio em `api/*.ts` — Contatos/MCP/
 * Projetos/etc) — reexporta `UnauthorizedError` pra não quebrar quem já
 * importa daqui (`app.ts`/`chat.ts`).
 */
import { authed, parseOrThrow, UnauthorizedError } from "./api/http.ts";

export { UnauthorizedError };

export interface PendingConfirmation {
    tool: string;
    ref?: string;
    input: unknown;
}

/** Chamada + resultado de UMA tool do turno — ver extract-tool-activity.ts no backend-v2. Só vem preenchido pra conversa do próprio dono (nunca contato externo/grupo, que nem usa este CLI). */
export interface ToolActivityEntry {
    name: string;
    input?: unknown;
    output?: unknown;
}

/** Tokens/duração da chamada de IA deste turno — ver SendMessageResult#usage no backend-v2. */
export interface TurnUsage {
    inputTokens?: number;
    outputTokens?: number;
    /** Quanto de `inputTokens` veio do cache implícito do Gemini (ver captureUsageMiddleware no backend-v2) — o backend já manda isso, só não era mostrado aqui. */
    cachedTokens?: number;
    /** Tokens de "pensamento" do Gemini — cobrados pela Google à taxa de OUTPUT, mas fora de `outputTokens` (ver captureUsageMiddleware no backend-v2). Ausente em turnos gravados antes de 2026-09-19. */
    thoughtsTokens?: number;
    /** Quanto esta mensagem custou ao cliente em R$ (custo real do modelo × 1,1) — backend-v2 CustomerCostService, desde 2026-09-24. */
    costBrl?: number;
    durationMs: number;
}

export interface SendMessageResult {
    sessionId: string;
    text: string;
    pending?: PendingConfirmation[];
    toolActivity?: ToolActivityEntry[];
    usage?: TurnUsage;
}

/** `email`/`senha` batem com `LoginDto`/`RegisterDto` do backend — `deviceLabel` só aparece em `GET /auth/sessions` do dono, nunca usado hoje pela TUI, mas já aceito pelo backend. */
export interface AuthOutcome {
    accessToken: string;
    /** Refresh token rotativo (`POST /auth/refresh`) — ausente em conta legada/backend antigo. Ver session-store.ts#saveSession. */
    refreshToken?: string;
}

async function authenticate(baseUrl: string, path: "login" | "register", body: Record<string, unknown>): Promise<AuthOutcome> {
    const response = await fetch(`${baseUrl}/auth/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, deviceLabel: "helena (TUI)" }),
    });
    const parsed = await parseOrThrow<{ accessToken: string; refreshToken?: string }>(response);
    return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
}

export function login(baseUrl: string, email: string, password: string): Promise<AuthOutcome> {
    return authenticate(baseUrl, "login", { email, password });
}

/** `password` mínimo 8 caracteres (`RegisterDto` no backend) — validado lá, a tela só repassa o erro se vier curto demais. */
export function register(baseUrl: string, email: string, password: string, displayName?: string): Promise<AuthOutcome> {
    return authenticate(baseUrl, "register", { email, password, ...(displayName ? { displayName } : {}) });
}

/**
 * `POST /auth/logout` — revoga a FAMÍLIA do refresh token apresentado (sessão inteira, não só o access token atual,
 * que continua válido até expirar naturalmente). Rota `@Public()` no backend: só o refresh token autoriza, sem
 * `Authorization`. Sessão legada (sem refresh token, ver `AuthOutcome`) não tem o que revogar — quem chama (ver
 * `ink/app.ts#logout`) já pula esta chamada nesse caso. Sempre 200 no backend mesmo se o token já não existir mais
 * (não revela sessão inválida) — não há corpo de erro relevante a interpretar, por isso não usa `parseOrThrow`.
 */
export async function logout(baseUrl: string, refreshToken: string): Promise<void> {
    await fetch(`${baseUrl}/auth/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
        signal: AbortSignal.timeout(5000),
    });
}

export interface SendMessageInput {
    text: string;
    sessionId?: string;
    cwd?: string;
    machineName?: string;
    /** Id do turno (gerado aqui) — volta nos eventos de progresso e liga o streaming do texto. */
    turnId?: string;
}

/**
 * POST que tolera backend ANTIGO sem `turnId` (2026-09-24): o ValidationPipe tem `forbidNonWhitelisted`, então um
 * backend de antes do streaming responde 400 "property turnId should not exist" — reenvia sem o campo (só perde o
 * streaming do texto). Nada foi executado no primeiro envio: a validação roda antes do controller.
 */
async function postWithTurnId(url: string, token: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const post = (payload: Record<string, unknown>) =>
        fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(payload), signal });
    const response = await post(body);
    if (response.status !== 400 || body.turnId === undefined) return response;
    if (!(await response.clone().text()).includes("turnId")) return response;
    const { turnId: _dropped, ...withoutTurnId } = body;
    return post(withoutTurnId);
}

export async function sendMessage(baseUrl: string, token: string, input: SendMessageInput, signal?: AbortSignal): Promise<SendMessageResult> {
    return parseOrThrow<SendMessageResult>(await postWithTurnId(`${baseUrl}/chat/messages`, token, { ...input }, signal));
}

export async function resolveInterrupt(baseUrl: string, token: string, sessionId: string, tool: string, ref: string | undefined, approved: boolean, reason?: string, remember?: boolean, signal?: AbortSignal, turnId?: string): Promise<SendMessageResult> {
    return parseOrThrow<SendMessageResult>(await postWithTurnId(`${baseUrl}/chat/sessions/${sessionId}/resolve`, token, { tool, ref, approved, reason, remember, turnId }, signal));
}

/**
 * Endpoints de `/config` no terminal — mesmo protocolo REST que o painel
 * fala (ver panel-app/src/app/core/{auth,profile}.service.ts). Autenticado
 * (JWT do login por email/senha, mesmo `token` do resto deste arquivo).
 * `authed` vem de `api/http.ts` (ver import no topo).
 */
export type UserRole = "admin" | "user" | "tester";

export interface CurrentUser {
    id: string;
    email: string;
    displayName?: string;
    role: UserRole;
    telemetryConsent: boolean;
    usageTelemetryConsent: boolean;
    autoApproveShell: boolean;
    allowProactiveMessages: boolean;
    whatsappOwnerNumber?: string;
    telegramOwnerId?: string;
    createdAt: string;
}

export function getMe(baseUrl: string, token: string): Promise<CurrentUser> {
    return authed(baseUrl, token, "GET", "/auth/me");
}

export function setTelemetryConsent(baseUrl: string, token: string, consent: boolean): Promise<{ telemetryConsent: boolean }> {
    return authed(baseUrl, token, "PATCH", "/auth/me/telemetry-consent", { consent });
}

export function setUsageTelemetryConsent(baseUrl: string, token: string, consent: boolean): Promise<{ usageTelemetryConsent: boolean }> {
    return authed(baseUrl, token, "PATCH", "/telemetry/usage-consent", { consent });
}

export function setAutoApproveShell(baseUrl: string, token: string, enabled: boolean): Promise<{ autoApproveShell: boolean }> {
    return authed(baseUrl, token, "PATCH", "/auth/me/auto-approve-shell", { enabled });
}

export function setProactiveMessages(baseUrl: string, token: string, enabled: boolean): Promise<{ allowProactiveMessages: boolean }> {
    return authed(baseUrl, token, "PATCH", "/auth/me/allow-proactive-messages", { enabled });
}

export interface ApiTokenSummary {
    id: string;
    label?: string;
    createdAt: string;
    lastUsedAt?: string | null;
}

export interface CreatedApiToken extends ApiTokenSummary {
    /** Só vem nesta resposta, uma vez — nunca mais recuperável depois. */
    token: string;
}

export function listApiTokens(baseUrl: string, token: string): Promise<ApiTokenSummary[]> {
    return authed(baseUrl, token, "GET", "/auth/api-tokens");
}

export function createApiToken(baseUrl: string, token: string, label?: string): Promise<CreatedApiToken> {
    return authed(baseUrl, token, "POST", "/auth/api-tokens", { label });
}

export function revokeApiToken(baseUrl: string, token: string, id: string): Promise<{ revoked: boolean }> {
    return authed(baseUrl, token, "DELETE", `/auth/api-tokens/${id}`);
}

/**
 * "Meu WhatsApp/Telegram é este número/id" — sem isso, mensagens do PRÓPRIO dono por esses canais seriam tratadas como
 * contato externo (ver `PATCH /auth/me/owner-identity` no backend-v2). O backend guarda só os dígitos.
 */
export function setOwnerIdentity(baseUrl: string, token: string, channel: "whatsapp" | "telegram", contactId: string): Promise<{ channel: string; contactId: string; whatsappOwnerNumber?: string; telegramOwnerId?: string }> {
    return authed(baseUrl, token, "PATCH", "/auth/me/owner-identity", { channel, contactId });
}
