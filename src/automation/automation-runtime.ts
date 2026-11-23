import path from "node:path";
import { configDir } from "../local-api/paths.ts";
import { LocalSkillsManager } from "../local-skills-management.ts";
import type { LocalSkillsManagementProvider } from "../local-skills-protocol.ts";
import {
    type AutomationActionKind,
    type AutomationDescribe,
    type AutomationHistoryEntry,
    type AutomationPreview,
    type AutomationRequest,
    type AutomationRunResult,
} from "./automation-contracts.ts";
import { createApprovalManager, type ApprovalManager } from "./automation-approvals.ts";
import { createAutomationEngine, type AutomationEngine } from "./automation-engine.ts";
import { createAutomationRegistry, type AutomationRegistry, type AutomationSkillInfo } from "./automation-registry.ts";
import { publicAutomationPolicy, type AutomationPolicySettings } from "./automation-policy.ts";
import { documentsTool } from "./tools/documents-tool.ts";
import { filesTool } from "./tools/files-tool.ts";
import { desktopTool, setDesktopAppResolver } from "./tools/desktop-tool.ts";
import { shellTool, setShellCommandResolver } from "./tools/shell-tool.ts";
import { createWorkflowTool, registerAutomationTool } from "./tools/workflow-tool.ts";
import { type AutomationTool } from "./tool-context.ts";

/**
 * Composição ÚNICA do runtime de automação C04.
 *
 * Uma instância por daemon: registry, aprovações e engine são compartilhados entre
 * o dispatcher `/ws/agent` e as rotas locais autenticadas. Nenhum segundo loop,
 * scheduler, outbox ou NotificationService é criado aqui.
 */

export interface AutomationRuntimeOptions {
    getPolicy: () => AutomationPolicySettings | undefined;
    getAccountId: () => string | undefined;
    getDeviceId: () => string | undefined;
    localSkills?: LocalSkillsManagementProvider;
    onActivity?: (message: string) => void;
    onHistory?: (entry: AutomationHistoryEntry) => void;
}

export interface AutomationRuntime {
    engine: AutomationEngine;
    registry: AutomationRegistry;
    approvals: ApprovalManager;
    refresh(): Promise<AutomationSkillInfo[]>;
    describe(): AutomationDescribe;
    skills(): AutomationSkillInfo[];
    policy(): AutomationPolicySettings;
    history(limit?: number): AutomationHistoryEntry[];
    previews(): AutomationPreview[];
    run(request: AutomationRequest): Promise<AutomationRunResult>;
    approve(previewId: string): Promise<{ ok: true; result: AutomationRunResult } | { ok: false; code: string; reason: string }>;
    reject(previewId: string): boolean;
}

function safeParse(text: string): unknown {
    try { return JSON.parse(text); } catch { return undefined; }
}

export function createAutomationRuntime(options: AutomationRuntimeOptions): AutomationRuntime {
    const localSkills = options.localSkills ?? new LocalSkillsManager(path.join(configDir(), "skills"));
    const registry = createAutomationRegistry({ provider: localSkills });
    const approvals = createApprovalManager();

    const tools = new Map<AutomationActionKind, AutomationTool>();
    function add(tool: AutomationTool, kinds: AutomationActionKind[]): void {
        for (const kind of kinds) tools.set(kind, tool);
    }
    add(filesTool, ["files.list", "files.search", "files.mkdir", "files.copy", "files.move", "files.rename", "files.organize", "files.delete", "files.duplicates", "files.inventory"]);
    add(documentsTool, ["documents.create", "documents.report", "documents.edit", "documents.export", "documents.inspect", "documents.list"]);
    add(shellTool, ["shell.run"]);
    add(desktopTool, ["desktop.apps", "desktop.processes", "desktop.windows", "desktop.open_app", "desktop.open_file"]);
    const workflowTool = createWorkflowTool(tools);
    add(workflowTool, ["workflow.run"]);
    registerAutomationTool("workflow.run", workflowTool);
    for (const [kind, tool] of tools) registerAutomationTool(kind, tool);

    function applyResolvers(): void {
        const policy = options.getPolicy();
        const commands = new Map((policy?.shellCommands ?? []).map((command) => [command.key, command]));
        const apps = new Map((policy?.desktopApps ?? []).map((app) => [app.key, app]));
        setShellCommandResolver((key) => commands.get(key));
        setDesktopAppResolver((key) => apps.get(key));
    }
    applyResolvers();

    const engine = createAutomationEngine({
        registry,
        approvals,
        tools,
        policy: () => options.getPolicy(),
        accountId: () => options.getAccountId() ?? options.getDeviceId() ?? "local",
        deviceId: () => options.getDeviceId() ?? "local",
        onActivity: options.onActivity,
        onHistory: options.onHistory,
    });

    return {
        engine,
        registry,
        approvals,
        async refresh() {
            applyResolvers();
            return registry.refresh();
        },
        describe() { return engine.describe(); },
        skills() { return registry.list(); },
        policy() { return publicAutomationPolicy(options.getPolicy()); },
        history(limit) { return engine.history(limit); },
        previews() { return approvals.list(); },
        run(request) {
            applyResolvers();
            return engine.run(request);
        },
        async approve(previewId) {
            const accountId = options.getAccountId() ?? options.getDeviceId() ?? "local";
            const approved = approvals.approveById(previewId, accountId);
            if (!approved.ok) return { ok: false, code: approved.code, reason: "Aprovação indisponível, expirada ou já utilizada." };
            const binding = approvals.get(previewId);
            if (!binding) return { ok: false, code: "approval_stale", reason: "Prévia não encontrada." };
            const action = safeParse(binding.actionJson);
            const correlation = safeParse(binding.correlationJson);
            if (!action) return { ok: false, code: "approval_stale", reason: "Parâmetros da prévia indisponíveis." };
            const request: AutomationRequest = {
                operation: "run",
                action: action as AutomationRequest["action"],
                ...(binding.preview.skillId && { skillId: binding.preview.skillId }),
                origin: binding.origin,
                ...(correlation && typeof correlation === "object" ? { correlation: correlation as AutomationRequest["correlation"] } : {}),
                approvalToken: approved.token,
            };
            const result = await engine.run(request);
            return { ok: true, result };
        },
        reject(previewId) {
            return approvals.rejectById(previewId, options.getAccountId() ?? options.getDeviceId() ?? "local");
        },
    };
}
