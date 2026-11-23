import { randomUUID } from "node:crypto";
import React from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import TextInput from "./text-input.ts";
import { Loader } from "./loader.ts";
import { applyMention, findMentionToken, listProjectFiles, matchFiles } from "./file-mentions.ts";
import { readGitBranch } from "./git-branch.ts";
import { appendInputHistory, loadInputHistory, newerEntry, NOT_NAVIGATING, olderEntry, type HistoryNav } from "./input-history.ts";
import { connectLocalWs } from "./local-ws-client.ts";
import { statusBarParts } from "./status-bar.ts";
import type { ClientState } from "../../local-api/status-bus.ts";
import { loadCliPrefs, saveCliPrefs } from "./cli-prefs.ts";
import { SettingsModal, type SettingsTarget } from "./settings-modal.ts";
import { CommandPaletteModal } from "./command-palette.ts";
import { PermissionsScreen } from "./permissions-screen.ts";
import { stripMouse, useMouse, type MouseEvent } from "./mouse.ts";
import { getBillingBalance } from "../api/billing.ts";
import { getSessionHistory, listSessionSummaries, type SessionSummary } from "../api/sessions.ts";
import { getUsageMessages } from "../api/usage.ts";
import { formatWhen, historyEntriesToItems, sessionLabel, SessionsScreen } from "./sessions-screen.ts";
import { measurePermissionDialog, PermissionDialog, type PermissionDecision } from "./permission-dialog.ts";
import { truncateToWidth } from "./worktree.ts";
import { logout as logoutApi, resolveInterrupt, sendMessage, UnauthorizedError, type PendingConfirmation, type SendMessageResult } from "../backend.ts";
import { loadSession } from "../session-store.ts";
import { findCommand, matchCommands, type Command, type CommandContext, type Screen } from "./commands.ts";
import { ConfigScreen } from "./config-screen.ts";
import { ChannelsScreen } from "./channels-screen.ts";
import { ContactsScreen } from "./contacts-screen.ts";
import { McpScreen } from "./mcp-screen.ts";
import { BillingScreen } from "./billing-screen.ts";
import { LimitsScreen } from "./limits-screen.ts";
import { ContactRulesScreen } from "./contact-rules-screen.ts";
import { UsageScreen } from "./usage-screen.ts";
import { TelemetryScreen } from "./telemetry-screen.ts";
import { config } from "../../config.ts";
import { formatToolCall, formatToolResult } from "./format-tool-call.ts";
import { spendingLines, type SpendingInfo } from "./sidebar-spending.ts";
import { historyItem, noticeItem, toolCallItem, toolResultItem, type HistoryItem } from "./history-item.ts";
import { connectProgress, requestWsTicket, type ChatProgressEvent, type AgentPlan, type PlanStep } from "./progress-client.ts";
import { composeFormAnswer, composeSelectAnswer, findLatestAnswerable, measureFormAnswer, measureSelectAnswer } from "./interactive-answer.ts";
import { Form } from "./form.ts";
import { SelectMenu, type SelectMenuItem } from "./select-menu.ts";

/** `SelectMenu<T>` é genérico — `React.createElement` não infere `T` sozinho fora de JSX, então instanciamos explicitamente pro caso de uso daqui (índice da opção escolhida). */
const OptionSelectMenu = SelectMenu as (props: { items: SelectMenuItem<number>[]; onSelect: (value: number) => void; onCancel?: () => void }) => React.ReactElement;
import { renderDraftAnsi, renderMarkdownAnsi } from "./render-markdown.ts";
import { countWrappedLines, fitLines, measureDraftBubble, measureHistoryItem, pageDown, pageUp, scrollByLines, thinkingSnippet } from "./viewport.ts";
import { Banner } from "./banner.ts";
import { bg, c, theme, panel, MESSAGE_PADDING_X, MESSAGE_PADDING_Y, SPACE } from "./theme.ts";

/**
 * Comandos por barra — padrão opencode/Hermes Agent CLI: tudo dentro do
 * MESMO TUI (sem abrir processo/tela nova), `/comando` intercepta o
 * composer antes de virar mensagem de chat. `screen` troca a ÁREA
 * PRINCIPAL (histórico some, a tela assume o lugar) — Esc dentro da tela
 * sempre volta pro chat. Primeira tela: `/config` (preferências que hoje
 * só existiam no painel — telemetria, auto-approve shell, mensagem
 * proativa, tokens de API). Mais telas (Projects/Contatos/Integrações/
 * Canais/Cobrança/Uso) chegam depois, mesma arquitetura. Comandos e o
 * texto de `/help` vêm do registro único em `commands.ts` — ver lá.
 *
 * Fullscreen de verdade (alt-screen, ver chat.ts) — SEM scrollback: o que
 * a gente manda renderizar além de `rows` do terminal simplesmente SOME,
 * não fica acessível rolando o terminal depois (ao contrário do modo
 * normal de antes). Por isso o histórico não usa mais `<Static>` (que
 * imprime tudo permanentemente, sem limite) — cada render recalcula
 * quantas mensagens CABEM (`viewport.ts#fitToViewport`) e só desenha
 * essa janela. `HistoryItem`/construtores moraram pra `history-item.ts`
 * pra `viewport.ts` poder tipar sem import circular (mesmo motivo do
 * `Screen` ter saído pra `commands.ts`).
 */
export type { HistoryItem } from "./history-item.ts";

/** `ink`/`ink-spinner` só publicam `.js` sem JSX — client/ roda `.ts` DIRETO com `node` (sem build, ver bin/helena.js), e o type-stripping nativo do Node não faz transform de JSX. `React.createElement` evita precisar de bundler só pra isto. */
const h = React.createElement;

export type SessionOutcome = { type: "exit" } | { type: "relogin"; history: HistoryItem[]; sessionId?: string };

export interface AppProps {
    backendUrl: string;
    token: string;
    invocationCwd: string;
    machineName: string;
    initialHistory?: HistoryItem[];
    initialSessionId?: string;
    onDone: (outcome: SessionOutcome) => void;
}

function HistoryLine({ item }: { item: HistoryItem }): React.ReactElement {
    if (item.role === "tool_call") {
        return h(Box, null, h(Text, { color: theme.textMuted }, "● ", formatToolCall(item.name, item.input)));
    }
    if (item.role === "tool_result") {
        return h(Box, { flexDirection: "column", marginBottom: SPACE.tight, paddingLeft: SPACE.loose }, h(Text, { color: theme.textMuted }, "⎿ ", formatToolResult(item.name, item.output)));
    }
    // Avisos e mensagens são CAIXAS de fundo colorido (sem bordas) — ver theme.ts. measureHistoryItem (viewport.ts)
    // mede com os mesmos MESSAGE_PADDING_*; mudou o layout aqui, muda lá.
    const box = (background: string, paddingY = MESSAGE_PADDING_Y): { marginBottom: number; backgroundColor: string; paddingX: number; paddingY: number } => ({
        marginBottom: SPACE.tight,
        backgroundColor: background,
        paddingX: MESSAGE_PADDING_X,
        paddingY,
    });
    if (item.role === "notice") {
        return h(Box, { marginBottom: SPACE.tight }, h(Banner, { tone: item.tone, text: item.text }));
    }
    if (item.role === "user") {
        // Inline de propósito (rótulo + texto na MESMA linha, quebrando como um parágrafo só se precisar).
        return h(Box, box(bg.user), h(Text, null, c.primary.bold("Você:"), " ", item.text));
    }
    // Helena: também inline (rótulo + resposta na mesma linha; o markdown segue quebrando em várias linhas normalmente).
    return h(Box, box(bg.helena), h(Text, null, c.accent.bold("Helena:"), " ", renderMarkdownAnsi(item.text)));
}

/**
 * Resposta "ainda carregando" (2026-09-24) — no lugar da antiga linha de status embaixo do input: uma bolha da Helena
 * no fim do histórico, com o texto que já chegou em stream (`text_delta`) e o spinner dizendo o que ela está fazendo.
 * `measureDraftBubble` (viewport.ts) mede com os mesmos paddings; mudou aqui, muda lá.
 */
function DraftBubble({ draft, status, thinking, width }: { draft: string; status: string; thinking: string; width: number }): React.ReactElement {
    // Enquanto não há texto, as últimas linhas do raciocínio (reasoning_delta) aparecem embaixo do spinner — some quando a resposta começa.
    const snippet = draft ? [] : thinkingSnippet(thinking, width - 2 * MESSAGE_PADDING_X);
    return h(
        Box,
        { flexDirection: "column", marginBottom: SPACE.tight, backgroundColor: bg.helena, paddingX: MESSAGE_PADDING_X, paddingY: MESSAGE_PADDING_Y },
        draft ? h(Text, null, c.accent.bold("Helena:"), " ", renderDraftAnsi(draft)) : null,
        h(Loader, { text: status }),
        ...snippet.map((line, i) => h(Text, { key: i, color: theme.textMuted, italic: true, wrap: "truncate" }, line)),
    );
}

/** Painel visual do plano do agent (create_plan / update_plan_step) — mostra título, descrição e steps com status. */
function PlanPanel({ plan }: { plan: AgentPlan | null }): React.ReactElement | null {
    if (!plan) return null;

    const statusColor = plan.status === "active" ? theme.primary : plan.status === "completed" ? theme.success : theme.textMuted;
    const statusLabel = plan.status === "active" ? "● ATIVO" : plan.status === "completed" ? "✓ CONCLUÍDO" : "⊘ ARQUIVADO";

    return h(
        Box,
        { flexDirection: "column", marginBottom: SPACE.tight, ...panel("border") },
        h(Box, { gap: SPACE.tight },
            h(Text, { color: theme.accent, bold: true }, `Plano: ${plan.title}`),
            h(Text, { color: statusColor, bold: true }, statusLabel),
        ),
        h(Text, { color: theme.textMuted }, plan.description),
        h(Text, null, " "),
        ...plan.steps.map((step, i) => {
            const stepIcon = step.status === "completed" ? "✓"
                : step.status === "in_progress" ? "▶"
                : step.status === "failed" ? "✗"
                : step.status === "cancelled" ? "⊘"
                : "○";
            const stepColor = step.status === "completed" ? theme.success
                : step.status === "in_progress" ? theme.primary
                : step.status === "failed" ? theme.danger
                : step.status === "cancelled" ? theme.warning
                : theme.textMuted;
            const indent = "  ";
            return h(
                Box,
                { key: step.id, flexDirection: "column", marginBottom: i === plan.steps.length - 1 ? 0 : 1 },
                h(Text, { color: stepColor }, `${indent}${stepIcon} ${step.title}`),
                ...(step.description ? [h(Text, { color: theme.textMuted }, `${indent}  ${step.description}`)] : []),
                ...(step.error ? [h(Text, { color: theme.danger }, `${indent}  Erro: ${step.error}`)] : []),
            );
        }),
    );
}

/** Espelha em LINHAS o que `PlanPanel` desenha — pra reservar orçamento certo pro histórico. */
function measurePlanPanel(plan: AgentPlan | null, columns: number): number {
    if (!plan) return 0;
    const inner = columns - 2;
    let total = 1; // marginBottom
    total += 2; // borda round
    total += countWrappedLines(`Plano: ${plan.title}`, inner);
    total += countWrappedLines(plan.description, inner);
    total += 1; // espaço
    for (const step of plan.steps) {
        total += countWrappedLines(`${step.title}`, inner);
        if (step.description) total += countWrappedLines(step.description, inner);
        if (step.error) total += countWrappedLines(`Erro: ${step.error}`, inner);
    }
    return total;
}

const DEFAULT_COMPOSER_PLACEHOLDER = "Escreva sua mensagem...";

function Composer(props: { value: string; onChange: (v: string) => void; onSubmit: (v: string) => void; disabled: boolean; resetKey: number; placeholder?: string }): React.ReactElement {
    return h(
        Box,
        // Caixa em volta do input: borda (1 col cada lado) + paddingX 1 => 4 colunas e 2 linhas
        // a mais que o composer sem caixa — measureComposer abaixo desconta as duas coisas.
        { ...panel("border") },
        // marginRight em vez de `gap`: com texto longo (quebrando) o gap sumia e o "❯" colava na 1ª letra.
        h(Box, { flexShrink: 0, marginRight: SPACE.tight }, h(Text, { color: theme.success, bold: true }, "❯")),
        // `key: resetKey` força o TextInput a REMONTAR quando o Tab do menu de
        // comandos preenche `value` programaticamente — sem isto, o cursor
        // interno do TextInput (só se ajusta ao digitar, ver seu
        // useEffect) fica parado na posição de ANTES do completar, no meio
        // da palavra (ex: complete pra "/cobranca " mas cursor fica logo
        // depois de "/co") — daí a próxima tecla digitada quebraria a
        // palavra ao meio em vez de continuar no fim. Remontar reinicia o
        // cursor pro fim do valor novo, único jeito de resetar esse estado
        // interno sem prop pra isso.
        h(TextInput, { key: props.resetKey, value: props.value, onChange: props.onChange, onSubmit: props.onSubmit, placeholder: props.placeholder ?? DEFAULT_COMPOSER_PLACEHOLDER, focus: !props.disabled }),
    );
}

/**
 * Texto útil = colunas - 4 (borda + padding da caixa) - 3 ("❯" + gap + margem de segurança); +2 linhas de
 * borda. `placeholder` PRECISA ser o MESMO texto passado pro `Composer` renderizado (ver liveRegion mais
 * abaixo) — nunca dois valores diferentes, senão a altura medida diverge da altura real desenhada.
 */
function measureComposer(value: string, columns: number, placeholder: string = DEFAULT_COMPOSER_PLACEHOLDER): number {
    return countWrappedLines(value.length > 0 ? value : placeholder, columns - 7) + 2;
}

/**
 * Sugestões de `/comando` embaixo do composer — só some em duas situações
 * (pedido explícito): apagar a "/" ou digitar algo que já não casa com
 * NENHUM comando (deixa a mensagem virar texto normal/erro de comando
 * desconhecido, igual antes). Sem Esc pra fechar de propósito. Navegação
 * por seta é só conveniência: como a lista já filtra a cada tecla, digitar
 * até sobrar 1 opção e dar Enter sempre funciona mesmo se `\x1b[A/B`
 * chegar fragmentado no pty (mesma lição de select-menu.ts) — Tab/Enter
 * são 1 byte só, não têm essa classe de problema.
 */
function CommandMenu(props: { commands: Command[]; activeIndex: number }): React.ReactElement {
    return h(
        Box,
        { flexDirection: "column", ...panel("raised") },
        ...props.commands.map((cmd, i) => {
            const active = i === props.activeIndex;
            const names = `/${cmd.name}`;
            const pointer = active ? c.primary("❯ ") : "  ";
            const label = active ? c.primary.bold(names) : names;
            return h(Text, { key: cmd.name }, pointer, label, "  ", c.muted(cmd.description));
        }),
        h(Text, { color: theme.textMuted }, "↑↓ navegar · Tab completar · Enter executar"),
    );
}

function measureCommandMenu(commands: Command[], columns: number): number {
    if (commands.length === 0) return 0;
    const inner = columns - 2;
    let total = 2 + 1; // borda (topo+base) + linha de dica
    for (const cmd of commands) {
        const names = `/${cmd.name}`;
        total += countWrappedLines(`${names}  ${cmd.description}`, inner);
    }
    return total;
}

/** Sugestões de `@arquivo` embaixo do composer — mesmo desenho do CommandMenu; cada linha é truncada pra nunca quebrar (altura = 2 + n + 1, ver measureMentionMenu). */
function MentionMenu(props: { files: string[]; activeIndex: number; columns: number }): React.ReactElement {
    const width = Math.max(4, props.columns - 8);
    return h(
        Box,
        { flexDirection: "column", ...panel("raised") },
        ...props.files.map((file, i) =>
            i === props.activeIndex ? h(Text, { key: file, color: theme.primary, bold: true }, `❯ ${truncateToWidth(file, width)}`) : h(Text, { key: file }, `  ${truncateToWidth(file, width)}`),
        ),
        h(Text, { color: theme.textMuted }, "↑↓ navegar · Tab/Enter completar"),
    );
}

function measureMentionMenu(files: string[]): number {
    return files.length === 0 ? 0 : 2 + files.length + 1;
}

/** Rodapé de 1 linha (máquina · branch · pasta · tokens · sessão) + alertas à direita. Ver status-bar.ts. */
function StatusBar(props: { info: Parameters<typeof statusBarParts>[0]; width: number }): React.ReactElement {
    // Fundo `panel` (mais escuro que o chat) com 1 coluna de respiro de cada lado — sem linha separando.
    const { main, alert } = statusBarParts(props.info, props.width - 2);
    return h(Box, { justifyContent: "space-between", width: props.width, backgroundColor: bg.panel, paddingX: SPACE.tight }, h(Text, { color: theme.textMuted, wrap: "truncate" }, main), alert ? h(Text, { color: theme.warning, wrap: "truncate" }, alert) : null);
}

function shortPath(cwd: string): string {
    const home = process.env.HOME ?? "";
    return home && cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
}

/** Largura TOTAL da sidebar (inclui a borda direita). Some sozinha em terminal estreito — ver MIN_COLUMNS_FOR_SIDEBAR. */
const SIDEBAR_WIDTH = 30;
const MIN_COLUMNS_FOR_SIDEBAR = 100;

/** Linhas fixas antes da lista clicável: título(0) + path(1) + linha em branco(2) + "+ Nova sessão"(3). */
const SIDEBAR_NEW_SESSION_ROW = 3;
const SIDEBAR_SESSIONS_START_ROW = 4;

/** "prévia da mensagem · hoje 14:32", cortando só a prévia (o horário nunca é cortado — é o que ajuda a diferenciar duas conversas com prévia parecida). */
function sidebarSessionLine(session: SessionSummary, width: number): string {
    const when = formatWhen(session.updatedAt);
    const suffix = when ? ` · ${when}` : "";
    return truncateToWidth(sessionLabel(session), Math.max(1, width - suffix.length)) + suffix;
}

/**
 * Sidebar de sessões à esquerda (`/sidebar` esconde/mostra) — substitui a árvore de arquivos (2026-09-22, pedido do
 * dono: "remover a tree, deixar só path, lista de sessões selecionáveis e criar nova sessão", clicável por mouse em
 * vez de teclado pra não disputar ↑↓ com a navegação de histórico do composer). Altura fixa e cada linha truncada
 * (nunca quebra) — mesma restrição de layout que a árvore antiga já tinha.
 */
/** Linhas por "clique" da roda do mouse (padrão da maioria dos terminais/editores). */
const WHEEL_LINES = 3;

function Sidebar({
    cwd,
    sessions,
    activeSessionId,
    height,
    interactive,
    onSelectSession,
    onNewSession,
    onOpenAllSessions,
    onWheel,
    spending,
}: {
    cwd: string;
    sessions: SessionSummary[];
    activeSessionId?: string;
    height: number;
    /** `false` enquanto um modal (ex: configurações) cobre a sidebar — ela continua visível por baixo, mas clique não deve fazer nada (ver comentário no App sobre `screen === "settings"`). */
    interactive: boolean;
    onSelectSession: (session: SessionSummary) => void;
    onNewSession: () => void;
    onOpenAllSessions: () => void;
    /**
     * Roda do mouse em cima do CHAT (à direita da sidebar). O rastreamento de mouse que a sidebar liga pros cliques
     * também captura a roda — sem repassar, o terminal não rola nada (tela alternativa não tem scrollback) e as
     * mensagens antigas ficavam inalcançáveis pelo mouse. Negativo = subir.
     */
    onWheel: (delta: number) => void;
    /** Bloco "Gastos" embaixo das sessões (créditos, custo por mensagem, histórico) — ver sidebar-spending.ts. */
    spending: SpendingInfo;
}): React.ReactElement {
    const contentWidth = SIDEBAR_WIDTH - 3; // paddingX 1 (esq/dir) + 1 de folga
    // Altura fixa dividida: sessões em cima, "Gastos" embaixo (~45%, sem roubar as 2 primeiras linhas de sessão).
    // 1 linha em branco separa os dois — contada aqui pra nunca estourar `height`.
    const spendingRows = Math.max(0, Math.min(Math.floor(height * 0.45), height - SIDEBAR_SESSIONS_START_ROW - 3));
    const sessionRows = Math.max(0, height - SIDEBAR_SESSIONS_START_ROW - (spendingRows > 0 ? spendingRows + 1 : 0));
    const spendingBlock = spendingLines(spending, contentWidth, spendingRows);
    const overflow = sessions.length > sessionRows;
    const visibleCount = overflow ? Math.max(0, sessionRows - 1) : sessions.length;
    const visible = sessions.slice(0, visibleCount);
    const home = process.env.HOME ?? "";
    const shownPath = home && cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;

    useMouse((event: MouseEvent) => {
        if (event.type === "wheelUp" || event.type === "wheelDown") {
            if (event.x >= SIDEBAR_WIDTH) onWheel(event.type === "wheelUp" ? -WHEEL_LINES : WHEEL_LINES);
            return;
        }
        if (event.type !== "press" || event.button !== "left" || event.x >= SIDEBAR_WIDTH) return;
        if (event.y === SIDEBAR_NEW_SESSION_ROW) onNewSession();
        else if (overflow && event.y === SIDEBAR_SESSIONS_START_ROW + visibleCount) onOpenAllSessions();
        else {
            const index = event.y - SIDEBAR_SESSIONS_START_ROW;
            if (index >= 0 && index < visible.length) onSelectSession(visible[index]!);
        }
    }, interactive);

    return h(
        Box,
        { flexDirection: "column", width: SIDEBAR_WIDTH, height, backgroundColor: bg.panel, paddingX: SPACE.tight },
        h(Text, { color: theme.primary, bold: true, wrap: "truncate" }, "Sessões"),
        h(Text, { color: theme.textMuted, wrap: "truncate-start" }, shownPath),
        h(Text, null, " "),
        h(Text, { color: theme.success, wrap: "truncate" }, truncateToWidth("+ Nova sessão", contentWidth)),
        ...(visible.length > 0
            ? visible.map((session) =>
                  h(
                      Text,
                      { key: session.id, wrap: "truncate", color: session.id === activeSessionId ? theme.primary : undefined, bold: session.id === activeSessionId },
                      sidebarSessionLine(session, contentWidth),
                  ),
              )
            : [h(Text, { key: "empty", color: theme.textMuted }, "(nenhuma conversa)")]),
        overflow ? h(Text, { key: "overflow", color: theme.textMuted, wrap: "truncate" }, truncateToWidth(`… +${sessions.length - visibleCount} conversas`, contentWidth)) : null,
        // Empurra "Gastos" pro rodapé da sidebar, qualquer que seja a quantidade de sessões.
        spendingBlock.length > 0 ? h(Box, { key: "spacer", flexGrow: 1 }) : null,
        ...spendingBlock.map((line, i) =>
            h(
                Text,
                { key: `spend-${i}`, wrap: "truncate", bold: line.tone === "title", color: line.tone === "title" ? theme.primary : line.tone === "warning" ? theme.warning : line.tone === "muted" ? theme.textMuted : undefined },
                line.text,
            ),
        ),
    );
}

/** Dica de rolagem — SEMPRE 1 linha reservada (vazia quando não há o que rolar), pra não criar um ciclo (altura do chrome dependendo de canScrollUp/Down, que só existem DEPOIS de já ter orçado a altura do chrome). */
function scrollHintText(canScrollUp: boolean, canScrollDown: boolean, wheel: boolean): string {
    // A roda só funciona com a sidebar visível (é ela que liga o rastreamento de mouse) — só promete o que existe.
    const how = wheel ? "roda do mouse ou " : "";
    if (canScrollUp && canScrollDown) return `↑↓ ${how}PageUp/PageDown · mais antigas / mais novas`;
    if (canScrollUp) return `↑ ${how}PageUp pra ver mensagens mais antigas`;
    if (canScrollDown) return `↓ ${how}PageDown pra voltar pras mensagens mais novas`;
    return "";
}

export function App(props: AppProps): React.ReactElement {
    const { backendUrl, invocationCwd, machineName, onDone } = props;
    const [token] = React.useState(props.token);
    const [history, setHistory] = React.useState<HistoryItem[]>(props.initialHistory ?? []);
    const [sessionId, setSessionId] = React.useState<string | undefined>(props.initialSessionId);
    const [inputValue, setInputValue] = React.useState("");
    const [sending, setSending] = React.useState(false);
    const [statusLine, setStatusLine] = React.useState("Helena está pensando...");
    // Texto da resposta chegando em stream (só do turno `turnIdRef` — ver evento text_delta); some quando a resposta final chega.
    const [draft, setDraft] = React.useState("");
    const [thinking, setThinking] = React.useState("");
    const turnIdRef = React.useRef<string | undefined>(undefined);
    const [pending, setPending] = React.useState<PendingConfirmation | undefined>(undefined);
    // "Modo resposta" (docs/formato-interativo-chat.md) — SelectMenu/Form montados no lugar do composer pra
    // responder um <select>/<form> da ÚLTIMA mensagem da Helena. Nunca persiste — qualquer mudança no
    // histórico fecha o modo (ver useEffect logo abaixo de `latestAnswerable`).
    const [answering, setAnswering] = React.useState(false);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [activePlan, setActivePlan] = React.useState<AgentPlan | null>(null);
    const [screen, setScreen] = React.useState<Screen>("chat");
    // Tela aberta a partir do menu de configurações volta pra ele ao apertar Esc (e não pro chat).
    const [returnTo, setReturnTo] = React.useState<Screen>("chat");
    function leaveScreen(): void {
        setScreen(returnTo);
        setReturnTo("chat");
    }
    function openFromSettings(target: SettingsTarget): void {
        setReturnTo("settings");
        setScreen(({ tokens: "config", permissions: "permissions", usage: "usage", billing: "billing", limits: "limits", rules: "rules", contacts: "contacts", mcp: "mcp", channels: "channels", sessions: "sessions", "telemetry-logs": "telemetry" } as const)[target]);
    }
    const [commandMenuIndex, setCommandMenuIndex] = React.useState(0);
    // Paleta de comandos (Ctrl+P) — modal sobre o chat, mesmo padrão do menu de configurações (`screen === "settings"`
    // abaixo), mas SEM entrar no state machine de `Screen`: ela só existe em cima de "chat" (nunca substitui uma
    // tela cheia), então um boolean à parte evita todo o vaivém de `returnTo`/`leaveScreen` que aquele mecanismo
    // precisa pra saber pra onde voltar.
    const [paletteOpen, setPaletteOpen] = React.useState(false);
    // Incrementado só quando o Tab preenche o composer programaticamente —
    // vira `key` do TextInput (ver Composer) pra forçar o cursor pro fim.
    const [composerResetKey, setComposerResetKey] = React.useState(0);
    // `null` = grudado na mensagem mais nova (padrão). Um NÚMERO é a
    // LINHA ABSOLUTA onde a janela termina (ver viewport.ts#fitLines) — fica PARADO
    // mesmo que `history` cresça por trás (mensagem chegando em segundo
    // plano enquanto o usuário lê algo antigo não pode empurrar a tela).
    const [scrollAnchor, setScrollAnchor] = React.useState<number | null>(null);

    // Fullscreen de verdade (ver chat.ts) — `rows-1` de propósito: escrever
    // na última célula da última linha faz vários terminais rolarem uma
    // linha sozinhos (auto-margin), brigando com o apaga-e-redesenha do Ink.
    const { columns, rows } = useWindowSize();
    const usableRows = Math.max(1, rows - 1);

    // Sidebar de sessões (`/sidebar`). `mainColumns` é a largura REAL do chat — toda medição de altura
    // abaixo usa ela, não `columns`, senão o histórico estoura as linhas (ver viewport.ts).
    const [sidebarOpen, setSidebarOpen] = React.useState(() => loadCliPrefs().sidebar ?? true);
    function changeSidebar(on: boolean): void {
        setSidebarOpen(on);
        saveCliPrefs({ sidebar: on }); // lembra entre sessões do helena (só desta máquina)
    }
    // O menu de configurações é um modal SOBRE o chat — o layout de trás (inclusive a sidebar) não muda enquanto ele está aberto, mas fica INTERATIVA só em "chat" (ver prop `interactive` do Sidebar) — clique não deve atravessar o modal.
    const sidebarVisible = sidebarOpen && (screen === "chat" || screen === "settings") && columns >= MIN_COLUMNS_FOR_SIDEBAR;
    // A paleta só abre em cima de "chat" (ver useInput do Ctrl+P) — não precisa entrar na condição acima, ela já vale.
    const mainColumns = sidebarVisible ? columns - SIDEBAR_WIDTH : columns;
    const [sidebarSessions, setSidebarSessions] = React.useState<SessionSummary[]>([]);
    // Relê ao começar/terminar cada turno (pode ter mudado a prévia/horário desta própria conversa) e a cada 5 s
    // enquanto visível (outra sessão pode ter avançado enquanto esta fica ociosa); só troca o estado se a lista
    // mudou — sem re-render à toa. Falha de rede não derruba o chat (mesma tolerância que a árvore antiga tinha pra
    // erro de leitura de disco) — a sidebar só fica com a última lista boa.
    React.useEffect(() => {
        if (!sidebarVisible) return;
        let cancelled = false;
        const refresh = (): void => {
            listSessionSummaries(backendUrl, token, 20)
                .then((next) => {
                    if (cancelled) return;
                    setSidebarSessions((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
                })
                .catch((err: unknown) => {
                    if (err instanceof UnauthorizedError) onUnauthorized();
                });
        };
        refresh();
        const timer = setInterval(refresh, 5000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [sending, sidebarVisible, backendUrl, token]);

    // Gastos (sidebar, bloco "Gastos"): saldo em créditos + histórico de custos por mensagem desta sessão. Relido ao começar/
    // terminar cada turno e ao trocar de sessão; falha de rede só mantém o último valor bom (nunca derruba o chat).
    const [spending, setSpending] = React.useState<SpendingInfo>({ messages: [] });
    React.useEffect(() => {
        if (!sidebarVisible) return;
        let cancelled = false;
        Promise.all([getBillingBalance(backendUrl, token), getUsageMessages(backendUrl, token, { sessionId, limit: 40 })])
            .then(([balance, usage]) => {
                if (cancelled) return;
                setSpending((prev) => ({
                    balanceBrl: balance.creditBrl,
                    lastCostBrl: usage.messages[0]?.costBrl ?? prev.lastCostBrl,
                    sessionCostBrl: sessionId ? usage.sessionCostBrl : null,
                    todayCostBrl: usage.todayCostBrl,
                    messages: sessionId ? usage.messages : [],
                }));
            })
            .catch((err: unknown) => {
                if (err instanceof UnauthorizedError) onUnauthorized();
            });
        return () => {
            cancelled = true;
        };
    }, [sending, sessionId, sidebarVisible, backendUrl, token]);

    // Barra de status: branch e estado dos canais (WS do daemon local). Tokens/custo ficam na sidebar.
    const [branch, setBranch] = React.useState(() => readGitBranch(props.invocationCwd));
    const [clientState, setClientState] = React.useState<ClientState | undefined>(undefined);
    React.useEffect(() => {
        const refresh = (): void => setBranch(readGitBranch(props.invocationCwd));
        const timer = setInterval(refresh, 5000);
        return () => clearInterval(timer);
    }, [props.invocationCwd]);
    React.useEffect(() => connectLocalWs(config.localPort, (state) => setClientState({ ...state })), []);

    // Esc / Ctrl+C: `abortRef` cancela o `fetch` do turno em andamento (o cliente PARA DE ESPERAR — o servidor pode
    // terminar o turno sozinho, ver `orphanTurnRef`). Ctrl+C sai só na 2ª vez em 2 s.
    const abortRef = React.useRef<AbortController | undefined>(undefined);
    const orphanTurnRef = React.useRef(false);
    const orphanWarnedRef = React.useRef(false);
    const lastCtrlCRef = React.useRef(0);
    const [exitHint, setExitHint] = React.useState(false);

    // Histórico do input (↑/↓): persistido em disco; `navRef` diz se estamos navegando (e o rascunho a restaurar).
    const inputHistoryRef = React.useRef<string[] | undefined>(undefined);
    if (inputHistoryRef.current === undefined) inputHistoryRef.current = loadInputHistory();
    const navRef = React.useRef<HistoryNav>(NOT_NAVIGATING);
    /** Digitou de verdade (não foi ↑/↓): sai do modo navegação. */
    function handleInputChange(value: string): void {
        navRef.current = NOT_NAVIGATING;
        setInputValue(stripMouse(value)); // sequência de mouse solta (toque rápido) nunca entra na mensagem
    }

    // O menu só some em DUAS situações, de propósito (pedido explícito):
    // apagar a "/" (inputValue para de começar com "/") ou digitar algo que
    // não casa mais com NENHUM comando (matchCommands fica vazio — inclusive
    // espaço + texto depois de um nome já completo, já que nenhum prefixo
    // bate com "config " sobrando). Nada de Esc, nada de cortar no espaço
    // manualmente — é só "ainda casa com algo?".
    const commandQuery = screen === "chat" && !sending && !pending && !paletteOpen && inputValue.startsWith("/") ? inputValue.slice(1) : undefined;
    const filteredCommands = commandQuery !== undefined ? matchCommands(commandQuery) : [];
    const showCommandMenu = filteredCommands.length > 0;

    // Autocomplete de `@arquivo`: só no chat, fora de turno/confirmação e sem competir com o menu de `/comando`.
    const mentionToken = screen === "chat" && !sending && !pending && !paletteOpen && !showCommandMenu ? findMentionToken(inputValue) : undefined;
    const fileIndexRef = React.useRef<{ files: string[]; at: number } | undefined>(undefined);
    const mentionMatches = React.useMemo(() => {
        if (mentionToken === undefined) return [];
        const now = Date.now();
        if (!fileIndexRef.current || now - fileIndexRef.current.at > 10_000) fileIndexRef.current = { files: listProjectFiles(props.invocationCwd), at: now };
        return matchFiles(fileIndexRef.current.files, mentionToken.query, 6);
    }, [mentionToken?.query, mentionToken !== undefined, props.invocationCwd]);
    const showMentionMenu = mentionMatches.length > 0;

    // Bloco interativo respondível da ÚLTIMA mensagem da Helena (docs/formato-interativo-chat.md) — `null`
    // quando não há um, ou quando o que tem passa da v1 do cliente (multi-seleção, form com mais de um botão
    // ou select aninhado, ver interactive-answer.ts). Qualquer mudança no histórico fecha o modo resposta —
    // mais simples e mais seguro que tentar rastrear "é o MESMO bloco de antes".
    const latestAnswerable = React.useMemo(() => findLatestAnswerable(history), [history]);
    React.useEffect(() => {
        setAnswering(false);
    }, [history.length]);
    useInput(
        (_input, key) => {
            if (!key.tab || !latestAnswerable) return;
            // Botão avulso não tem "escolha" nenhuma — Tab já manda a resposta direto, sem passar por modo resposta.
            if (latestAnswerable.kind === "button") {
                handleSubmit(latestAnswerable.block.text);
                return;
            }
            setAnswering(true);
        },
        { isActive: screen === "chat" && !sending && !pending && !paletteOpen && !showCommandMenu && !showMentionMenu && !answering && latestAnswerable !== null },
    );

    const [mentionIndex, setMentionIndex] = React.useState(0);
    React.useEffect(() => {
        setMentionIndex(0);
    }, [mentionToken?.query]);
    function completeMention(): void {
        const file = mentionMatches[mentionIndex];
        if (!mentionToken || !file) return;
        setInputValue(applyMention(inputValue, mentionToken, file));
        setComposerResetKey((k) => k + 1);
    }

    // Reseta a seleção a cada mudança no prefixo — inclusive apagando
    // ("/co" -> "/c") — pra nunca deixar o índice apontando pra fora da
    // lista filtrada nova.
    React.useEffect(() => {
        setCommandMenuIndex(0);
    }, [commandQuery]);

    // Orçamento de linhas pro histórico = tela útil MENOS tudo o mais que
    // aparece embaixo dele (painel do plano, erro, composer/status/
    // confirmação, menu de comando, dica de rolagem). Superestimar aqui é
    // seguro (sobra uma linha em branco); subestimar faz o conteúdo
    // estourar `rows` e o buffer alternativo ROLAR — sem scrollback, isso
    // é conteúdo perdido de vez (ver viewport.ts).
    // Dica no placeholder do composer quando há bloco respondível e o modo resposta ainda não foi aberto —
    // measureComposer PRECISA receber o mesmo texto (ver comentário na função).
    const composerPlaceholder = latestAnswerable && !answering ? "Escreva, ou Tab pra responder as opções acima..." : undefined;
    // Enquanto a Helena responde, o input continua no lugar (desativado) — o "carregando" virou a bolha DraftBubble.
    const liveRegionRows = pending
        ? measurePermissionDialog(pending, mainColumns)
        : answering && latestAnswerable?.kind === "select"
          ? measureSelectAnswer(latestAnswerable.block, mainColumns)
          : answering && latestAnswerable?.kind === "form"
            ? measureFormAnswer(latestAnswerable.block, mainColumns)
            : measureComposer(inputValue, mainColumns, composerPlaceholder);
    const chromeRows =
        measurePlanPanel(activePlan, mainColumns) +
        (error ? countWrappedLines(`[erro] ${error}`, mainColumns) : 0) +
        liveRegionRows +
        (showCommandMenu ? measureCommandMenu(filteredCommands, mainColumns) : 0) +
        (showMentionMenu ? measureMentionMenu(mentionMatches) : 0) +
        1 + // dica de rolagem, sempre reservada
        1; // barra de status, sempre 1 linha
    const availableHistoryRows = Math.max(1, usableRows - chromeRows);

    const historyHeights = React.useMemo(() => history.map((item) => measureHistoryItem(item, mainColumns)), [history, mainColumns]);
    const showDraft = sending && !pending;
    const draftHeight = React.useMemo(() => measureDraftBubble(draft, statusLine, mainColumns, thinking), [draft, statusLine, mainColumns, thinking]);
    const view = fitLines(showDraft ? [...historyHeights, draftHeight] : historyHeights, availableHistoryRows, scrollAnchor);
    const { canScrollUp, canScrollDown } = view;

    // Refs pra ler o valor ATUAL de dentro do callback do WS (que só é
    // registrado uma vez no efeito abaixo) sem precisar reconectar o
    // WebSocket toda vez que `history`/`sessionId` mudam.
    const historyRef = React.useRef(history);
    historyRef.current = history;
    const sessionIdRef = React.useRef(sessionId);
    sessionIdRef.current = sessionId;
    const sendingRef = React.useRef(sending);
    sendingRef.current = sending;


    React.useEffect(() => {
        const hub = connectProgress(backendUrl, () => requestWsTicket(backendUrl, token));
        const unsubscribe = hub.subscribe((event: ChatProgressEvent) => {
            // tool_call/turn_start/tool_stream só fazem sentido DENTRO de um turno que ESTE
            // cliente disparou (senão vira ruído de um turno de outra sessão/
            // dispositivo) — mas job_done é trabalho em SEGUNDO PLANO
            // (shell background),
            // nunca ligado a "sending" daqui: têm que aparecer mesmo sem o
            // dono ter acabado de mandar mensagem nenhuma.
            // Evento com turnId de OUTRO turno (painel web ao mesmo tempo, turno abandonado com Ctrl+C) nunca mexe nesta tela.
            if ("turnId" in event && event.turnId && event.turnId !== turnIdRef.current) return;
            if (event.type === "reasoning_delta") {
                if (!sendingRef.current) return;
                setThinking((prev) => prev + event.text);
            } else if (event.type === "text_delta") {
                if (!sendingRef.current) return;
                setDraft((prev) => prev + event.text);
                setStatusLine("Helena está escrevendo...");
            } else if (event.type === "tool_call") {
                if (!sendingRef.current) return;
                // Texto antes de uma ferramenta é "vou fazer X" — a resposta de verdade vem depois; recomeça o rascunho.
                setDraft("");
                setThinking("");
                // Vira uma entrada PERMANENTE do histórico na hora (padrão Claude Code) — antes só
                // sobrescrevia a linha de status, que sumia sem deixar rastro assim que o turno acabava.
                setHistory((prev) => [...prev, toolCallItem(event.tool, event.input)]);
                setStatusLine("Helena está trabalhando...");
            } else if (event.type === "tool_stream") {
                if (!sendingRef.current) return;
                // Streaming output from shell command — show latest chunk in status
                const chunk = event.stdoutChunk ?? event.stderrChunk;
                if (chunk) {
                    const lines = chunk.trim().split("\n");
                    const lastLine = lines[lines.length - 1] || "";
                    setStatusLine(`⎿  ${lastLine.slice(0, 120)}${lastLine.length > 120 ? "…" : ""}`);
                }
            } else if (event.type === "turn_end" || event.type === "turn_error") {
                if (orphanTurnRef.current && !sendingRef.current) {
                    orphanTurnRef.current = false;
                    setHistory((prev) => [...prev, noticeItem("O turno interrompido terminou no servidor (a resposta ficou salva na sessão dele). Pode continuar.", "success")]);
                }
            } else if (event.type === "turn_start") {
                if (!sendingRef.current) return;
                setStatusLine("Helena está pensando...");
            } else if (event.type === "job_done") {
                setHistory((prev) => [...prev, noticeItem(event.summary, event.ok ? "success" : "danger")]);
            } else if (event.type === "plan_created") {
                // Plano criado pelo agent — torna-se o plano ativo
                setActivePlan(event.plan);
            } else if (event.type === "plan_updated") {
                // Step do plano atualizado
                setActivePlan((prev) => {
                    if (!prev || prev.id !== event.planId) return prev;
                    const updatedStep = event.step;
                    if (!updatedStep) return prev;
                    return {
                        ...prev,
                        steps: prev.steps.map((s) => (s.id === event.stepId ? updatedStep : s)),
                        updatedAt: event.at,
                    };
                });
            } else if (event.type === "plan_status_changed") {
                // Status do plano alterado
                setActivePlan((prev) => {
                    if (!prev || prev.id !== event.planId) return prev;
                    return { ...prev, status: event.status, updatedAt: event.at };
                });
            }
        });
        return () => {
            unsubscribe();
            hub.close();
        };
    }, [backendUrl, token]);

    function abortTurn(): void {
        if (!abortRef.current) return;
        orphanTurnRef.current = true;
        orphanWarnedRef.current = false;
        abortRef.current.abort();
    }

    useInput((input: string, key: { ctrl: boolean; escape?: boolean }) => {
        if (key.ctrl && input === "d") {
            onDone({ type: "exit" });
            return;
        }
        // Só abre/fecha em cima do chat de verdade — nas telas cheias (Contatos/MCP/etc) cada uma já tem seu
        // próprio Esc/atalho, e abrir a paleta por cima delas exigiria o mesmo `returnTo` que o menu de
        // configurações usa (ver comentário no state acima) só pra um atalho que "/" já cobre em qualquer tela.
        if (key.ctrl && input === "p") {
            if (screen === "chat" && !sendingRef.current && !pending) setPaletteOpen((open) => !open);
            return;
        }
        if (key.ctrl && input === "c") {
            const now = Date.now();
            if (now - lastCtrlCRef.current < 2000) {
                onDone({ type: "exit" });
                return;
            }
            lastCtrlCRef.current = now;
            if (sendingRef.current) abortTurn();
            setExitHint(true);
            setTimeout(() => setExitHint(false), 2000);
            return;
        }
        if (key.escape && sendingRef.current) abortTurn();
    });

    // `TextInput` (text-input.ts) ignora de propósito upArrow/downArrow/tab (ver seu
    // código-fonte) — sobra livre pro menu de `/comando` sem disputar tecla
    // com o composer. Enter fica de fora daqui de propósito: quem decide o
    // Enter é só `handleSubmit`, senão os dois handlers disparariam juntos.
    useInput(
        (_input, key) => {
            if (key.downArrow) {
                setCommandMenuIndex((i) => (i + 1) % filteredCommands.length);
                return;
            }
            if (key.upArrow) {
                setCommandMenuIndex((i) => (i - 1 + filteredCommands.length) % filteredCommands.length);
                return;
            }
            if (key.tab) {
                const cmd = filteredCommands[commandMenuIndex];
                if (cmd) {
                    setInputValue(`/${cmd.name} `);
                    setComposerResetKey((k) => k + 1);
                }
            }
        },
        { isActive: showCommandMenu },
    );

    useInput(
        (_input, key) => {
            if (key.downArrow) setMentionIndex((i) => (i + 1) % mentionMatches.length);
            else if (key.upArrow) setMentionIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
            else if (key.tab) completeMention();
        },
        { isActive: showMentionMenu },
    );

    useInput(
        (_input, key) => {
            const entries = inputHistoryRef.current ?? [];
            const step = key.upArrow ? olderEntry(entries, navRef.current, inputValue) : key.downArrow ? newerEntry(entries, navRef.current) : undefined;
            if (!step) return;
            navRef.current = step.nav;
            setInputValue(step.value);
            setComposerResetKey((k) => k + 1); // cursor no fim do texto recuperado
        },
        { isActive: screen === "chat" && !sending && !pending && !paletteOpen && !showCommandMenu && !showMentionMenu },
    );

    // PageUp/PageDown navegam o histórico — `TextInput` já ignora
    // essas teclas (não fazem parte do texto digitado, ver
    // nonAlphanumericKeys no ink), então não competem com o composer.
    // Andam uma tela menos 1 linha por vez (por LINHA, então atravessam uma
    // resposta longa por dentro); ao alcançar o fim, PageDown solta a
    // âncora (`null`) e a tela volta a grudar no mais novo sozinha.
    useInput(
        (_input, key) => {
            if (key.pageUp) {
                if (canScrollUp) setScrollAnchor(pageUp(view, availableHistoryRows));
                return;
            }
            if (key.pageDown && scrollAnchor !== null) setScrollAnchor(pageDown(view, availableHistoryRows));
        },
        { isActive: screen === "chat" && !paletteOpen },
    );

    async function runTurn(action: (signal: AbortSignal, turnId: string) => Promise<SendMessageResult>): Promise<void> {
        const controller = new AbortController();
        abortRef.current = controller;
        const turnId = randomUUID();
        turnIdRef.current = turnId;
        setDraft("");
        setThinking("");
        setScrollAnchor(null); // mandou mensagem → volta pro fim, onde a resposta vai aparecer
        setSending(true);
        setStatusLine("Helena está pensando...");
        setError(undefined);
        try {
            const result = await action(controller.signal, turnId);
            setSessionId(result.sessionId);
            // Resultado de tool só existe DEPOIS que o turno inteiro termina (ver toolActivity em backend.ts)
            // — entra em lote aqui, depois de todas as chamadas ao vivo já mostradas, antes da resposta final.
            // Turno PAROU numa confirmação (PermissionDialog): a tool ainda não tem resultado e o texto é só o
            // placeholder do backend — o diálogo já explica o estado, então nenhum dos dois entra no histórico.
            const stoppedForPermission = (result.pending?.length ?? 0) > 0;
            const toolResults = (result.toolActivity ?? []).filter((entry) => !(stoppedForPermission && entry.output === undefined)).map((entry) => toolResultItem(entry.name, entry.output));
            const showText = !(stoppedForPermission && result.text.startsWith("(sem texto"));
            setHistory((prev) => [...prev, ...toolResults, ...(showText ? [historyItem("assistant", result.text)] : [])]);
            setPending(result.pending?.[0]);
            // Custo desta mensagem aparece na sidebar na hora (vem na própria resposta); o histórico e os totais
            // são relidos do backend logo depois (efeito de gastos, disparado pelo fim do turno).
            if (result.usage?.costBrl !== undefined) {
                const lastCostBrl = result.usage.costBrl;
                setSpending((prev) => ({ ...prev, lastCostBrl }));
            }
        } catch (err) {
            if (controller.signal.aborted) {
                setHistory((prev) => [...prev, noticeItem("Interrompido — parei de esperar. O servidor pode terminar esse turno sozinho; te aviso quando acabar.", "warn")]);
                return;
            }
            if (err instanceof UnauthorizedError) {
                onDone({ type: "relogin", history: historyRef.current, sessionId: sessionIdRef.current });
                return;
            }
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            // Rascunho sai junto com a entrada da resposta final no histórico (mesmo lote de render) — a final é a fonte de verdade.
            setDraft("");
            setThinking("");
            if (turnIdRef.current === turnId) turnIdRef.current = undefined;
            setSending(false);
            if (abortRef.current === controller) abortRef.current = undefined;
        }
    }

    /** Zera tudo que pertence à conversa atual (histórico da tela, sessão, totais, plano, rolagem, turno órfão). */
    function resetConversation(): void {
        setHistory([]);
        setSessionId(undefined);
        setSpending((prev) => ({ ...prev, lastCostBrl: undefined, sessionCostBrl: undefined, messages: [] }));
        setActivePlan(null);
        setScrollAnchor(null);
        setError(undefined);
        orphanTurnRef.current = false;
        orphanWarnedRef.current = false;
        navRef.current = NOT_NAVIGATING;
    }

    function newSession(): void {
        resetConversation();
        setHistory([noticeItem("Nova conversa. A anterior continua em /sessoes.", "success")]);
    }

    /**
     * `/logout`: revoga a sessão (best-effort — falha de rede não deve travar quem só quer sair) e devolve pro
     * mesmo caminho de "token expirado" (`onDone({type:"relogin"})`, ver `onUnauthorized` acima e `chat.ts#main`,
     * que já limpa o arquivo de sessão e chama `interactiveLogin()` sozinho). Histórico/sessionId NÃO viajam pro
     * próximo login — ao contrário de `onUnauthorized` (mesmo token, sessão só expirou), aqui é o DONO pedindo pra
     * trocar de conta; resumir a conversa de um usuário na sessão de outro não faz sentido, e o servidor recusaria
     * (`ChatSession` é escopada por `userId`) — bug real evitado antes de existir.
     */
    function logout(): void {
        const stored = loadSession();
        if (stored?.refreshToken) void logoutApi(backendUrl, stored.refreshToken).catch(() => undefined);
        onDone({ type: "relogin", history: [], sessionId: undefined });
    }

    /** Retoma uma sessão: volta pro chat na hora e carrega as últimas mensagens (a Helena já tem o contexto completo no servidor). */
    async function resumeSession(session: SessionSummary): Promise<void> {
        setScreen("chat");
        setReturnTo("chat"); // veio do menu de configurações? não volta pra ele depois de retomar a conversa
        resetConversation();
        setSessionId(session.id);
        try {
            const page = await getSessionHistory(backendUrl, token, session.id);
            const items = historyEntriesToItems(page.entries);
            const older = page.total - page.entries.length;
            const banner = noticeItem(older > 0 ? `Conversa retomada — mostrando as últimas ${page.entries.length} de ${page.total} mensagens.` : "Conversa retomada.", "success");
            setHistory([banner, ...items]);
        } catch (err) {
            if (err instanceof UnauthorizedError) {
                onDone({ type: "relogin", history: historyRef.current, sessionId: session.id });
                return;
            }
            setHistory([noticeItem(`Não consegui carregar o histórico (${err instanceof Error ? err.message : String(err)}). A conversa continua de onde parou.`, "warn")]);
        }
    }

    const commandContext: CommandContext = { setScreen, pushNotice: (text, tone) => setHistory((prev) => [...prev, noticeItem(text, tone)]), toggleSidebar: () => changeSidebar(!sidebarOpen), newSession, logout };

    function handleCommand(raw: string): void {
        const name = raw.slice(1).trim().toLowerCase();
        const command = findCommand(name);
        if (!command) {
            setHistory((prev) => [...prev, noticeItem(`Comando desconhecido: "${raw}" — digite /help pra ver os comandos disponíveis.`, "warn")]);
            return;
        }
        command.run(commandContext);
    }

    /** Comando escolhido na paleta (Ctrl+P) — roda de dentro de QUALQUER seção (Conta/Integrações/etc, não só as
     * navegáveis a partir do chat), então volta pro chat por padrão antes de rodar; se o comando pedir uma tela
     * própria (`config`, `contatos`, etc.), `command.run` chama `setScreen` DEPOIS e vence (mesmo tick de estado,
     * a última chamada pra um `useState` é a que fica) — comandos sem tela própria (`novo`, `sidebar`, `help`)
     * simplesmente terminam no chat, que é exatamente onde "/" já os deixaria hoje. */
    function runFromPalette(command: Command): void {
        setPaletteOpen(false);
        setScreen("chat");
        command.run(commandContext);
    }

    function handleSubmit(text: string): void {
        // Menu de @arquivo aberto: Enter completa o item destacado em vez de enviar.
        if (showMentionMenu && mentionToken) {
            completeMention();
            return;
        }
        // "\" no fim + Enter = quebra de linha (Shift+Enter não chega ao terminal sem o protocolo do Kitty).
        if (text.endsWith("\\")) {
            navRef.current = NOT_NAVIGATING;
            setInputValue(`${text.slice(0, -1)}\n`);
            setComposerResetKey((k) => k + 1);
            return;
        }
        const trimmed = text.trim();
        // Turno interrompido que o servidor ainda pode estar terminando: mandar outra mensagem na MESMA sessão
        // poderia rodar dois turnos ao mesmo tempo. Devolve o texto e avisa; Enter de novo força o envio.
        if (trimmed && !sending && !pending && orphanTurnRef.current && !trimmed.startsWith("/")) {
            if (!orphanWarnedRef.current) {
                orphanWarnedRef.current = true;
                setInputValue(text);
                setComposerResetKey((k) => k + 1);
                setHistory((prev) => [...prev, noticeItem("O turno interrompido ainda pode estar rodando no servidor. Aguarde o aviso de conclusão — ou aperte Enter de novo para enviar mesmo assim.", "warn")]);
                return;
            }
            orphanTurnRef.current = false;
        }
        setInputValue("");
        navRef.current = NOT_NAVIGATING;
        if (!trimmed || sending || pending) return;
        inputHistoryRef.current = appendInputHistory(inputHistoryRef.current ?? [], trimmed);
        if (trimmed.startsWith("/")) {
            // Menu aberto (mesmo com match parcial, ex: "/co") -> Enter confirma
            // o item destacado, não o texto cru — assim "/co"+Enter já roda
            // /config sem precisar digitar o nome inteiro.
            const highlighted = showCommandMenu ? filteredCommands[commandMenuIndex] : undefined;
            handleCommand(highlighted ? `/${highlighted.name}` : trimmed);
            return;
        }
        setHistory((prev) => [...prev, historyItem("user", trimmed)]);
        void runTurn((signal, turnId) => sendMessage(backendUrl, token, { text: trimmed, sessionId, cwd: invocationCwd, machineName, turnId }, signal));
    }

    function handleConfirmation(decision: PermissionDecision): void {
        if (!pending || !sessionId) return;
        const current = pending;
        const activeSessionId = sessionId;
        const approved = decision !== "reject";
        setPending(undefined);
        // "só desta vez" manda remember:false (o backend NÃO grava o comando); "sempre permitir" manda true.
        void runTurn((signal, turnId) => resolveInterrupt(backendUrl, token, activeSessionId, current.tool, current.ref, approved, approved ? undefined : "Recusado pelo usuário no CLI.", approved ? decision === "always" : undefined, signal, turnId));
    }

    const onUnauthorized = () => onDone({ type: "relogin", history: historyRef.current, sessionId: sessionIdRef.current });

    // Fullscreen cobre TODA tela, não só o chat — cada tela por baixo (Box
    // sem altura própria) fica com espaço em branco embaixo quando o
    // conteúdo dela é mais curto que o terminal, em vez de deixar o resto
    // da tela vazio fora do controle do Ink (ver chat.ts pro alt-screen).
    const fullScreen = (child: React.ReactElement): React.ReactElement => h(Box, { flexDirection: "column", height: usableRows, width: columns, backgroundColor: bg.base }, child);

    if (screen === "sessions") {
        return fullScreen(
            h(SessionsScreen, { backendUrl, token, activeSessionId: sessionId, onPick: (session: SessionSummary) => void resumeSession(session), onDeleteActive: newSession, onExit: leaveScreen, onUnauthorized }),
        );
    }

    if (screen === "permissions") {
        return fullScreen(h(PermissionsScreen, { backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }

    if (screen === "config") {
        return fullScreen(h(ConfigScreen, { backendUrl, token, startAt: "tokens", onExit: leaveScreen, onUnauthorized }));
    }
    if (screen === "contacts") {
        return fullScreen(h(ContactsScreen, { backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }
    if (screen === "mcp") {
        return fullScreen(h(McpScreen, { backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }
    if (screen === "channels") {
        return fullScreen(h(ChannelsScreen, { localPort: config.localPort, backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }
    if (screen === "usage") {
        return fullScreen(h(UsageScreen, { backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }
    if (screen === "telemetry") {
        return fullScreen(h(TelemetryScreen, { backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }
    if (screen === "billing") {
        return fullScreen(h(BillingScreen, { backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }
    if (screen === "rules") {
        return fullScreen(h(ContactRulesScreen, { backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }
    if (screen === "limits") {
        return fullScreen(h(LimitsScreen, { backendUrl, token, onExit: leaveScreen, onUnauthorized }));
    }

    const alerts: string[] = [];
    if (clientState) {
        if (clientState.machineAgent.status === "disconnected" || clientState.machineAgent.status === "error") alerts.push("máquina offline");
        if (clientState.whatsapp.status === "error") alerts.push("WhatsApp desconectado");
        if (clientState.telegram.status === "error") alerts.push("Telegram com erro");
    }
    const statusInfo = { machine: machineName, branch, dir: shortPath(invocationCwd), sessionId, alerts };

    let liveRegion: React.ReactElement;
    if (pending) liveRegion = h(PermissionDialog, { pending, onAnswer: handleConfirmation });
    else if (answering && latestAnswerable?.kind === "select") {
        const block = latestAnswerable.block;
        liveRegion = h(OptionSelectMenu, {
            items: block.options.map((opt, i) => ({ label: opt.text, value: i })),
            onSelect: (i: number) => {
                setAnswering(false);
                handleSubmit(composeSelectAnswer(block.label, block.options[i]!.text));
            },
            onCancel: () => setAnswering(false),
        });
    } else if (answering && latestAnswerable?.kind === "form") {
        const block = latestAnswerable.block;
        const submitLabel = block.items.find((it): it is Extract<typeof block.items[number], { kind: "button" }> => it.kind === "button")?.text;
        liveRegion = h(Form, {
            title: block.label,
            fields: block.items.filter((it): it is Extract<typeof block.items[number], { kind: "input" }> => it.kind === "input").map((it) => ({ key: it.name, label: it.label, optional: true })),
            submitLabel: submitLabel ? `Enter confirma (${submitLabel})` : undefined,
            onSubmit: (values: Record<string, string>) => {
                setAnswering(false);
                handleSubmit(composeFormAnswer(block.items, values));
            },
            onCancel: () => setAnswering(false),
        });
    } else liveRegion = h(Composer, { value: inputValue, onChange: handleInputChange, onSubmit: handleSubmit, disabled: sending || screen === "settings" || paletteOpen, resetKey: composerResetKey, placeholder: composerPlaceholder });

    const chat = h(
        Box,
        { flexDirection: "column", height: usableRows, width: mainColumns, backgroundColor: bg.base },
        // `flexGrow:1`: quando o histórico visível é mais curto que o
        // orçamento (`availableHistoryRows`), o Yoga estica esta caixa em
        // vez de deixar o composer grudado logo abaixo da última mensagem
        // — é isso que fixa a escrita na BASE da tela mesmo com pouco
        // conteúdo. Como as mensagens já vêm fatiadas pra caber (nunca
        // mais que `availableHistoryRows`), esticar aqui nunca estoura
        // `usableRows` no total.
        // Cada item vai numa caixa da altura VISÍVEL dele com overflow escondido; `marginTop` negativo esconde as linhas
        // de cima — é assim que uma resposta mais alta que a tela aparece cortada em vez de sumir (ver fitLines).
        h(
            Box,
            { flexDirection: "column", flexGrow: 1 },
            ...view.items.map(({ index, clipTop, rows }) => {
                const isDraft = index === history.length; // item extra no fim quando showDraft
                return h(
                    Box,
                    { key: isDraft ? "draft" : history[index]!.id, height: rows, overflow: "hidden", flexDirection: "column", flexShrink: 0 },
                    h(Box, { marginTop: -clipTop, flexDirection: "column", flexShrink: 0 }, isDraft ? h(DraftBubble, { draft, status: statusLine, thinking, width: mainColumns }) : h(HistoryLine, { item: history[index]! })),
                );
            }),
        ),
        h(Text, { color: theme.textMuted }, exitHint ? "Pressione Ctrl+C de novo para sair" : scrollHintText(canScrollUp, canScrollDown, sidebarVisible)),
        h(PlanPanel, { plan: activePlan }),
        error ? h(Text, { color: theme.danger }, `[erro] ${error}`) : null,
        liveRegion,
        showCommandMenu ? h(CommandMenu, { commands: filteredCommands, activeIndex: commandMenuIndex }) : null,
        showMentionMenu ? h(MentionMenu, { files: mentionMatches, activeIndex: mentionIndex, columns: mainColumns }) : null,
        h(StatusBar, { info: statusInfo, width: mainColumns }),
    );

    const base = sidebarVisible
        ? h(
              Box,
              { flexDirection: "row", height: usableRows },
              h(Sidebar, {
                  cwd: props.invocationCwd,
                  sessions: sidebarSessions,
                  activeSessionId: sessionId,
                  height: usableRows,
                  interactive: screen === "chat" && !paletteOpen,
                  onSelectSession: (session) => void resumeSession(session),
                  onNewSession: newSession,
                  onOpenAllSessions: () => setScreen("sessions"),
                  onWheel: (delta) => setScrollAnchor((prev) => scrollByLines(prev, delta, view.total, availableHistoryRows)),
                  spending,
              }),
              chat,
          )
        : chat;
    if (paletteOpen) {
        return h(Box, { width: columns, height: usableRows }, base, h(CommandPaletteModal, { columns, usableRows, onRun: runFromPalette, onClose: () => setPaletteOpen(false) }));
    }
    if (screen !== "settings") return base;
    return h(
        Box,
        { width: columns, height: usableRows },
        base,
        h(SettingsModal, { backendUrl, token, columns, usableRows, sidebarOn: sidebarOpen, onSidebarChange: changeSidebar, onNavigate: openFromSettings, onClose: leaveScreen, onUnauthorized }),
    );
}
