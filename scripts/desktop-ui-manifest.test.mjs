import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { verifyDirectory, writeManifest } from "./desktop-ui-manifest.mjs";

test("manifest verifies the complete copied UI tree and expected build identity", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "helena-ui-manifest-"));
  try {
    fs.mkdirSync(path.join(root, "assets"));
    fs.writeFileSync(path.join(root, "index.html"), "<main>current UI</main>");
    fs.writeFileSync(
      path.join(root, "assets", "main.js"),
      'console.log("current");',
    );
    const manifest = writeManifest(root, {
      sourceRevision: "abc123",
      sourceDirty: true,
      configuration: "production",
      builtAt: "2026-12-04T00:00:00.000Z",
    });

    assert.equal(verifyDirectory(root).assets.sha256, manifest.assets.sha256);
    assert.equal(verifyDirectory(root, manifest).frontend.revision, "abc123");
    assert.throws(
      () =>
        verifyDirectory(root, {
          ...manifest,
          assets: { ...manifest.assets, sha256: "different-build" },
        }),
      /does not match/,
    );

    fs.writeFileSync(path.join(root, "assets", "main.js"), "stale UI");
    assert.throws(() => verifyDirectory(root), /integrity verification/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
