import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { verifyDirectory, writeManifest } from "./desktop-ui-manifest.mjs";

const clientRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const webRoot = path.resolve(
  process.env.HELENA_WEB_DIR || path.join(clientRoot, "..", "helena-web-v3"),
);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function optionValue(argv, name) {
  const equalsPrefix = `${name}=`;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === name) {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${name}.`);
      }
      return value;
    }
    if (argument.startsWith(equalsPrefix)) {
      const value = argument.slice(equalsPrefix.length);
      if (!value) throw new Error(`Missing value for ${name}.`);
      return value;
    }
  }
  return undefined;
}

if (!fs.existsSync(path.join(webRoot, "angular.json"))) {
  throw new Error(
    `Repositório helena-web-v3 não encontrado em ${webRoot}. Defina HELENA_WEB_DIR para o checkout do frontend.`,
  );
}

// npm injects its own executable in process.argv when forwarding args through
// `npm run <script> -- ...`; only explicit named options are accepted here.
const requestedConfiguration =
  optionValue(process.argv.slice(2), "--configuration") ??
  process.env.HELENA_WEB_BUILD_CONFIGURATION ??
  "production";
const buildArgs = [
  "run",
  "build",
  "--",
  "--base-href",
  "./",
  "--configuration",
  requestedConfiguration,
];
const result = spawnSync(npm, buildArgs, {
  cwd: webRoot,
  stdio: "inherit",
  env: process.env,
  shell: process.platform === "win32",
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const source = path.join(webRoot, process.env.HELENA_WEB_OUTPUT_PATH || "www");
const destination = path.join(clientRoot, "desktop-ui", "dist");
const sourceIndex = path.join(source, "index.html");
if (!fs.existsSync(sourceIndex)) {
  throw new Error(`Angular build output is missing ${sourceIndex}.`);
}
const indexHtml = fs.readFileSync(sourceIndex, "utf8");
if (indexHtml.includes("/@vite/client")) {
  throw new Error(
    `Refusing to package a Vite development page from ${source}.`,
  );
}
const bundledAssets = [
  ...indexHtml.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g),
]
  .map((match) => match[1])
  .filter((asset) => !/^(?:https?:)?\/\//.test(asset));
if (!bundledAssets.some((asset) => asset.endsWith(".js"))) {
  throw new Error(`No bundled JavaScript entrypoint found in ${sourceIndex}.`);
}
if (!bundledAssets.some((asset) => asset.endsWith(".css"))) {
  throw new Error(`No bundled stylesheet found in ${sourceIndex}.`);
}
for (const asset of bundledAssets) {
  const normalizedAsset = decodeURIComponent(asset.split(/[?#]/, 1)[0]).replace(
    /^\.\/+/,
    "",
  );
  const assetPath = path.resolve(source, normalizedAsset);
  if (
    !assetPath.startsWith(`${path.resolve(source)}${path.sep}`) ||
    !fs.existsSync(assetPath)
  ) {
    throw new Error(
      `Angular index references a missing or unsafe asset: ${asset}`,
    );
  }
}

const git = (args) => {
  const gitResult = spawnSync("git", args, {
    cwd: webRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return gitResult.status === 0 ? gitResult.stdout.trim() : null;
};
const sourceRevision = git(["rev-parse", "HEAD"]);
const sourceDirty = Boolean(git(["status", "--porcelain"]));
if (
  requestedConfiguration === "production" &&
  !indexHtml.includes('<base href="./"')
) {
  throw new Error(
    'Production desktop UI must use the relative Angular base href "./".',
  );
}

fs.rmSync(destination, { recursive: true, force: true });
fs.mkdirSync(path.dirname(destination), { recursive: true });
fs.cpSync(source, destination, { recursive: true });
const manifest = writeManifest(destination, {
  sourceRevision,
  sourceDirty,
  configuration: requestedConfiguration,
});
verifyDirectory(destination, manifest);
console.log(
  `Angular/Ionic UI staged from ${webRoot} (${source}) to ${destination}\n` +
    `UI build ID: ${manifest.assets.sha256}\n` +
    `Frontend revision: ${manifest.frontend.revision ?? "unknown"}; ` +
    `working tree dirty: ${manifest.frontend.workingTreeDirty}; ` +
    `configuration: ${manifest.frontend.configuration}; ` +
    `assets: ${manifest.assets.count} files / ${manifest.assets.bytes} bytes`,
);
