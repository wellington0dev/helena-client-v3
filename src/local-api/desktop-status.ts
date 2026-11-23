import os from "node:os";
import type { ClientState, MachineAgentState } from "./status-bus.ts";
import type { OutboxHealth } from "../execution/execution-outbox.ts";
import { redact } from "../telemetry.ts";

/**
 * C05 — retrato sanitizado do Client para a central desktop.
 *
 * Regra de ouro: nada é inferido de "processo local está rodando".
 * `backend.connected` vem do estado real do `/ws/agent`; `confirmed` exige um
 * frame recebido. Nenhum JWT, ticket, credencial de dispositivo, token de ação
 * ou caminho de arquivo pessoal atravessa esta fronteira.
 */

export interface DesktopStatusDeps {
    version: string;
    startedAt: string;
    getState: () => ClientState;
    isLoggedIn: () => boolean;
    /** backend.configured retrata a configuração real, nunca um valor fixo. */
    backendConfigured: () => boolean;
    device: () => { deviceId?: string; hasCredential: boolean } | undefined;
    automation: () => {
        enabled: boolean;
        skills: number;
        readySkills: number;
        grants: number;
        enabledGrants: number;
        pendingApprovals: number;
    };
    executions: () => { active: number; recent: unknown[] };
    unreadNotifications: () => number;
    mcpEnabled: boolean;
    /** C06: saúde numérica e sanitizada da camada de confiabilidade (outbox/correlações). */
    reliability?: () => { outbox: OutboxHealth; trackedCorrelations: number; ackedCorrelations: number };
    sessionType?: () => "wayland" | "x11" | "unknown";
    notifier?: () => { available: boolean; reason?: string };
    platform?: NodeJS.Platform;
}

export interface DesktopStatus {
    generatedAt: string;
    daemon: { running: true; version: string; startedAt: string; pid: number };
    session: { loggedIn: boolean };
    device: {
        hasIdentity: boolean;
        paired: boolean;
        deviceId?: string;
        agentStatus: string;
        agentError?: string;
        lastCommunicationAt?: string;
    };
    backend: {
        configured: boolean;
        status: string;
        connected: boolean;
        /** Confirmação real: ao menos um frame do backend foi recebido nesta conexão. */
        confirmed: boolean;
    };
    automation: {
        enabled: boolean;
        skills: number;
        readySkills: number;
        grants: number;
        enabledGrants: number;
        pendingApprovals: number;
    };
    executions: { active: number; recent: unknown[] };
    notifications: { unread: number };
    /** C06: apenas contadores — nenhum payload, correlationId ou caminho de arquivo. */
    reliability?: { outbox: OutboxHealth; trackedCorrelations: number; ackedCorrelations: number };
    desktop: {
        platform: string;
        sessionType: "wayland" | "x11" | "unknown";
        notifier: { available: boolean; reason?: string };
    };
    services: {
        localApi: true;
        notifications: true;
        automation: true;
        mcp: boolean;
    };
}

function detectSessionType(): "wayland" | "x11" | "unknown" {
    if (process.env.WAYLAND_DISPLAY) return "wayland";
    if (process.env.XDG_SESSION_TYPE === "wayland") return "wayland";
    if (process.env.DISPLAY && process.env.XDG_SESSION_TYPE !== "wayland") return "x11";
    return "unknown";
}

function publicAgentError(agent: MachineAgentState): string | undefined {
    // C06: o status bus é curto, mas não é fonte confiável — erro de WS/HTTP pode ecoar
    // ticket, e-mail ou JID. Reduz antes de limitar o tamanho, nunca o contrário.
    if (typeof agent.error !== "string" || !agent.error.trim()) return undefined;
    return redact(agent.error).slice(0, 240);
}

export function buildDesktopStatus(deps: DesktopStatusDeps): DesktopStatus {
    const agent = deps.getState().machineAgent ?? { status: "disconnected" };
    const device = deps.device();
    const notifier = deps.notifier?.() ?? { available: false, reason: "unsupported_platform" };
    return {
        generatedAt: new Date().toISOString(),
        daemon: {
            running: true,
            version: deps.version,
            startedAt: deps.startedAt,
            pid: process.pid,
        },
        session: { loggedIn: deps.isLoggedIn() },
        device: {
            hasIdentity: Boolean(device?.deviceId),
            paired: Boolean(device?.hasCredential),
            // deviceId é identificador opaco local; NUNCA machineName, credential ou JWT.
            ...(device?.deviceId ? { deviceId: device.deviceId } : {}),
            agentStatus: agent.status,
            ...(publicAgentError(agent) ? { agentError: publicAgentError(agent) } : {}),
            ...(agent.lastMessageAt ? { lastCommunicationAt: agent.lastMessageAt } : {}),
        },
        backend: {
            configured: deps.backendConfigured(),
            status: agent.status,
            connected: agent.status === "connected",
            confirmed: agent.status === "connected" && Boolean(agent.lastMessageAt),
        },
        automation: deps.automation(),
        executions: deps.executions(),
        notifications: { unread: deps.unreadNotifications() },
        ...(deps.reliability ? { reliability: deps.reliability() } : {}),
        desktop: {
            platform: deps.platform ?? os.platform(),
            sessionType: deps.sessionType?.() ?? detectSessionType(),
            notifier,
        },
        services: {
            localApi: true,
            notifications: true,
            automation: true,
            mcp: deps.mcpEnabled,
        },
    };
}
