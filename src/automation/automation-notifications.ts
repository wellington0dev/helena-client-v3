import { dedupeKeyFor, type NotificationEvent } from "../notifications/notification-contracts.ts";
import type { AutomationActionKind, AutomationHistoryEntry } from "./automation-contracts.ts";

const ACTION_LABELS: Record<AutomationActionKind, string> = {
    "files.list": "Listagem de arquivos",
    "files.search": "Busca de arquivos",
    "files.duplicates": "Busca de duplicatas",
    "files.inventory": "Inventário de arquivos",
    "files.mkdir": "Criação de pasta",
    "files.copy": "Cópia de arquivos",
    "files.move": "Movimentação de arquivos",
    "files.rename": "Renomeação de arquivos",
    "files.organize": "Organização de arquivos",
    "files.delete": "Exclusão de arquivos",
    "documents.create": "Criação de documento",
    "documents.report": "Geração de relatório",
    "documents.edit": "Edição de documento",
    "documents.export": "Exportação de documento",
    "documents.inspect": "Inspeção de documento",
    "documents.list": "Listagem de documentos",
    "shell.run": "Comando nomeado",
    "desktop.apps": "Consulta de aplicativos",
    "desktop.processes": "Consulta de processos",
    "desktop.windows": "Consulta de janelas",
    "desktop.open_app": "Abertura de aplicativo",
    "desktop.open_file": "Abertura de arquivo",
    "workflow.run": "Fluxo de automação",
};

/**
 * Ponte C04 → C03: converte uma transição REAL do engine em evento canônico de
 * notificação. Nenhum ID é inventado aqui: `executionId` vem do engine e
 * `activityId`/`correlationId` são o mesmo identificador quando não há requestId
 * do backend. Apenas execuções iniciadas localmente (`origin: manual`) geram
 * notificação no daemon — execuções despachadas pelo backend já têm atividade e
 * notificação próprias, correlacionadas por `requestId`/`activityId`.
 */

const TERMINAL_TEXT: Partial<Record<AutomationHistoryEntry["status"], { severity: NotificationEvent["severity"]; title: string; verb: string }>> = {
    awaiting_approval: { severity: "info", title: "Aprovação de automação", verb: "aguarda sua aprovação" },
    completed: { severity: "success", title: "Automação concluída", verb: "foi concluída" },
    failed: { severity: "warning", title: "Automação falhou", verb: "falhou" },
    cancelled: { severity: "info", title: "Automação cancelada", verb: "foi cancelada" },
    rejected: { severity: "info", title: "Automação recusada", verb: "foi recusada" },
};

export function automationNotificationFromHistory(input: {
    entry: AutomationHistoryEntry;
    accountId: string;
    deviceId?: string;
}): NotificationEvent | undefined {
    const { entry, accountId, deviceId } = input;
    if (entry.origin !== "manual") return undefined;
    const descriptor = TERMINAL_TEXT[entry.status];
    if (!descriptor) return undefined;

    const occurredAt = entry.finishedAt ?? entry.startedAt;
    const notificationId = `${entry.executionId}:${entry.status}`;
    const label = ACTION_LABELS[entry.actionKind] ?? "Automação local";
    const backendRequestId = entry.correlation?.requestId;
    const activityId = backendRequestId ?? entry.executionId;

    return {
        id: notificationId,
        dedupeKey: dedupeKeyFor({
            source: "local",
            type: `automation.${entry.status}`,
            notificationId,
            occurredAt,
        }),
        type: `automation.${entry.status}`,
        severity: descriptor.severity,
        title: descriptor.title,
        // Resumo sanitizado pelo engine; nenhum path, argumento ou saída bruta.
        body: `${label} ${descriptor.verb}.`,
        accountId,
        route: "/automations",
        occurredAt,
        source: "local",
        ...(deviceId && { deviceId }),
        sensitive: false,
        category: entry.status === "awaiting_approval" ? "approval" : "automation",
        icon: "automation",
        urgency: entry.status === "failed" ? "critical" : "normal",
        correlationId: entry.executionId,
        correlation: {
            executionId: entry.executionId,
            activityId,
            ...(backendRequestId && { jobId: backendRequestId }),
        },
    };
}
