import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MANIFEST_NAME = "build-manifest.json";

function listFiles(root, current = root) {
  return fs
    .readdirSync(current, { withFileTypes: true })
    .flatMap((entry) => {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) return listFiles(root, absolute);
      if (!entry.isFile()) {
        throw new Error(`Unexpected non-file in Angular output: ${absolute}`);
      }
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      return relative === MANIFEST_NAME ? [] : [relative];
    })
    .sort();
}

function digestFiles(root, files = listFiles(root)) {
  const records = files.map((relativePath) => {
    const contents = fs.readFileSync(path.join(root, relativePath));
    return {
      path: relativePath,
      bytes: contents.length,
      sha256: crypto.createHash("sha256").update(contents).digest("hex"),
    };
  });
  const tree = records
    .map(
      ({ path: filePath, bytes, sha256 }) =>
        `${filePath}\0${bytes}\0${sha256}\n`,
    )
    .join("");
  return {
    count: records.length,
    bytes: records.reduce((total, file) => total + file.bytes, 0),
    sha256: crypto.createHash("sha256").update(tree).digest("hex"),
    files: records,
  };
}

export function createManifest(
  root,
  {
    sourceRevision,
    sourceDirty,
    configuration,
    builtAt = new Date().toISOString(),
  } = {},
) {
  if (!fs.statSync(root).isDirectory()) {
    throw new Error(`Angular output is not a directory: ${root}`);
  }
  return {
    schemaVersion: 1,
    frontend: {
      repository: "helena-web-v3",
      revision: sourceRevision || null,
      workingTreeDirty: Boolean(sourceDirty),
      configuration,
      builtAt,
    },
    assets: digestFiles(root),
  };
}

export function writeManifest(root, metadata) {
  const manifest = createManifest(root, metadata);
  const target = path.join(root, MANIFEST_NAME);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: "wx",
  });
  fs.renameSync(temporary, target);
  return manifest;
}

export function verifyDirectory(root, expectedManifest) {
  const manifestPath = path.join(root, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Build manifest missing from ${root}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.assets?.files)) {
    throw new Error(`Unsupported or malformed UI manifest in ${root}`);
  }

  const actual = digestFiles(root);
  if (
    actual.count !== manifest.assets.count ||
    actual.bytes !== manifest.assets.bytes ||
    actual.sha256 !== manifest.assets.sha256 ||
    JSON.stringify(actual.files) !== JSON.stringify(manifest.assets.files)
  ) {
    throw new Error(`Angular assets failed integrity verification in ${root}`);
  }
  if (
    expectedManifest &&
    (manifest.assets.sha256 !== expectedManifest.assets.sha256 ||
      manifest.frontend.revision !== expectedManifest.frontend.revision ||
      manifest.frontend.configuration !==
        expectedManifest.frontend.configuration)
  ) {
    throw new Error(
      `Packaged UI does not match the current staged frontend in ${root}`,
    );
  }
  return manifest;
}

export const BUILD_MANIFEST_NAME = MANIFEST_NAME;
