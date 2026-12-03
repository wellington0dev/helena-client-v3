import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import os from "node:os";
import express from "express";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { EventHub, HubEvent } from "./event-hub.ts";
import { rotateLocalToken, tokensMatch } from "./local-token.ts";
import { payloadTooLarge, readBody, sendJson } from "./http-utils.ts";
import { HttpError, type SessionManager } from "./session-manager.ts";
import { redact } from "../telemetry.ts";
import { localDocuments, type LocalDocumentWorkspace } from "../local-documents/local-document-workspace.ts";

/** Versão do contrato `/v1`. A TUI recusa daemon com `apiVersion` maior que o que conhece. */
export const API_VERSION = 1;

export interface LocalApiOptions {
  port: number;
  /** Padrão: loopback. Qualquer outro valor é opt-in explícito (ex.: IP da VPN) e continua exigindo o token. */
  host?: string;
  version: string;
  localToken: string;
  session: SessionManager;
  hub: EventHub;
  /** Nome desta máquina, injetado como contexto advisório nos turnos de chat quando a TUI não manda. */
  machineName?: string;
  /** Ações sobre os canais (WhatsApp/Telegram). Ausente ⇒ as rotas de ação respondem 501. */
  channels?: ChannelsController;
  /** Config local central (`/v1/config`). */
  configApi?: ConfigApi;
  /** Estado da máquina/execução remota (`/v1/machine`). */
  machine?: () => unknown;
  /** Diagnóstico (`/v1/doctor`). */
  doctor?: () => Promise<unknown>;
  /** Built desktop renderer, served only when configured by the Electron app. */
  webRoot?: string;
  /** Document Workspace local. Ausente ⇒ lazy singleton (mesma instância das capabilities). */
  documents?: LocalDocumentWorkspace;
  /** Sinaliza ao `/health` que o shutdown começou (sonda do Electron deixa de reusar o daemon). */
  isShuttingDown?: () => boolean;
  /** Centro de notificações nativo (C03). Ausente ⇒ rotas respondem 501. */
  notifications?: NotificationsController;
  /** Runtime de automação local (C04). Ausente ⇒ rotas respondem 501. */
  automation?: AutomationController;
  /** Centro de controle local (C05). Somente leitura; ausente ⇒ 501. */
  executionStatus?: ExecutionStatusController;
  /** Retrato sanitizado do daemon para o desktop (C05). Ausente ⇒ 501. */
  desktopStatus?: () => unknown;
}

/** O centro de controle NUNCA altera o runtime: só lê o registro C02 e pede abort real. */
export interface ExecutionStatusController {
  snapshot(): { active: unknown[]; recent: unknown[] };
  cancel(correlationId: string): boolean;
}

/** O renderer nunca recebe tokens de aprovação: a aprovação acontece no daemon. */
export interface AutomationController {
  describe(): unknown;
  skills(): unknown[];
  refresh(): Promise<unknown[]>;
  policy(): unknown;
  history(limit?: number): unknown[];
  previews(): unknown[];
  run(request: unknown): Promise<{ ok: boolean; status: string; errorCode?: string }>;
  approve(previewId: string): Promise<{ ok: boolean; code?: string; reason?: string; result?: unknown }>;
  reject(previewId: string): boolean;
  /** C05: revoga um grant na política efetiva; a aprovação visual sozinha nunca altera a autorização. */
  revokeGrant?(grantId: string): { ok: boolean; code?: string };
}

/** O renderer nunca recebe tokens de ação: eles ficam no daemon e voltam só como rota autorizada. */
export interface NotificationsController {
  list(query: { limit?: number; offset?: number; unreadOnly?: boolean }): { items: unknown[]; total: number };
  unreadCount(): number;
  preferences(): unknown;
  patchPreferences(patch: Record<string, unknown>): { ok: boolean; preferences?: unknown; errors?: string[] };
  markRead(id: string): boolean;
  dismiss(id: string): boolean;
  open(token: string): { ok: boolean; route?: string; reason?: string };
  consumePendingRoute(): string | undefined;
  clear(): void;
}

export interface ChannelsController {
  info(): { telegramTokenSet: boolean };
  whatsapp: {
    start(): void | Promise<void>;
    stop(): Promise<void>;
    logout(): Promise<void>;
  };
  telegram: {
    start(): void | Promise<void>;
    stop(): Promise<void>;
    setToken(
      token: string,
    ): Promise<{ ok: true } | { ok: false; error: string }>;
  };
}

export interface ConfigApi {
  get(): unknown;
  patch(
    patch: Record<string, unknown>,
  ):
    | {
        ok: true;
        config: unknown;
        changed: string[];
        restartRequired: string[];
      }
    | { ok: false; errors: Record<string, string> };
}

const BEARER_PROTOCOL = "helena.bearer.";

function bearerFrom(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  return undefined;
}

/** WS de navegador não manda `Authorization`: aceita o token no subprotocolo (preferido) ou em `?token=`. */
function wsTokenFrom(req: IncomingMessage): string | undefined {
  const protocols = String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((p) => p.trim());
  const hit = protocols.find((p) => p.startsWith(BEARER_PROTOCOL));
  if (hit) return hit.slice(BEARER_PROTOCOL.length);
  const fromQuery = new URL(req.url ?? "/", "http://x").searchParams.get(
    "token",
  );
  return fromQuery ?? bearerFrom(req);
}

export function startLocalApi(options: LocalApiOptions): Server {
  const { session, hub } = options;
  const host = options.host ?? "127.0.0.1";
  const machineName = options.machineName ?? os.hostname();
  const tokenRef = { value: options.localToken }; // mutável: `POST /v1/local-token/rotate` troca sem reiniciar
  const documents = options.documents ?? localDocuments();

  function deny(
    res: ServerResponse,
    status: number,
    error: string,
    message: string,
  ): void {
    sendJson(res, status, { message, error, statusCode: status });
  }

  /** Devolve true se passou. Rejeita qualquer requisição com `Origin` (navegador: CSRF/DNS-rebinding). */
  function authorize(
    req: IncomingMessage,
    res: ServerResponse,
    token: string | undefined,
  ): boolean {
    if (req.headers.origin) {
      deny(
        res,
        403,
        "origin_forbidden",
        "Requisições de navegador não são aceitas.",
      );
      return false;
    }
    if (!tokensMatch(tokenRef.value, token)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="helena-local"');
      deny(res, 401, "unauthorized", "Token local ausente ou inválido.");
      return false;
    }
    return true;
  }

  async function handleSession(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<void> {
    const method = req.method ?? "GET";
    if (path === "/v1/session/status" && method === "GET")
      return sendJson(res, 200, { loggedIn: session.isLoggedIn() });
    if (
      (path === "/v1/session/login" || path === "/v1/session/register") &&
      method === "POST"
    ) {
      const body = await readJson(req, res, 20_000);
      if (!body) return;
      if (typeof body.email !== "string" || typeof body.password !== "string") {
        return deny(res, 400, "invalid_body", "Informe email e senha.");
      }
      try {
        const result = path.endsWith("/login")
          ? await session.login(body.email, body.password)
          : await session.register(
              body.email,
              body.password,
              typeof body.displayName === "string"
                ? body.displayName
                : undefined,
              body.registration && typeof body.registration === "object"
                ? body.registration as Record<string, unknown>
                : {},
            );
        return sendJson(res, 200, result);
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 502;
        return deny(
          res,
          status,
          "authentication_failed",
          error instanceof Error
            ? error.message
            : "Não foi possível autenticar.",
        );
      }
    }
    if (path === "/v1/session/logout" && method === "POST") {
      session.logout();
      return sendJson(res, 200, { ok: true });
    }
    return deny(res, 404, "not_found", "Rota de sessão desconhecida.");
  }

  async function readJson(
    req: IncomingMessage,
    res: ServerResponse,
    limit = 20_000,
  ): Promise<Record<string, unknown> | undefined> {
    const raw = await readBody(req, limit);
    if (raw === "too_large") {
      payloadTooLarge(req, res);
      return undefined;
    }
    try {
      const parsed = JSON.parse(
        raw.length === 0 ? "{}" : raw.toString("utf8"),
      ) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    } catch {
      // cai no 400 abaixo
    }
    deny(res, 400, "invalid_json", "Corpo não é um objeto JSON válido.");
    return undefined;
  }

  async function handleChannels(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<void> {
    const method = req.method ?? "GET";
    if (path === "/v1/channels" && method === "GET") {
      const state = (hub.snapshot().channels ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      return sendJson(res, 200, {
        whatsapp: state.whatsapp ?? { status: "disconnected" },
        telegram: {
          ...(state.telegram ?? { status: "disconnected" }),
          tokenSet: options.channels?.info().telegramTokenSet ?? false,
        },
        machineAgent: state.machineAgent ?? { status: "disconnected" },
      });
    }
    const controller = options.channels;
    if (!controller)
      return deny(
        res,
        501,
        "not_implemented",
        "Ações de canal indisponíveis neste daemon.",
      );
    const match = path.match(
      /^\/v1\/channels\/(whatsapp|telegram)\/(start|stop|logout)$/,
    );
    if (match && method === "POST") {
      const [, channel, action] = match;
      try {
        if (channel === "whatsapp") {
          if (action === "start") await controller.whatsapp.start();
          else if (action === "stop") await controller.whatsapp.stop();
          else await controller.whatsapp.logout();
        } else if (action === "start") await controller.telegram.start();
        else if (action === "stop") await controller.telegram.stop();
        else
          return deny(
            res,
            404,
            "not_found",
            "Telegram não tem logout — remova o token.",
          );
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return deny(
          res,
          500,
          "channel_error",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (
      path === "/v1/channels/telegram/token" &&
      (method === "PUT" || method === "DELETE")
    ) {
      if (method === "DELETE") {
        const removed = await controller.telegram.setToken("");
        return removed.ok
          ? sendJson(res, 200, { ok: true })
          : deny(res, 422, "invalid_token", removed.error);
      }
      const body = await readJson(req, res);
      if (!body) return;
      if (typeof body.token !== "string")
        return deny(res, 400, "invalid_body", "Informe { token }.");
      const result = await controller.telegram.setToken(body.token); // valida contra a API do Telegram antes de gravar (ver validateTelegramToken)
      return result.ok
        ? sendJson(res, 200, { ok: true })
        : deny(res, 422, "invalid_token", result.error); // nunca ecoa o token
    }
    return deny(res, 404, "not_found", "Rota de canal desconhecida.");
  }

  /** Automação local C04: todas as rotas exigem o token local (autorização antes de qualquer efeito). */
  async function handleAutomation(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<boolean> {
    const controller = options.automation;
    if (!controller) {
      deny(res, 501, "not_implemented", "Automação local indisponível.");
      return true;
    }
    const method = req.method ?? "GET";
    if (path === "/v1/automation/skills" && method === "GET") {
      await controller.refresh();
      return sendJson(res, 200, { skills: controller.skills() }), true;
    }
    if (path === "/v1/automation/capabilities" && method === "GET") {
      return sendJson(res, 200, controller.describe()), true;
    }
    if (path === "/v1/automation/policy" && method === "GET") {
      return sendJson(res, 200, controller.policy()), true;
    }
    if (path === "/v1/automation/history" && method === "GET") {
      const raw = Number(url.searchParams.get("limit") ?? 50);
      const limit = Number.isFinite(raw) ? raw : 50;
      return sendJson(res, 200, { items: controller.history(limit) }), true;
    }
    if (path === "/v1/automation/previews" && method === "GET") {
      return sendJson(res, 200, { items: controller.previews() }), true;
    }
    if (path === "/v1/automation/run" && method === "POST") {
      const body = await readJson(req, res);
      if (!body) return true;
      const result = await controller.run(body);
      return sendJson(res, result.ok ? 200 : result.status === "awaiting_approval" ? 202 : 422, result), true;
    }
    if (path === "/v1/automation/approve" && method === "POST") {
      const body = await readJson(req, res);
      if (!body) return true;
      const previewId = typeof body.previewId === "string" ? body.previewId : "";
      if (!/^[A-Za-z0-9_-]{10,128}$/.test(previewId))
        return deny(res, 400, "invalid_request", "previewId inválido."), true;
      const result = await controller.approve(previewId);
      if (!result.ok)
        return sendJson(res, 422, { ok: false, error: result.code ?? "approval_failed", message: result.reason ?? "Aprovação recusada." }), true;
      return sendJson(res, 200, result.result), true;
    }
    if (path === "/v1/automation/reject" && method === "POST") {
      const body = await readJson(req, res);
      if (!body) return true;
      const previewId = typeof body.previewId === "string" ? body.previewId : "";
      if (!/^[A-Za-z0-9_-]{10,128}$/.test(previewId))
        return deny(res, 400, "invalid_request", "previewId inválido."), true;
      return sendJson(res, 200, { ok: controller.reject(previewId) }), true;
    }
    const revoke = /^\/v1\/automation\/grants\/([^/]+)\/revoke$/.exec(path);
    if (revoke && method === "POST") {
      const grantId = decodeURIComponent(revoke[1] ?? "");
      if (grantId.length > 128 || grantId.includes("..") || grantId.includes("/") || !/^[A-Za-z0-9_.:@-]+$/.test(grantId)) {
        deny(res, 400, "invalid_request", "grantId inválido.");
        return true;
      }
      if (!controller.revokeGrant) {
        deny(res, 501, "not_implemented", "Revogação indisponível neste daemon.");
        return true;
      }
      const result = controller.revokeGrant(grantId);
      if (!result.ok) {
        deny(res, 409, result.code ?? "revoke_failed", "Não foi possível revogar esta autorização.");
        return true;
      }
      return sendJson(res, 200, { ok: true, grantId }), true;
    }
    return false;
  }

  /** C05: centro de controle e retrato do dispositivo. Nenhum segredo sai daqui. */
  async function handleDesktopControl(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<boolean> {
    if (path === "/v1/desktop/status" && req.method === "GET") {
      if (!options.desktopStatus) {
        deny(res, 501, "not_implemented", "Estado do dispositivo indisponível.");
        return true;
      }
      return sendJson(res, 200, options.desktopStatus()), true;
    }
    if (path === "/v1/executions" && req.method === "GET") {
      if (!options.executionStatus) {
        deny(res, 501, "not_implemented", "Centro de execuções indisponível.");
        return true;
      }
      return sendJson(res, 200, options.executionStatus.snapshot()), true;
    }
    const cancel = /^\/v1\/executions\/([^/]+)\/cancel$/.exec(path);
    if (cancel && req.method === "POST") {
      if (!options.executionStatus) {
        deny(res, 501, "not_implemented", "Centro de execuções indisponível.");
        return true;
      }
      const correlationId = decodeURIComponent(cancel[1] ?? "");
      if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(correlationId)) {
        deny(res, 400, "invalid_request", "Identificador de execução inválido.");
        return true;
      }
      const accepted = options.executionStatus.cancel(correlationId);
      // `accepted:false` NUNCA é apresentado como "cancelada": pode já ter terminado.
      return sendJson(res, accepted ? 200 : 409, {
        ok: accepted,
        correlationId,
        status: accepted ? "cancellation_requested" : "not_running",
      }), true;
    }
    return false;
  }

  async function handleMisc(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<boolean> {
    const method = req.method ?? "GET";
    if (path === "/v1/config" && method === "GET") {
      sendJson(res, 200, options.configApi?.get() ?? {});
      return true;
    }
    if (path === "/v1/config" && method === "PATCH") {
      if (!options.configApi) {
        deny(res, 501, "not_implemented", "Config indisponível.");
        return true;
      }
      const body = await readJson(req, res);
      if (!body) return true;
      const result = options.configApi.patch(body);
      if (!result.ok)
        sendJson(res, 422, {
          message: "Config inválida.",
          error: "invalid_config",
          statusCode: 422,
          errors: result.errors,
        });
      else
        sendJson(res, 200, {
          config: result.config,
          changed: result.changed,
          restartRequired: result.restartRequired,
        });
      return true;
    }
    if (path === "/v1/machine" && method === "GET") {
      sendJson(res, 200, options.machine?.() ?? { name: machineName });
      return true;
    }
    if (path === "/v1/doctor" && method === "GET") {
      sendJson(
        res,
        200,
        options.doctor ? await options.doctor() : { ok: true, checks: [] },
      );
      return true;
    }
    if (path === "/v1/local-token/rotate" && method === "POST") {
      // Única rota que devolve o token — a quem já provou ter o anterior. Derruba as conexões WS antigas.
      tokenRef.value = rotateLocalToken();
      sendJson(res, 200, { token: tokenRef.value });
      for (const client of wss.clients) client.terminate();
      return true;
    }
    return false;
  }

  /** Centro de notificações: mesmas regras de autorização local das demais rotas /v1. */
  async function handleNotifications(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<boolean> {
    const controller = options.notifications;
    if (!controller) {
      deny(res, 501, "not_implemented", "Central de notificações indisponível.");
      return true;
    }
    const method = req.method ?? "GET";
    if (path === "/v1/notifications" && method === "GET") {
      const rawLimit = Number(url.searchParams.get("limit") ?? 50);
      const rawOffset = Number(url.searchParams.get("offset") ?? 0);
      sendJson(res, 200, controller.list({
        limit: Number.isFinite(rawLimit) ? rawLimit : 50,
        offset: Number.isFinite(rawOffset) ? rawOffset : 0,
        unreadOnly: url.searchParams.get("unreadOnly") === "true",
      }));
      return true;
    }
    if (path === "/v1/notifications" && method === "DELETE") {
      controller.clear();
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (path === "/v1/notifications/unread-count" && method === "GET") {
      sendJson(res, 200, { count: controller.unreadCount() });
      return true;
    }
    if (path === "/v1/notifications/preferences" && method === "GET") {
      sendJson(res, 200, controller.preferences());
      return true;
    }
    if (path === "/v1/notifications/preferences" && method === "PATCH") {
      const body = await readJson(req, res);
      if (!body) return true;
      const result = controller.patchPreferences(body);
      if (!result.ok)
        sendJson(res, 422, { message: "Preferências inválidas.", error: "invalid_preferences", statusCode: 422, errors: result.errors ?? [] });
      else sendJson(res, 200, { ok: true, preferences: result.preferences });
      return true;
    }
    // Consumível apenas uma vez: usado pelo Electron quando a janela abre com o app fechado.
    if (path === "/v1/notifications/pending-route" && method === "GET") {
      sendJson(res, 200, { route: controller.consumePendingRoute() ?? null });
      return true;
    }
    const action = /^\/v1\/notifications\/([A-Za-z0-9_.:-]{1,128})\/(read|dismiss|open)$/.exec(path);
    if (action && method === "POST") {
      const [, id, verb] = action;
      if (verb === "read") {
        sendJson(res, 200, { ok: controller.markRead(id!) });
        return true;
      }
      if (verb === "dismiss") {
        sendJson(res, 200, { ok: controller.dismiss(id!) });
        return true;
      }
      const body = await readJson(req, res);
      if (!body) return true;
      const token = typeof body.token === "string" ? body.token : id!;
      const result = controller.open(token);
      sendJson(res, result.ok ? 200 : 403, result);
      return true;
    }
    deny(res, 404, "not_found", "Rota de notificação não encontrada.");
    return true;
  }

  /** Authenticated backend proxy for the Electron renderer; the user JWT never enters Chromium. */
  async function handleBackendProxy(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = req.method ?? "GET";
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      return deny(res, 405, "method_not_allowed", "Método não permitido.");
    }
    const backendPath = url.pathname.slice("/v1/backend".length);
    if (
      !backendPath.startsWith("/") ||
      backendPath.split("/").some((part) => part === "..")
    ) {
      return deny(res, 400, "invalid_path", "Caminho inválido.");
    }
    let body: Buffer | undefined;
    if (method !== "GET" && method !== "DELETE") {
      const raw = await readBody(req, 2_000_000);
      if (raw === "too_large") return payloadTooLarge(req, res);
      body = raw;
    }
    const headers = new Headers();
    const contentType = req.headers["content-type"];
    if (contentType) headers.set("Content-Type", contentType);
    const upstream = await session.authedFetch(`${backendPath}${url.search}`, {
      method,
      headers,
      // `new Uint8Array` normaliza Buffer<ArrayBufferLike> -> BodyInit aceito
      // pelo @types/node/undici que o docx traz aninhado (TS 7 do client).
      ...(body?.length ? { body: new Uint8Array(body) } : {}),
    });
    const upstreamType = upstream.headers.get("content-type");
    if (upstreamType) res.setHeader("Content-Type", upstreamType);
    res.statusCode = upstream.status;
    res.end(Buffer.from(await upstream.arrayBuffer()));
  }

  const app = express();
  app.disable("x-powered-by");
  if (options.webRoot)
    app.use(
      express.static(options.webRoot, {
        index: "index.html",
        fallthrough: true,
      }),
    );

  app.use((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;

      if (path === "/health" && req.method === "GET") {
        const shuttingDown = options.isShuttingDown?.() ?? false;
        return sendJson(res, shuttingDown ? 503 : 200, {
          status: shuttingDown ? "shutting_down" : "ok",
          version: options.version,
          apiVersion: API_VERSION,
          session: { loggedIn: session.isLoggedIn() },
          ...(shuttingDown && { shuttingDown: true }),
        });
      }
      /**
       * Download/prévia do Document Workspace local. Ficam ANTES do authorize()
       * porque um `<iframe>`/link do navegador não manda Bearer: a credencial é
       * o token opaco de 48 hex, rotacionado a cada revisão. Nunca aceitamos
       * JWT em URL e nunca devolvemos paths de filesystem.
       */
      if (path.startsWith("/v1/local-documents/") && req.method === "GET") {
        const match = /^\/v1\/local-documents\/([0-9a-f-]{36})\/(download|preview)$/.exec(path);
        if (!match) return deny(res, 400, "invalid_request", "Link de documento inválido.");
        const found = documents.byToken(match[1]!, url.searchParams.get("token") ?? "");
        if (!found) return deny(res, 404, "invalid_token", "Link de documento inválido ou expirado.");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'");
        if (match[2] === "download") {
          res.setHeader("Content-Type", found.identity.mimeType);
          res.setHeader(
            "Content-Disposition",
            `attachment; filename*=UTF-8''${encodeURIComponent(found.identity.filename)}`,
          );
          res.statusCode = 200;
          return res.end(found.bytes);
        }
        const preview = await documents.previewByToken(match[1]!, url.searchParams.get("token") ?? "");
        if (!preview) return deny(res, 404, "invalid_token", "Link de documento inválido ou expirado.");
        res.setHeader("Content-Type", preview.mimeType);
        res.statusCode = 200;
        return res.end(preview.bytes);
      }

      if (!authorize(req, res, bearerFrom(req))) return;

      if (path === "/v1/capabilities" && req.method === "GET") {
        return sendJson(res, 200, {
          express: true,
          backendProxy: true,
          electronRenderer: true,
          apiVersion: API_VERSION,
        });
      }
      if (path.startsWith("/v1/backend/"))
        return handleBackendProxy(req, res, url);
      if (path.startsWith("/v1/session/")) return handleSession(req, res, path);
      if (path === "/v1/channels" || path.startsWith("/v1/channels/"))
        return handleChannels(req, res, path);
      if (path.startsWith("/v1/notifications")) return handleNotifications(req, res, path, url);
      if (path.startsWith("/v1/automation/")) return handleAutomation(req, res, path, url);
      if (await handleDesktopControl(req, res, path)) return;
      if (await handleMisc(req, res, path)) return;
      // Rota LEGADA (CLI antigo): agora exige o token local.
      if (path === "/cli-session" && req.method === "POST") {
        const raw = await readBody(req, 10_000);
        try {
          const { accessToken } = JSON.parse(
            raw === "too_large" ? "{}" : raw.toString("utf8"),
          ) as { accessToken?: string };
          if (!accessToken) throw new Error("accessToken ausente.");
          session.adoptToken(accessToken);
          return sendJson(res, 200, { ok: true });
        } catch {
          return sendJson(res, 400, { ok: false });
        }
      }
      if (
        options.webRoot &&
        (req.method === "GET" || req.method === "HEAD") &&
        req.headers.accept?.includes("text/html")
      ) {
        return res.sendFile("index.html", { root: options.webRoot });
      }
      return deny(res, 404, "not_found", "Rota desconhecida.");
    })().catch((error) => {
      if (!res.headersSent)
        deny(
          res,
          500,
          "internal_error",
          // C06: erro 500 cru poderia devolver JID/token ao renderer via /v1/backend/*.
          redact(error instanceof Error ? error.message : "erro interno"),
        );
      else res.end();
    });
  });
  const server = createServer(app);

  // ---- WebSocket: /v1/events (novo) e /ws (legado: só o estado dos canais, formato antigo) ----
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) =>
      [...protocols].find((p) => p.startsWith(BEARER_PROTOCOL)) ?? false,
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const known = path === "/v1/events" || path === "/ws";
    const reject = (status: number, text: string) => {
      socket.write(
        `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      socket.destroy();
    };
    if (!known) return reject(404, "Not Found");
    if (req.headers.origin) return reject(403, "Forbidden");
    if (!tokensMatch(tokenRef.value, wsTokenFrom(req)))
      return reject(401, "Unauthorized");
    wss.handleUpgrade(req, socket, head, (ws) =>
      path === "/ws" ? attachLegacy(ws) : attachEvents(ws, req),
    );
  });

  function attachEvents(ws: WebSocket, req: IncomingMessage): void {
    const send = (o: unknown) =>
      ws.readyState === ws.OPEN && ws.send(JSON.stringify(o));
    send({
      type: "hello",
      data: { apiVersion: API_VERSION, version: options.version },
    });
    send({ type: "state", data: hub.snapshot() });
    const since = Number(
      new URL(req.url ?? "/", "http://x").searchParams.get("since") ?? 0,
    );
    if (since > 0)
      for (const event of hub.missed(since)) send({ ...event, replayed: true });
    const off = hub.subscribe((event: HubEvent) => send(event));
    ws.on("close", off);
    ws.on("error", off);
  }

  function attachLegacy(ws: WebSocket): void {
    const channels = () => hub.snapshot().channels;
    if (channels()) ws.send(JSON.stringify(channels()));
    const off = hub.subscribe((event) => {
      if (event.type === "state.channels" && ws.readyState === ws.OPEN)
        ws.send(JSON.stringify(event.data));
    });
    ws.on("close", off);
    ws.on("error", off);
  }

  server.on("close", () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  });

  // P0-4: sem este handler, EADDRINUSE/EACCES viravam exceção não tratada ou, pior,
  // uma janela Nova continuava achando que o daemon subiu. Falha explícita e código ≠ 0.
  server.on("error", (error: NodeJS.ErrnoException) => {
    const code = error.code ?? "UNKNOWN";
    console.error(`[api local] falha ao escutar em ${host}:${options.port}: ${code} — ${error.message}`);
    for (const client of wss.clients) client.terminate();
    wss.close();
    if (!process.env.HELENA_API_ERROR_NO_EXIT) process.exitCode = 1;
    if (!server.listening) server.close();
  });

  server.listen(options.port, host, () => {
    const address = server.address();
    const shown =
      typeof address === "object" && address ? address.port : options.port;
    console.log(
      `[api local] no ar em http://${host}:${shown} (apiVersion ${API_VERSION}; token local obrigatório)`,
    );
  });

  return server;
}
