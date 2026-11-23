import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configDir } from "../local-api/paths.ts";
import { LOCAL_SKILLS_DIRECTORY_NAME } from "../local-skills.ts";
import type { LocalSkillMetadata, LocalSkillsManagementProvider } from "../local-skills-protocol.ts";
import {
    ALL_AUTOMATION_CAPABILITIES,
    type AutomationActionKind,
    type AutomationCapability,
    type AutomationRisk,
} from "./automation-contracts.ts";
import { NATIVE_AUTOMATION_SKILLS } from "./native-skills.ts";
import {
    readSkillProvenance,
    verifySkillProvenance,
    type SkillProvenance,
    type SkillSignatureStatus,
} from "../skills-provenance.ts";

/**
 * Automation Skill Registry — camada aditiva sobre o catálogo existente.
 * SKILL.md continua intacto: metadados operacionais moram em
 * `<skills>/<id>/automation.manifest.json`, opcional e validado.
 *
 * Um manifesto é REQUISITO DECLARADO, nunca uma concessão de permissão.
 * Skill sem manifesto = `instruction_only`; skill externa = `untrusted`.
 */
export const AUTOMATION_MANIFEST_FILE = "automation.manifest.json";
export const MAX_MANIFEST_BYTES = 16 * 1024;
const SKILL_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PLATFORMS = new Set(["linux", "darwin", "win32"]);
const ORIGINS = new Set(["native", "owner", "github", "external"]);
const RISKS: readonly AutomationRisk[] = ["low", "moderate", "high"];
const ACTION_KINDS = new Set<string>([
    "files.list", "files.search", "files.mkdir", "files.copy", "files.move", "files.rename",
    "files.organize", "files.delete", "files.duplicates", "files.inventory", "documents.create",
    "documents.report", "documents.edit", "documents.export", "documents.inspect", "documents.list",
    "shell.run", "desktop.apps", "desktop.processes", "desktop.windows", "desktop.open_app",
    "desktop.open_file", "workflow.run",
]);

export type AutomationSkillStatus = "instruction_only" | "ready" | "disabled" | "incompatible" | "untrusted" | "invalid_manifest";

export interface AutomationSkillInfo {
    skillId: string;
    name: string;
    description: string;
    origin: "native" | "owner" | "github" | "external";
    version: string;
    revision?: string;
    integrity?: string;
    platforms: string[];
    requiredCapabilities: AutomationCapability[];
    tools: AutomationActionKind[];
    risk: AutomationRisk;
    requirements: string[];
    status: AutomationSkillStatus;
    validatedAt?: string;
    location?: string;
    reason?: string;
    /** D6: proveniência recalculada no boot; nunca confiada cegamente ao sidecar. */
    provenance?: SkillProvenance;
    signatureStatus?: SkillSignatureStatus;
}

interface Manifest {
    schemaVersion: 1;
    skillId: string;
    version: string;
    displayName: string;
    origin: "native" | "owner" | "github" | "external";
    platforms: string[];
    requiredCapabilities: AutomationCapability[];
    tools: AutomationActionKind[];
    risk: AutomationRisk;
    dependencies: string[];
    requirements: string[];
    status: "active" | "disabled";
    validatedAt?: string;
}

const MANIFEST_KEYS = ["schemaVersion", "skillId", "version", "displayName", "origin", "platforms", "requiredCapabilities", "tools", "risk", "dependencies", "requirements", "status", "validatedAt"];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateAutomationManifest(value: unknown): { ok: true; manifest: Manifest } | { ok: false; reason: string } {
    if (!isRecord(value)) return { ok: false, reason: "invalid_manifest" };
    if (Object.keys(value).some((key) => !MANIFEST_KEYS.includes(key))) return { ok: false, reason: "unexpected_manifest_field" };
    if (value.schemaVersion !== 1 || typeof value.skillId !== "string" || !SKILL_ID.test(value.skillId) || value.skillId.length > 64) return { ok: false, reason: "invalid_manifest_identity" };
    if (typeof value.version !== "string" || value.version.length < 1 || value.version.length > 32 || !/^[A-Za-z0-9_.-]+$/.test(value.version)) return { ok: false, reason: "invalid_version" };
    if (typeof value.displayName !== "string" || value.displayName.length < 1 || value.displayName.length > 120) return { ok: false, reason: "invalid_display_name" };
    if (typeof value.origin !== "string" || !ORIGINS.has(value.origin)) return { ok: false, reason: "invalid_origin" };
    if (!Array.isArray(value.platforms) || value.platforms.length < 1 || value.platforms.length > 3 || !value.platforms.every((p) => typeof p === "string" && PLATFORMS.has(p))) return { ok: false, reason: "invalid_platforms" };
    if (!Array.isArray(value.requiredCapabilities) || value.requiredCapabilities.length > 20 || !value.requiredCapabilities.every((c) => typeof c === "string" && (ALL_AUTOMATION_CAPABILITIES as readonly string[]).includes(c))) return { ok: false, reason: "invalid_capabilities" };
    if (!Array.isArray(value.tools) || value.tools.length > 30 || !value.tools.every((t) => typeof t === "string" && ACTION_KINDS.has(t))) return { ok: false, reason: "invalid_tools" };
    if (typeof value.risk !== "string" || !RISKS.includes(value.risk as AutomationRisk)) return { ok: false, reason: "invalid_risk" };
    if (!Array.isArray(value.dependencies) || value.dependencies.length > 20 || !value.dependencies.every((d) => typeof d === "string" && d.length <= 128)) return { ok: false, reason: "invalid_dependencies" };
    if (!Array.isArray(value.requirements) || value.requirements.length > 20 || !value.requirements.every((r) => typeof r === "string" && r.length <= 240)) return { ok: false, reason: "invalid_requirements" };
    if (value.status !== "active" && value.status !== "disabled") return { ok: false, reason: "invalid_status" };
    if (value.validatedAt !== undefined && (typeof value.validatedAt !== "string" || Number.isNaN(Date.parse(value.validatedAt)) || value.validatedAt.length > 40)) return { ok: false, reason: "invalid_validated_at" };
    return { ok: true, manifest: value as unknown as Manifest };
}

async function readManifest(directory: string): Promise<{ manifest: Manifest; integrity: string } | { reason: string }> {
    const file = path.join(directory, AUTOMATION_MANIFEST_FILE);
    let stat: fs.BigIntStats;
    try {
        stat = await fs.promises.lstat(file, { bigint: true });
    } catch {
        return { reason: "missing" };
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.ino === 0n || stat.nlink !== 1n || stat.size > BigInt(MAX_MANIFEST_BYTES)) return { reason: "invalid_manifest_file" };
    const real = await fs.promises.realpath(file).catch(() => "");
    if (real !== file) return { reason: "invalid_manifest_file" };
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    let handle: fs.promises.FileHandle | undefined;
    try {
        handle = await fs.promises.open(file, fs.constants.O_RDONLY | noFollow);
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || opened.mtimeNs !== stat.mtimeNs || opened.ctimeNs !== stat.ctimeNs) return { reason: "manifest_changed" };
        const buffer = Buffer.alloc(Number(stat.size));
        let read = 0;
        while (read < buffer.length) {
            const result = await handle.read(buffer, read, buffer.length - read, read);
            if (result.bytesRead === 0) break;
            read += result.bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) return { reason: "manifest_changed" };
        let parsed: unknown;
        try {
            parsed = JSON.parse(buffer.toString("utf8"));
        } catch {
            return { reason: "invalid_manifest" };
        }
        const validated = validateAutomationManifest(parsed);
        if (!validated.ok) return validated;
        return { manifest: validated.manifest, integrity: `sha256:${createHash("sha256").update(buffer).digest("hex")}` };
    } finally {
        await handle?.close();
    }
}

export interface AutomationRegistryOptions {
    skillsRoot?: string;
    platform?: string;
    provider?: LocalSkillsManagementProvider;
    now?: () => Date;
    /** Âncora de confiança opcional para assinaturas de skills (D6). */
    publicKeyPem?: string;
}

export interface AutomationRegistry {
    /** Coleta o catálogo legado + manifestos e atualiza o cache. Chamado no boot e após mudanças de skills. */
    refresh(): Promise<AutomationSkillInfo[]>;
    list(): AutomationSkillInfo[];
    get(skillId: string): AutomationSkillInfo | undefined;
    /** Somente skills prontas podem ser usadas pelo executor. */
    executable(skillId: string): { ok: true; skill: AutomationSkillInfo } | { ok: false; code: string; reason: string };
    manifestPath(skillId: string): string;
}

export function createAutomationRegistry(options: AutomationRegistryOptions = {}): AutomationRegistry {
    const root = options.skillsRoot ?? path.join(configDir(), LOCAL_SKILLS_DIRECTORY_NAME);
    const platform = options.platform ?? process.platform;
    const now = options.now ?? (() => new Date());

    async function collect(): Promise<AutomationSkillInfo[]> {
        const catalog = options.provider;
        let local: LocalSkillMetadata[] = [];
        if (catalog) {
            try { local = await catalog.list(); } catch { local = []; }
        }
        const localById = new Map(local.map((skill) => [skill.skillId, skill]));
        const result: AutomationSkillInfo[] = [];
        for (const native of NATIVE_AUTOMATION_SKILLS) {
            const listed = localById.get(native.skillId);
            result.push({
                skillId: native.skillId,
                name: native.name,
                description: native.description,
                origin: "native",
                version: native.version,
                ...(listed?.revision && { revision: listed.revision }),
                platforms: [...native.platforms],
                requiredCapabilities: [...native.requiredCapabilities],
                tools: [...native.tools],
                risk: native.risk,
                requirements: [...native.requirements],
                status: native.platforms.includes(platform) ? "ready" : "incompatible",
                validatedAt: now().toISOString(),
                location: "native",
                ...(!native.platforms.includes(platform) && { reason: "Plataforma não suportada por esta skill." }),
            });
        }
        for (const skill of local) {
            if (result.some((item) => item.skillId === skill.skillId)) continue;
            const directory = path.join(root, skill.skillId);
            const read = await readManifest(directory);
            const provenanceFile = await readSkillProvenance(directory);
            const verification = verifySkillProvenance(provenanceFile.record, {
                skillId: skill.skillId, revision: skill.revision, publicKeyPem: options.publicKeyPem,
            });
            const signed = verification.provenance === "github-signed";
            const remote = verification.provenance !== "local";
            const failedSignature = verification.status === "invalid" || verification.status === "no_trust_anchor"
                || verification.status === "unsupported" || provenanceFile.unsafe;
            // Assinatura válida prova autoria, NÃO concede permissão: o manifesto e o
            // grant explícito continuam obrigatórios. Sem assinatura verificável a
            // skill remota permanece `untrusted` (fail-closed).
            const untrusted = !signed && (remote || failedSignature);
            const provenanceReason = failedSignature
                ? "Proveniência não verificável; a skill não pode autorizar ações."
                : remote && !signed
                    ? `Skill importada do GitHub (${verification.status}); instalar não autoriza ações.`
                    : undefined;
            const base: AutomationSkillInfo = {
                skillId: skill.skillId,
                name: skill.name,
                description: skill.description,
                origin: "owner",
                version: "0.0.0",
                revision: skill.revision,
                platforms: [platform],
                requiredCapabilities: [],
                tools: [],
                risk: "low",
                requirements: [],
                status: untrusted ? "untrusted" : "instruction_only",
                location: directory,
                provenance: verification.provenance,
                signatureStatus: verification.status,
                ...(provenanceReason && { reason: provenanceReason }),
            };
            if ("reason" in read) {
                if (read.reason !== "missing") {
                    result.push({ ...base, status: failedSignature ? "untrusted" : "invalid_manifest", reason: provenanceReason ?? "Manifesto operacional inválido; a skill continua disponível apenas como instrução." });
                } else {
                    result.push(base);
                }
                continue;
            }
            const { manifest, integrity } = read;
            const manifestUntrusted = untrusted || manifest.origin === "github" || manifest.origin === "external";
            const incompatible = !manifest.platforms.includes(platform);
            const status: AutomationSkillStatus = manifestUntrusted ? "untrusted"
                : manifest.status === "disabled" ? "disabled"
                    : incompatible ? "incompatible" : "ready";
            result.push({
                ...base,
                name: manifest.displayName,
                // A proveniência local prevalece sobre a alegação do manifesto.
                origin: remote ? "github" : manifest.origin,
                version: manifest.version,
                platforms: [...manifest.platforms],
                requiredCapabilities: [...manifest.requiredCapabilities],
                tools: [...manifest.tools],
                risk: manifest.risk,
                requirements: [...manifest.requirements],
                status,
                integrity,
                validatedAt: manifest.validatedAt,
                ...(manifestUntrusted && { reason: provenanceReason ?? "Skill externa: instalar não autoriza ações; o proprietário precisa conceder grant explícito e revisar o conteúdo." }),
                ...(incompatible && { reason: "Plataforma não suportada pelo manifesto." }),
            });
        }
        return result.sort((a, b) => a.skillId.localeCompare(b.skillId));
    }

    let cache: AutomationSkillInfo[] = [];
    return {
        async refresh() {
            cache = await collect();
            return cache;
        },
        list() { return cache; },
        get(skillId) { return cache.find((skill) => skill.skillId === skillId); },
        executable(skillId) {
            const skill = cache.find((item) => item.skillId === skillId);
            if (!skill) return { ok: false, code: "not_found", reason: "Skill não encontrada." };
            if (skill.status !== "ready") return { ok: false, code: skill.status === "untrusted" ? "untrusted_skill" : "disabled", reason: skill.reason ?? "Skill não autorizada para execução." };
            return { ok: true, skill };
        },
        manifestPath(skillId) { return path.join(root, skillId, AUTOMATION_MANIFEST_FILE); },
    };
}
