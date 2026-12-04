import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  BUILD_MANIFEST_NAME,
  verifyDirectory,
} from "./desktop-ui-manifest.mjs";

const require = createRequire(import.meta.url);
const asar = require("@electron/asar");
const clientRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const stagedRoot = path.join(clientRoot, "desktop-ui", "dist");
const releaseRoot = path.join(clientRoot, "release");
const stagedManifest = verifyDirectory(stagedRoot);
const platformArgument = process.argv.indexOf("--platform");
const targetPlatform =
  platformArgument === -1
    ? process.platform === "win32"
      ? "windows"
      : process.platform === "darwin"
        ? "mac"
        : "linux"
    : process.argv[platformArgument + 1];
if (!["linux", "windows", "mac"].includes(targetPlatform)) {
  throw new Error(
    `Unsupported package verification platform: ${targetPlatform ?? "missing"}`,
  );
}

function verifyArchive(archivePath, expectedManifest) {
  if (!fs.existsSync(archivePath)) {
    throw new Error(`Electron application archive not found: ${archivePath}`);
  }
  const prefix = "desktop-ui/dist/";
  const manifestPath = `${prefix}${BUILD_MANIFEST_NAME}`;
  const bundledManifest = JSON.parse(
    asar.extractFile(archivePath, manifestPath).toString("utf8"),
  );
  if (bundledManifest.assets.sha256 !== expectedManifest.assets.sha256) {
    throw new Error(`Packaged UI build ID differs in ${archivePath}`);
  }

  const expectedPaths = new Set([
    manifestPath,
    ...bundledManifest.assets.files.map(({ path: filePath }) => {
      const normalized = path.posix.normalize(filePath);
      if (
        normalized !== filePath ||
        normalized.startsWith("../") ||
        path.posix.isAbsolute(normalized)
      ) {
        throw new Error(`Unsafe UI asset path in manifest: ${filePath}`);
      }
      return `${prefix}${normalized}`;
    }),
  ]);
  const packagedPaths = asar
    .listPackage(archivePath)
    .map((entry) => entry.replace(/^\/+/, ""))
    .filter((entry) => entry.startsWith(prefix))
    .filter((entry) => {
      const stat = asar.statFile(archivePath, entry);
      return !stat.files;
    });
  if (
    packagedPaths.length !== expectedPaths.size ||
    packagedPaths.some((entry) => !expectedPaths.has(entry))
  ) {
    throw new Error(
      `Packaged UI file set differs from the build manifest in ${archivePath}`,
    );
  }

  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "helena-ui-verify-"),
  );
  try {
    for (const file of bundledManifest.assets.files) {
      const target = path.join(temporaryRoot, ...file.path.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(
        target,
        asar.extractFile(archivePath, `${prefix}${file.path}`),
      );
    }
    fs.writeFileSync(
      path.join(temporaryRoot, BUILD_MANIFEST_NAME),
      JSON.stringify(bundledManifest),
    );
    verifyDirectory(temporaryRoot, expectedManifest);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
  return bundledManifest;
}

function findPackagedArchive() {
  const candidates = [];
  if (targetPlatform === "linux") {
    candidates.push(
      path.join(releaseRoot, "linux-unpacked", "resources", "app.asar"),
    );
  } else if (targetPlatform === "windows") {
    candidates.push(
      path.join(releaseRoot, "win-unpacked", "resources", "app.asar"),
    );
  } else if (targetPlatform === "mac") {
    for (const entry of fs.readdirSync(releaseRoot)) {
      if (entry.startsWith("mac")) {
        candidates.push(
          path.join(
            releaseRoot,
            entry,
            "Helena.app",
            "Contents",
            "Resources",
            "app.asar",
          ),
        );
      }
    }
  }
  const archive = candidates.find((candidate) => fs.existsSync(candidate));
  if (!archive)
    throw new Error(
      `No packaged Electron app.asar found under ${releaseRoot}.`,
    );
  return archive;
}

function verifyAppImage() {
  const version = JSON.parse(
    fs.readFileSync(path.join(clientRoot, "package.json"), "utf8"),
  ).version;
  const appImage = path.join(releaseRoot, `Helena-${version}.AppImage`);
  if (!fs.existsSync(appImage)) {
    throw new Error(`Expected AppImage is missing: ${appImage}`);
  }
  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "helena-appimage-"),
  );
  try {
    const extraction = spawnSync(appImage, ["--appimage-extract"], {
      cwd: temporaryRoot,
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (extraction.error) throw extraction.error;
    if (extraction.status !== 0) {
      throw new Error(
        `AppImage extraction failed (${extraction.status}): ${extraction.stderr}`,
      );
    }
    const archive = path.join(
      temporaryRoot,
      "squashfs-root",
      "resources",
      "app.asar",
    );
    return { appImage, manifest: verifyArchive(archive, stagedManifest) };
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

const archivePath = findPackagedArchive();
verifyArchive(archivePath, stagedManifest);
console.log(`Verified unpacked Electron archive: ${archivePath}`);
console.log(`Verified staged UI build ID: ${stagedManifest.assets.sha256}`);
console.log(
  `Frontend revision: ${stagedManifest.frontend.revision ?? "unknown"}; ` +
    `configuration: ${stagedManifest.frontend.configuration}`,
);
if (targetPlatform === "linux") {
  const { appImage, manifest } = verifyAppImage();
  console.log(`Verified AppImage contents: ${appImage}`);
  console.log(`AppImage UI build ID: ${manifest.assets.sha256}`);
}
