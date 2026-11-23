import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * D6 — proveniência de skills importadas.
 *
 * Hash e origem NÃO provam autoria: qualquer repositório público pode copiar uma
 * skill e ajustar o conteúdo. Este módulo torna isso explícito no estado local:
 *   - `local`              → criada no próprio dispositivo (sem alegação remota);
 *   - `github-unverified`  → importada do GitHub SEM assinatura verificável;
 *   - `github-signed`      → importada do GitHub COM assinatura Ed25519 válida,
 *                            verificada contra uma âncora de confiança configurada.
 *
 * A âncora é explícita (`HELENA_SKILL_SIGNING_PUBLIC_KEY`, SPKI PEM ou base64 DER)
 * e NÃO vem da própria skill: assinatura gerada pelo mesmo autor do conteúdo não
 * acrescenta confiança. Sem âncora, ou com assinatura inválida, a skill permanece
 * `github-unverified` e o registry a trata como `untrusted` (fail-closed). Nenhum
 * segredo é gravado no sidecar; a chave é pública.
 */

export type SkillProvenance = "local" | "github-unverified" | "github-signed";
export type SkillSignatureStatus =
    | "not_applicable"
    | "absent"
    | "verified"
    | "invalid"
    | "no_trust_anchor"
    | "unsupported";

export interface SkillProvenanceRecord {
    provenance: SkillProvenance;
    /** URL HTTPS normalizada, sem credenciais, query ou fragmento. */
    source?: string;
    /** sha256:<64 hex> — digest canônico da revisão remota. */
    sourceRevision?: string;
    /** Caminho do SKILL.md no repositório (informativo, limitado). */
    skillPath?: string;
    /** sha256:<64 hex> do SKILL.md no momento da importação. */
    revision?: string;
    /** Assinatura Ed25519 em base64, opcional e limitada. */
    signature?: string;
}

export interface SkillProvenanceVerification {
    status: SkillSignatureStatus;
    provenance: SkillProvenance;
    /** Código curto e estável — nunca inclui chave, caminho ou dado do repositório. */
    reason?: string;
}

const REVISION = /^sha256:[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40,64}$/i;
const MAX_SOURCE = 2048;
const MAX_PATH = 512;
const MAX_SIGNATURE = 512;
const SIGNATURE_PREFIX = "helena-skill-signature-v1";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Lê o sidecar sem confiar nele; campos desconhecidos ou malformados são descartados. */
export function parseSkillProvenance(value: unknown): SkillProvenanceRecord | undefined {
    if (!isRecord(value)) return undefined;
    const provenance = value.provenance;
    if (provenance !== "local" && provenance !== "github-unverified" && provenance !== "github-signed") return undefined;
    const record: SkillProvenanceRecord = { provenance };
    if (typeof value.source === "string" && value.source.length <= MAX_SOURCE
        && /^https:\/\/(?:github\.com|raw\.githubusercontent\.com)\//i.test(value.source) && !/[?#@]/.test(value.source)) {
        record.source = value.source;
    }
    if (typeof value.sourceRevision === "string" && REVISION.test(value.sourceRevision)) record.sourceRevision = value.sourceRevision;
    if (typeof value.skillPath === "string" && value.skillPath.length <= MAX_PATH && value.skillPath.split("/").every((part) => part && part !== "." && part !== ".." && !/[\\\u0000-\u001f\u007f]/.test(part))) {
        record.skillPath = value.skillPath;
    }
    if (typeof value.revision === "string" && REVISION.test(value.revision)) record.revision = value.revision;
    if (typeof value.signature === "string" && value.signature.length <= MAX_SIGNATURE && /^[A-Za-z0-9+/]+={0,2}$/.test(value.signature)) {
        record.signature = value.signature;
    }
    return record;
}

/** Cópia pública: o mesmo formato do sidecar, sem acrescentar caminhos locais. */
export function publicSkillProvenance(record: SkillProvenanceRecord | undefined): SkillProvenanceRecord | undefined {
    if (!record) return undefined;
    const copy: SkillProvenanceRecord = { provenance: record.provenance === "github-signed" ? "github-unverified" : record.provenance };
    for (const key of ["source", "sourceRevision", "skillPath", "revision", "signature"] as const) {
        if (record[key] !== undefined) copy[key] = record[key];
    }
    return copy;
}

export function signaturePayload(record: SkillProvenanceRecord, input: { skillId: string; revision: string }): Buffer {
    return Buffer.from([
        SIGNATURE_PREFIX,
        input.skillId,
        input.revision,
        record.sourceRevision ?? "",
        record.revision ?? "",
        record.source ?? "",
    ].join("\0"), "utf8");
}

function readAnchor(publicKeyPem?: string): string | undefined {
    const raw = (publicKeyPem ?? process.env.HELENA_SKILL_SIGNING_PUBLIC_KEY ?? "").trim();
    if (!raw || raw.length > 16 * 1024) return undefined;
    if (raw.includes("BEGIN PUBLIC KEY")) return raw;
    // SPKI DER em base64 é aceito para facilitar configuração por variável de ambiente.
    if (!/^[A-Za-z0-9+/=\s]+$/.test(raw)) return undefined;
    try {
        const der = Buffer.from(raw.replace(/\s+/g, ""), "base64");
        const key = createPublicKey({ key: der, format: "der", type: "spki" });
        return key.export({ type: "spki", format: "pem" }).toString();
    } catch {
        return undefined;
    }
}

/**
 * Verificação fail-closed: assinatura presente sem âncora configurada, algoritmo
 * diferente de Ed25519, revisão local divergente ou assinatura inválida ⇒
 * `github-unverified`. Nunca lança erro para o renderer e nunca confia na alegação
 * `github-signed` gravada no sidecar — o status é SEMPRE recalculado.
 */
export function verifySkillProvenance(
    record: SkillProvenanceRecord | undefined,
    input: { skillId: string; revision: string; publicKeyPem?: string },
): SkillProvenanceVerification {
    if (!record || record.provenance === "local") return { status: "not_applicable", provenance: "local" };
    const unverified = (status: SkillSignatureStatus, reason: string): SkillProvenanceVerification => ({ status, provenance: "github-unverified", reason });
    if (!record.signature) return unverified("absent", "signature_absent");
    if (record.revision && record.revision !== input.revision) return unverified("invalid", "content_changed");
    const anchor = readAnchor(input.publicKeyPem);
    if (!anchor) return unverified("no_trust_anchor", "trust_anchor_missing");
    let key: ReturnType<typeof createPublicKey>;
    try {
        key = createPublicKey(anchor);
    } catch {
        return unverified("no_trust_anchor", "trust_anchor_invalid");
    }
    if (key.asymmetricKeyType !== "ed25519") return unverified("unsupported", "signature_algorithm_unsupported");
    let signature: Buffer;
    try {
        signature = Buffer.from(record.signature, "base64");
    } catch {
        return unverified("invalid", "signature_malformed");
    }
    let valid = false;
    try {
        valid = cryptoVerify(null, signaturePayload(record, input), key, signature);
    } catch {
        valid = false;
    }
    return valid
        ? { status: "verified", provenance: "github-signed" }
        : unverified("invalid", "signature_invalid");
}

/**
 * Lê o sidecar de proveniência de uma skill instalada. `unsafe` indica arquivo
 * especial/symlink ou JSON malformado: nesse caso o chamador deve falhar fechado
 * em vez de presumir origem local confiável.
 */
export async function readSkillProvenance(directory: string): Promise<{ record?: SkillProvenanceRecord; unsafe: boolean }> {
    const file = path.join(directory, ".helena-state.json");
    let stat: fs.Stats;
    try {
        stat = await fs.promises.lstat(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { unsafe: false };
        return { unsafe: true };
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024) return { unsafe: true };
    let parsed: unknown;
    try {
        parsed = JSON.parse(await fs.promises.readFile(file, "utf8"));
    } catch {
        return { unsafe: true };
    }
    if (!isRecord(parsed)) return { unsafe: true };
    const record = parseSkillProvenance(parsed.provenance);
    if (record) {
        // Estado híbrido legado: marcação `local` com origem GitHub é tratada como
        // remota não verificada — nunca como prova de autoria local.
        if (record.provenance === "local" && record.source) {
            return { record: { ...record, provenance: "github-unverified" }, unsafe: false };
        }
        return { record, unsafe: false };
    }
    // Compatibilidade com estados legados: só a origem remota era gravada.
    if (typeof parsed.source === "string" && /^https:\/\/(?:github\.com|raw\.githubusercontent\.com)\//i.test(parsed.source)
        && parsed.source.length <= MAX_SOURCE && !/[?#@]/.test(parsed.source)) {
        return { record: { provenance: "github-unverified", source: parsed.source }, unsafe: false };
    }
    return { unsafe: false };
}

/** Digest estável usado tanto no sidecar quanto no payload assinado. */
export function skillContentRevision(content: string): string {
    return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/** Validação defensiva do SHA do commit GitHub quando ele vier a ser persistido. */
export function isGitHubCommit(value: unknown): value is string {
    return typeof value === "string" && SHA.test(value);
}
