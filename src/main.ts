import os from "node:os";
import path from "node:path";
import { applyFileConfig, config } from "./config.ts";
import { loadFileConfig, patchFileConfig, publicView } from "./local-api/config-store.ts";
import { runDoctor } from "./local-api/doctor.ts";
import { hardenPermissions } from "./local-api/harden.ts";
import { configDir } from "./local-api/paths.ts";
import fs from "node:fs";
import { backendSessionFetch, configureBackendSession } from "./backend-session.ts";
import { createEventHub } from "./local-api/event-hub.ts";
import { loadOrCreateLocalToken } from "./local-api/local-token.ts";
import { startProgressUpstream } from "./local-api/progress-upstream.ts";
import { startLocalApi } from "./local-api/server.ts";
import { acquireInstanceLock, InstanceLockError, type InstanceLock } from "./local-api/instance-lock.ts";
import { createSessionManager } from "./local-api/session-manager.ts";
import { clearSession, loadSession, saveSession } from "./cli/session-store.ts";
import { getState, onStateChange } from "./local-api/status-bus.ts";
import { logoutWhatsapp, startWhatsapp, stopWhatsapp } from "./channels/whatsapp.ts";
import { startTelegram, stopTelegram, validateTelegramToken } from "./channels/telegram.ts";
import { getExecutionSnapshot, getReliabilitySnapshot, requestExecutionCancel, startMachineAgent, stopMachineAgent } from "./machine-agent.ts";
import { buildDesktopStatus } from "./local-api/desktop-status.ts";
import { revokeAutomationGrant } from "./local-api/revoke-grant.ts";
import { pairDeviceAfterLogin } from "./device-pairing.ts";
import { loadDeviceIdentity } from "./device-identity.ts";
import { LocalSkillsManager } from "./local-skills-management.ts";
import { startOutboundPoller } from "./outbound-poller.ts";
import { captureError, reportError } from "./telemetry.ts";
import { startMachineMetrics } from "./machine-metrics.ts";
import { startMcpServer, stopMcpServer } from "./mcp-server.ts";
import { externalChannelsDisabled } from "./local-api/lab-safety.ts";
import { accountIdFromJwt } from "./notifications/notification-account.ts";
import { loadActionSecret, createActionSigner } from "./notifications/notification-actions.ts";
import { createLinuxNotificationAdapter } from "./notifications/linux-notification-adapter.ts";
import { createNotificationService, type NotificationService } from "./notifications/notification-service.ts";
import { createNotificationStore } from "./notifications/notification-store.ts";
import { createPreferencesStore } from "./notifications/notification-preferences.ts";
import { createAutomationRuntime, type AutomationRuntime } from "./automation/automation-runtime.ts";
import { automationNotificationFromHistory } from "./automation/automation-notifications.ts";

/**
 * Entrypoint único do client/ — sobe o servidor local SEMPRE (mesmo sem
 * nenhum canal configurado ainda; expõe `/health`, `/cli-session` e o WS
 * `/ws` de status — ver `local-api/server.ts`), tenta os canais, registra
 * esta máquina como executora de comando (absorve o antigo `helena agent`
 * do cli/ — ver machine-agent.ts), e inicia o poller de saída (mensagens
 * que o backend-v2 precisa entregar por iniciativa própria — ver
 * outbound-poller.ts). Um processo só: os endpoints locais precisam ver o
 * estado de tudo isso, e o poller de saída depende dos canais já
 * estarem conectados pra entregar.
 *
 * O painel web (Angular) que rodava em cima deste mesmo servidor foi
 * DESABILITADO (2026-09-17) — a CLI (`helena`) é a interface principal
 * agora; ver `client/docs/local-server-api.md`.
 *
 * MCP Server (novo): se `CLIENT_MCP_SERVER=1` no .env, também sobe o
 * MCP server via stdio expondo capacidades locais de ARQUIVO (list/read/
 * search/grep/glob/write/preview) pra clientes MCP externos conectarem.
 * `shell`/`delete_file` foram removidos de propósito (2026-09-28) — ver
 * o comentário no topo de mcp-server.ts.
 */
// API local (`/v1`): o daemon é o hub — a TUI fala só com ele. Ver docs/local-api.md.
const hub = createEventHub({
  keepTypes: [
    "job_done", "session.expired",
    "notification.created", "notification.accepted", "notification.delivery",
    "notification.opened", "notification.read", "notification.dismissed",
  ],
});
hub.setState("channels", getState());
onStateChange((state) => hub.setState("channels", { ...state }));
let session: ReturnType<typeof createSessionManager>;
let clientRuntimeActive = false;
let pairingAbort: AbortController | undefined;
/** A solicitação de pareamento expira no servidor (10 min); sem retry a máquina só tentaria de novo no próximo boot/login. */
const PAIRING_RETRY_MS = 5 * 60_000;
let pairingRetryTimer: NodeJS.Timeout | undefined;
let shuttingDown = false;
let progressUpstream: ReturnType<typeof startProgressUpstream> | undefined;
/** C05: carimbo de boot do daemon — usado no retrato sanitizado, nunca inferido. */
const startedAt = new Date().toISOString();

/**
 * C03: o NotificationService vive no DAEMON — nunca no renderer. O adaptador Linux é o único
 * caminho para o notificador do SO (D-Bus/Destkop Notifications), com argv e `shell:false`.
 */
let accountId: string | undefined;
function refreshAccountId(): void {
  accountId = accountIdFromJwt(loadSession()?.accessToken);
}
refreshAccountId();
hub.subscribe((event) => {
  // `setSession` grava o JWT ANTES de publicar o estado — aqui o `sub` já é o vigente.
  if (event.type === "state.session") refreshAccountId();
});

const notificationStore = createNotificationStore();
const notificationPreferences = createPreferencesStore();
const linuxAdapter = process.platform === "linux" ? createLinuxNotificationAdapter() : undefined;
const notificationService: NotificationService = createNotificationService({
  hub,
  store: notificationStore,
  preferences: notificationPreferences,
  signer: createActionSigner(loadActionSecret()),
  sinks: linuxAdapter ? [linuxAdapter] : [],
  getAccountId: () => accountId,
});
notificationService.start();

/**
 * C04: uma única instância do runtime de automação para o dispatcher `/ws/agent`
 * e para as rotas locais autenticadas. Nenhum segundo loop/outbox/scheduler e
 * nenhuma credencial no renderer. A política é sempre a efetiva do proprietário.
 */
const localSkills = new LocalSkillsManager(path.join(configDir(), "skills"));
const automation: AutomationRuntime = createAutomationRuntime({
  getPolicy: () => config.automationPolicy,
  getAccountId: () => accountId,
  getDeviceId: () => loadDeviceIdentity()?.deviceId,
  localSkills,
  onHistory: (entry) => {
    // Somente operações iniciadas na UI local geram notificação no daemon;
    // as despachadas pelo backend já são correlacionadas por requestId lá.
    const event = automationNotificationFromHistory({
      entry,
      accountId: accountId ?? "",
      deviceId: loadDeviceIdentity()?.deviceId,
    });
    if (event) void notificationService.receive(event).catch((error) => captureError("automation:notification", "falha ao notificar", error));
  },
});
void automation.refresh().catch((error) => captureError("automation:refresh", "falha ao carregar skills", error));

// Cliques/fechamentos no notificador do SO voltam ao daemon; a rota só é aberta após HMAC válido.
const osMonitor = linuxAdapter?.available().ok
  ? linuxAdapter.monitor((signal) => notificationService.handleOsSignal(signal))
  : undefined;

/**
 * Ticket de 60 s (`POST /auth/ws-ticket`) para o handshake do `/ws/agent` sem dispositivo pareado.
 * O JWT de sessão de 24 h NUNCA aparece em querystring — nem aqui, nem na TUI, nem no upstream.
 */
async function getWsTicket(): Promise<string | undefined> {
    try {
        const response = await backendSessionFetch("/auth/ws-ticket", { method: "POST" });
        if (!response.ok) return undefined;
        const body = await response.json() as { ticket?: unknown };
        return typeof body.ticket === "string" && body.ticket.length > 0 ? body.ticket : undefined;
    } catch {
        return undefined;
    }
}

/**
 * C06: a conexão de progresso é de USUÁRIO — o ticket é emitido para a sessão corrente.
 * Uma troca de conta precisa fechar a socket antiga antes de abrir a nova; se a antiga
 * sobreviver, frames do dono anterior podem ser gravados na conta recém-logada.
 */
function restartProgressUpstream(): void {
    progressUpstream?.stop();
    progressUpstream = startProgressUpstream({
        backendUrl: config.backendUrl,
        hub,
        getTicket: getWsTicket,
        onNotification: (frame) => { void notificationService.fromBackend(frame); },
    });
}
function stopProgressUpstreamConnection(): void {
    progressUpstream?.stop();
    progressUpstream = undefined;
}

function startMachineConnection(): void {
    startMachineAgent({
        backendUrl: config.backendUrl,
        getAccessToken: () => session.getAccessToken(),
        localSkills,
        automation,
        onDeviceRevoked: () => { void beginDevicePairing(); },
        onExecutionTransition: (transition) => {
            // Operação local concluída/falha vira notificação real — sem `turnId` inventado.
            void notificationService.fromExecution(transition);
        },
        getWsTicket,
    });
}
function beginDevicePairing(): Promise<void> {
    if (!session?.isLoggedIn() || !session.hasRefreshSession()) return Promise.resolve();
    if (pairingRetryTimer) {
        clearTimeout(pairingRetryTimer);
        pairingRetryTimer = undefined;
    }
    if (pairingAbort && !pairingAbort.signal.aborted) return Promise.resolve();
    const controller = new AbortController();
    pairingAbort = controller;
    let paired = false;
    return pairDeviceAfterLogin({
        fetch: (path, init) => session.authedFetch(path, init),
        signal: controller.signal,
    }).then((result) => {
        if (result === "paired" && !controller.signal.aborted && session.isLoggedIn()) {
            paired = true;
            startMachineConnection();
        }
    }).catch(() => {
        if (!controller.signal.aborted) {
            console.warn("[device-pairing] Pareamento visual pendente; o Client seguirá sem skills remotas até autorização.");
        }
    }).finally(() => {
        if (pairingAbort === controller) pairingAbort = undefined;
        // Enquanto não há pareamento durável, a conexão usa o ticket de 60 s e a máquina
        // precisa de autorização no navegador. A janela expira; reagenda para não exigir
        // um novo boot/login.
        if (!paired && !controller.signal.aborted && session.isLoggedIn()) {
            pairingRetryTimer = setTimeout(() => { void beginDevicePairing(); }, PAIRING_RETRY_MS);
            pairingRetryTimer.unref?.();
        }
    });
}
function startClientRuntime(): void {
    if (clientRuntimeActive || !session?.isLoggedIn()) return;
    clientRuntimeActive = true;
    if (!externalChannelsDisabled()) {
        startWhatsapp();
        startTelegram();
    }
    startMachineConnection();
}
function stopClientRuntime(options: { stopChannels?: boolean; clearNotifications?: boolean; accountId?: string } = {}): void {
    pairingAbort?.abort();
    pairingAbort = undefined;
    if (pairingRetryTimer) {
        clearTimeout(pairingRetryTimer);
        pairingRetryTimer = undefined;
    }
    clientRuntimeActive = false;
    // Isolamento por conta: o histórico da conta anterior não sobrevive ao logout.
    // No shutdown comum o histórico permanece em disco para recuperação após reinício.
    if (options.clearNotifications) {
        // C06: o estado global já foi limpo pelo session manager; usar a conta explícita
        // evita limpar a conta errada (ou nenhuma) e deixar dados do dono anterior visíveis.
        notificationService.clear(options.accountId);
        refreshAccountId();
    }
    // No shutdown as etapas são separadas; aqui só cancelamos canais quando chamado pelo logout.
    if (options.stopChannels !== false) {
        void stopWhatsapp();
        void stopTelegram();
    }
    stopMachineAgent();
}
session = createSessionManager({
    backendUrl: () => config.backendUrl,
    store: { load: loadSession, save: saveSession, clear: clearSession },
    hub,
    onLogin: (_accessToken, auth) => {
        refreshAccountId();
        // C06: socket de progresso sempre pertence à sessão recém-autenticada.
        restartProgressUpstream();
        startClientRuntime();
        pairingAbort?.abort();
        pairingAbort = undefined;
        // Legacy JWT adoption has no refresh-backed user session and cannot provision a durable device identity.
        if (auth.hasRefreshToken) void beginDevicePairing();
    },
    onLogout: (previousAccount) => {
        // Fechar antes de limpar evita que um frame em voo seja atribuído à conta seguinte.
        stopProgressUpstreamConnection();
        stopClientRuntime({ clearNotifications: true, accountId: previousAccount });
    },
    deviceLabel: config.machineName || os.hostname(),
});
configureBackendSession((path, init) => session.authedFetch(path, init));
const version = (JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const secretPaths = [configDir(), path.resolve(config.whatsappAuthDir), path.resolve(config.whatsappLidPinsFile)];

// Config central e permissões de segredos locais.
const { fixed } = hardenPermissions(secretPaths);
if (fixed.length > 0) console.log(`[segurança] permissões endurecidas em ${fixed.length} item(ns) de segredo.`);

// P0-4: lock por PID ANTES de escutar. A sonda HTTP do Electron sozinha tem raça entre duas janelas.
let daemonLock: InstanceLock;
try {
    daemonLock = acquireInstanceLock();
} catch (error) {
    const detail = error instanceof InstanceLockError
        ? error.message
        : error instanceof Error ? error.message : String(error);
    if (process.versions.electron) {
        // O Electron importa este módulo com import() dinâmico. process.exit aqui
        // mataria a janela SEM aviso; lançar faz startBackend() cair no catch e
        // mostrar dialog.showErrorBox com o motivo real (P0-4).
        throw new Error(detail);
    }
    console.error(`[daemon] não foi possível iniciar: ${detail}`);
    process.exit(1);
}

const localApi = startLocalApi({
    port: config.localPort,
    host: config.localBind,
    version,
    localToken: loadOrCreateLocalToken(),
    session,
    hub,
    machineName: config.machineName || os.hostname(),
    channels: {
        info: () => ({ telegramTokenSet: Boolean(config.telegramBotToken) }),
        whatsapp: {
            start() {
                if (externalChannelsDisabled()) throw new Error("Canais externos desativados pelo modo de laboratório.");
                if (!session.isLoggedIn()) throw new Error("Faça login para conectar o WhatsApp.");
                startWhatsapp();
            },
            stop: stopWhatsapp,
            logout: logoutWhatsapp,
        },
        telegram: {
            start() {
                if (externalChannelsDisabled()) throw new Error("Canais externos desativados pelo modo de laboratório.");
                if (!session.isLoggedIn()) throw new Error("Faça login para conectar o Telegram.");
                startTelegram();
            },
            stop: stopTelegram,
            async setToken(token) {
                if (externalChannelsDisabled()) {
                    return { ok: false, error: "Canais externos desativados pelo modo de laboratório." };
                }
                if (token !== "") {
                    const checked = await validateTelegramToken(token);
                    if (!checked.ok) return { ok: false, error: checked.error };
                }
                const result = patchFileConfig({ telegramBotToken: token === "" ? null : token });
                if (!result.ok) return { ok: false, error: Object.values(result.errors).join("; ") };
                if (token === "") config.telegramBotToken = "";
                applyFileConfig();
                void stopTelegram().then(() => { if (session.isLoggedIn()) startTelegram(); });
                return { ok: true };
            },
        },
    },
    configApi: {
        get: () => ({ file: publicView(loadFileConfig()), effective: { backendUrl: config.backendUrl, machineName: config.machineName || os.hostname(), allowedDirs: config.allowedDirs, deniedPaths: config.deniedPaths, backgroundShellTimeoutMinutes: config.backgroundShellTimeoutMinutes, mediaMaxMb: config.mediaMaxMb } }),
        patch(patch) {
            const result = patchFileConfig(patch);
            if (!result.ok) return result;
            applyFileConfig();
            return { ok: true, config: publicView(result.config), changed: result.changed, restartRequired: result.restartRequired };
        },
    },
    machine: () => ({ name: config.machineName || os.hostname(), hostname: os.hostname(), platform: process.platform, agent: hub.snapshot().channels ? (hub.snapshot().channels as { machineAgent?: unknown }).machineAgent : undefined }),
    doctor: () => runDoctor({ backendUrl: config.backendUrl, session, hub, secretPaths, listenHost: config.localBind, version }),
    isShuttingDown: () => shuttingDown,
    automation: { ...automation, revokeGrant: revokeAutomationGrant },
    executionStatus: {
        snapshot: () => {
            const snapshot = getExecutionSnapshot();
            // `active`/`recent` já vêm do registro C02 real; só limitamos o histórico exposto.
            return { active: snapshot.active, recent: snapshot.recent.slice(-50) };
        },
        cancel: (correlationId) => requestExecutionCancel(correlationId),
    },
    desktopStatus: () => buildDesktopStatus({
        version,
        startedAt,
        getState,
        isLoggedIn: () => session.isLoggedIn(),
        backendConfigured: () => Boolean(config.backendUrl),
        device: () => {
            const identity = loadDeviceIdentity();
            return identity ? { deviceId: identity.deviceId, hasCredential: Boolean(identity.credential) } : undefined;
        },
        automation: () => {
            const policy = config.automationPolicy;
            const skills = automation.skills();
            return {
                enabled: Boolean(policy?.enabled),
                skills: skills.length,
                readySkills: skills.filter((skill) => skill.status === "ready").length,
                grants: policy?.grants?.length ?? 0,
                enabledGrants: policy?.grants?.filter((grant) => grant.enabled).length ?? 0,
                pendingApprovals: automation.previews().length,
            };
        },
        executions: () => {
            const snapshot = getExecutionSnapshot();
            return { active: snapshot.active.length, recent: snapshot.recent.slice(-20) };
        },
        unreadNotifications: () => notificationService.unreadCount(),
        mcpEnabled: config.mcpServerEnabled,
        reliability: getReliabilitySnapshot,
        notifier: () => {
            const availability = linuxAdapter?.available();
            return {
                available: Boolean(availability?.ok),
                ...(availability?.reason ? { reason: availability.reason } : {}),
            };
        },
    }),
    notifications: {
        list: (query) => notificationService.page(query),
        unreadCount: () => notificationService.unreadCount(),
        preferences: () => notificationPreferences.get(accountId ?? ""),
        patchPreferences(patch) {
            if (!accountId) return { ok: false, errors: ["no_account"] };
            // Apenas as chaves conhecidas — nenhum campo livre chega ao store.
            const allowed: {
                enabled?: Record<string, boolean>;
                osEnabled?: Record<string, boolean>;
                retentionDays?: number;
                maxItems?: number;
            } = {};
            for (const key of ["enabled", "osEnabled"] as const) {
                const value = patch[key];
                if (value && typeof value === "object" && !Array.isArray(value)) {
                    const filtered: Record<string, boolean> = {};
                    for (const [category, enabled] of Object.entries(value)) {
                        if (typeof enabled === "boolean") filtered[category] = enabled;
                    }
                    allowed[key] = filtered;
                }
            }
            if (typeof patch.retentionDays === "number") allowed.retentionDays = patch.retentionDays;
            if (typeof patch.maxItems === "number") allowed.maxItems = patch.maxItems;
            return notificationPreferences.patch(accountId, allowed);
        },
        markRead: (id) => notificationService.markRead(id),
        dismiss: (id) => notificationService.dismiss(id),
        open: (token) => notificationService.open(token),
        consumePendingRoute: () => notificationService.consumePendingRoute(),
        clear: () => notificationService.clear(),
    },
});
restartProgressUpstream();
void session.getAccessToken().then((accessToken) => {
    if (!accessToken) return;
    startClientRuntime();
    if (session.hasRefreshSession()) void beginDevicePairing();
});
startOutboundPoller(() => session.isLoggedIn());
startMachineMetrics();

// MCP Server opcional (via env var)
if (config.mcpServerEnabled) {
    startMcpServer().catch((err) => captureError("mcp-server", "falha ao iniciar", err));
}

/**
 * Único ponto de captura de erro NÃO tratado do processo inteiro (ver
 * telemetry.ts) — cobre qualquer coisa que escapou de um catch específico
 * em qualquer canal/módulo, sem precisar espalhar reportError em cada
 * arquivo. Nunca chama process.exit aqui: um WhatsApp/Telegram flakiness
 * já teria seu próprio catch; isto é só a rede de segurança final.
 */
process.on("uncaughtException", (err) => reportError(err, "client:uncaughtException"));
process.on("unhandledRejection", (reason) => reportError(reason, "client:unhandledRejection"));

/**
 * `systemctl restart` (rodado pelo update.sh a cada atualização) manda
 * SIGTERM — sem este handler, o Node mata o processo na hora, podendo
 * interromper uma gravação de credencial do WhatsApp no meio (ver
 * stopWhatsapp em channels/whatsapp.ts) e deixar a sessão desvinculada.
 * Timeout de segurança: nunca deixa o shutdown travar pra sempre se algo
 * demorar mais que isso.
 */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * Ordem importa: (1) parar de aceitar conexão, (2) cancelar execuções em voo e o upstream,
 * (3) encerrar canais com prazo, (4) MCP, (5) liberar lock e sair. Cada etapa é isolada:
 * uma falha em uma não impede as seguintes. O prazo é safety-net, nunca prova de que o
 * processo terminou — o abort real vem do `AbortController` no `local-shell.ts`.
 */
let shutdownStarted = false;
async function shutdown(): Promise<void> {
    if (shutdownStarted) return;
    shutdownStarted = true;
    shuttingDown = true;
    const hardTimeout = setTimeout(() => {
        console.error("[main] shutdown excedeu o prazo; encerrando com código 1.");
        daemonLock.release();
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    hardTimeout.unref();

    // 1) Fecha listener e WS do hub; `/health` passa a 503 para a sonda do Electron.
    await new Promise<void>((resolve) => {
        try {
            localApi.close(() => resolve());
        } catch {
            resolve();
        }
    });

    // 2) Cancela execuções locais (inclui abort de processos filhos) e o WS de progresso.
    stopClientRuntime({ stopChannels: false });
    progressUpstream?.stop();
    progressUpstream = undefined;
    osMonitor?.stop();
    notificationService.stop();

    // 3) Canais com prazo próprio — falha de um não impede o outro.
    await Promise.allSettled([
        stopWhatsapp(),
        stopTelegram(),
    ]);

    // 4) MCP e lock.
    await stopMcpServer().catch((error) => captureError("main", "falha ao encerrar MCP", error, "warn"));
    daemonLock.release();
    clearTimeout(hardTimeout);
    process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
