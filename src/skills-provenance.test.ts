import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    parseSkillProvenance,
    signaturePayload,
    verifySkillProvenance,
    type SkillProvenanceRecord,
} from "./skills-provenance.ts";

const keys = generateKeyPairSync("ed25519");
const publicKeyPem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const otherKeys = generateKeyPairSync("ed25519");
const otherPublicKeyPem = otherKeys.publicKey.export({ type: "spki", format: "pem" }).toString();

const input = { skillId: "design-review", revision: "sha256:" + "a".repeat(64) };
function signedRecord(override: Partial<SkillProvenanceRecord> = {}, signedInput = input): SkillProvenanceRecord {
    const base: SkillProvenanceRecord = {
        provenance: "github-unverified",
        source: "https://github.com/acme/skills/tree/main/skills/design",
        sourceRevision: "sha256:" + "b".repeat(64),
        skillPath: "skills/design",
        revision: signedInput.revision,
    };
    const record = { ...base, ...override };
    record.signature = sign(null, signaturePayload(record, signedInput), keys.privateKey).toString("base64");
    return record;
}

test("D6: assinatura válida com âncora configurada produz github-signed", () => {
    const record = signedRecord();
    const result = verifySkillProvenance(record, { ...input, publicKeyPem });
    assert.equal(result.status, "verified");
    assert.equal(result.provenance, "github-signed");
});

test("D6: assinatura inválida, chave errada, conteúdo alterado e âncora ausente falham fechado", () => {
    const valid = signedRecord();
    const tampered = { ...valid, sourceRevision: "sha256:" + "c".repeat(64) };
    assert.equal(verifySkillProvenance(tampered, { ...input, publicKeyPem }).provenance, "github-unverified");
    assert.equal(verifySkillProvenance(tampered, { ...input, publicKeyPem }).status, "invalid");
    assert.equal(verifySkillProvenance(valid, { ...input, publicKeyPem: otherPublicKeyPem }).status, "invalid");
    assert.equal(verifySkillProvenance(valid, { ...input, publicKeyPem: "" }).status, "no_trust_anchor");
    assert.equal(verifySkillProvenance({ ...valid, revision: "sha256:" + "d".repeat(64) }, { ...input, publicKeyPem }).reason, "content_changed");
});

test("D6: skill sem assinatura permanece explicitamente github-unverified", () => {
    const result = verifySkillProvenance({
        provenance: "github-unverified",
        source: "https://github.com/acme/skills",
        sourceRevision: "sha256:" + "e".repeat(64),
    }, { ...input, publicKeyPem });
    assert.equal(result.status, "absent");
    assert.equal(result.provenance, "github-unverified");
});

test("D6: sidecar malformado é descartado; estado legado com origem GitHub é reconhecido", () => {
    assert.equal(parseSkillProvenance({ provenance: "github-signed", source: "file:///etc/passwd" })?.source, undefined);
    assert.equal(parseSkillProvenance({ provenance: "owner" }), undefined);
    assert.equal(parseSkillProvenance({ provenance: "github-unverified", signature: "a".repeat(600) })?.signature, undefined);
    const legacy = { provenance: "local", source: "https://github.com/acme/skills/tree/main/skills/design" };
    assert.equal(parseSkillProvenance(legacy)?.provenance, "local");
});

test("D6: registry recalcula proveniência e bloqueia skills remote não verificadas", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "helena-d6-registry-"));
    const skillsRoot = path.join(home, "skills");
    fs.mkdirSync(skillsRoot, { recursive: true });
    const { createAutomationRegistry } = await import("./automation/automation-registry.ts");
    const manifest = (skillId: string) => ({
        schemaVersion: 1, skillId, version: "1.0.0", displayName: skillId, origin: "owner",
        platforms: ["linux"], requiredCapabilities: ["files.read"], tools: ["files.list"], risk: "low",
        dependencies: [], requirements: [], status: "active",
    });
    const ids = ["local-skill", "legacy-remote", "signed-remote", "tampered-remote"];
    for (const id of ids) {
        const dir = path.join(skillsRoot, id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: teste\n---\n\nInstrução.\n`);
        fs.writeFileSync(path.join(dir, "automation.manifest.json"), JSON.stringify(manifest(id)));
    }
    const remoteState = (record: object) => JSON.stringify({ enabled: true, source: "https://github.com/acme/skills/tree/main/skills/design", ...record });
    // Estado legado: só `source` remoto, sem campo `provenance`.
    fs.writeFileSync(path.join(skillsRoot, "legacy-remote", ".helena-state.json"), remoteState({}));
    const revision = "sha256:" + "a".repeat(64);
    const signedInput = { skillId: "signed-remote", revision };
    const signed = signedRecord({ revision }, signedInput);
    fs.writeFileSync(path.join(skillsRoot, "signed-remote", ".helena-state.json"), remoteState({ provenance: signed }));
    const tampered = { ...signed, skillId: "tampered-remote" };
    const tamperedSignature = sign(null, signaturePayload(tampered, { skillId: "tampered-remote", revision }), keys.privateKey).toString("base64");
    fs.writeFileSync(path.join(skillsRoot, "tampered-remote", ".helena-state.json"), remoteState({ provenance: { ...tampered, signature: tamperedSignature.replace(/.$/, (c) => (c === "A" ? "B" : "A")) } }));

    try {
        const registry = createAutomationRegistry({
            skillsRoot,
            publicKeyPem,
            provider: {
                list: async () => ids.map((skillId) => ({ skillId, name: skillId, description: "teste", revision, enabled: true })),
                load: async () => { throw new Error("não usado"); },
            },
        });
        const skills = await registry.refresh();
        const byId = new Map(skills.map((skill) => [skill.skillId, skill]));
        assert.equal(byId.get("local-skill")?.provenance, "local");
        assert.equal(byId.get("legacy-remote")?.provenance, "github-unverified");
        assert.equal(byId.get("legacy-remote")?.status, "untrusted");
        assert.equal(registry.executable("legacy-remote").ok, false);
        assert.equal(byId.get("signed-remote")?.provenance, "github-signed");
        assert.equal(byId.get("signed-remote")?.status, "ready");
        assert.equal(registry.executable("signed-remote").ok, true);
        assert.equal(byId.get("tampered-remote")?.status, "untrusted");
        assert.equal(registry.executable("tampered-remote").ok, false);
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});
