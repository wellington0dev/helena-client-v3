const { app, BrowserWindow, ipcMain, shell } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  isAllowedRendererUrl,
  isAllowedApiRequest,
  isValidApiOptions,
  isAllowedExternalUrl,
} = require("./security.cjs");
const DEV_URL = "http://127.0.0.1:4200";
const isDev = process.argv.includes("--dev");
let mainWindow;
let ownsDaemon = false;
let statusSocket;
let quitRequested = false;

function requestQuit() {
  if (quitRequested) return;
  quitRequested = true;
  app.quit();
}

process.on("SIGTERM", requestQuit);
process.on("SIGINT", requestQuit);

function localConfigDir() {
  if (process.env.HELENA_CONFIG_DIR) return process.env.HELENA_CONFIG_DIR;
  if (process.platform === "win32" && process.env.APPDATA)
    return path.join(process.env.APPDATA, "Helena");
  return path.join(os.homedir(), ".config", "helena");
}

function localPort() {
  return Number(
    process.env.CLIENT_LOCAL_PORT || process.env.CLIENT_PANEL_PORT || 4100,
  );
}

function localToken() {
  return fs
    .readFileSync(path.join(localConfigDir(), "local-token"), "utf8")
    .trim();
}

async function existingDaemon() {
  try {
    const response = await fetch(`http://127.0.0.1:${localPort()}/health`, {
      signal: AbortSignal.timeout(350),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function startBackend() {
  // Reuse the user's existing daemon if present; otherwise start the same client services inside Electron.
  if (await existingDaemon()) {
    try {
      const response = await fetch(`http://127.0.0.1:${localPort()}/v1/capabilities`, {
        headers: { Authorization: `Bearer ${localToken()}` },
        signal: AbortSignal.timeout(800),
      });
      const capabilities = await response.json();
      if (capabilities?.electronRenderer && capabilities?.backendProxy) return;
    } catch { /* running service predates desktop API */ }
    throw new Error('Há uma versão antiga do serviço Helena ativa. Atualize ou pare o serviço antes de iniciar o aplicativo desktop.');
  }
  let packagedConfig = {};
  try { packagedConfig = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "dist-desktop", "runtime-config.json"), "utf8")); } catch { /* desenvolvimento ou instalação antiga */ }
  const centralUrl = packagedConfig.centralUrl || "";
  if (!centralUrl) {
    throw new Error("A URL pública da Helena não está configurada para esta instalação.");
  }
  await import(path.join(__dirname, "..", "dist-desktop", "daemon.mjs"));
  ownsDaemon = true;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await existingDaemon()) return;
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(
    "O backend local da Helena não iniciou na porta configurada.",
  );
}

/** Único formato de evento de notificação permitido atravessar o IPC para o renderer. */
function publicNotificationEvent(event) {
  const allowed = new Set([
    "type", "id", "ts", "notificationId", "dedupeKey", "category", "severity",
    "title", "body", "accountId", "route", "occurredAt", "source", "sensitive",
    "deviceId", "icon", "urgency", "expiresAt", "correlation", "correlationId",
    "stages", "createdAt", "storedAt", "receivedAt", "acceptedAt", "openedAt",
    "dismissedAt", "readAt", "expiredAt", "actions", "at", "ok", "reason", "osId",
  ]);
  const clean = {};
  for (const [key, value] of Object.entries(event)) {
    if (!allowed.has(key)) continue;
    if (key === "actions" && Array.isArray(value)) {
      clean.actions = value
        .filter((action) => action && typeof action === "object")
        .map(({ id, label, route }) => ({ id, label, route }));
    } else clean[key] = value;
  }
  return clean;
}

const NOTIFICATION_ROUTES = new Set([
  "/dashboard", "/chat", "/documents", "/automations",
  "/machines", "/agenda", "/notifications", "/settings",
]);

/** Consome a rota pendente deixada pelo daemon quando a ação foi clicada com a janela fechada. */
async function consumePendingNotificationRoute() {
  try {
    const response = await fetch(`http://127.0.0.1:${localPort()}/v1/notifications/pending-route`, {
      headers: { Authorization: `Bearer ${localToken()}` },
      signal: AbortSignal.timeout(1200),
    });
    if (!response.ok) return;
    const data = await response.json();
    if (typeof data?.route !== "string" || !NOTIFICATION_ROUTES.has(data.route)) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("helena:navigate", data.route);
  } catch { /* daemon indisponível: nada a navegar */ }
}

function connectStatusEvents() {
  const WebSocket = require("ws");
  try {
    statusSocket = new WebSocket(`ws://127.0.0.1:${localPort()}/v1/events`, [
      `helena.bearer.${localToken()}`,
    ]);
    statusSocket.on("message", (raw) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      try {
        const event = JSON.parse(raw.toString());
        // Defesa em profundidade: nenhum token de ação pode chegar ao renderer.
        if (typeof event.type === "string" && event.type.startsWith("notification."))
          return mainWindow.webContents.send("helena:event", publicNotificationEvent(event));
        mainWindow.webContents.send("helena:event", event);
      } catch {
        /* ignore malformed events */
      }
    });
    statusSocket.on("close", () => setTimeout(connectStatusEvents, 1500));
    statusSocket.on("error", () => statusSocket?.close());
  } catch {
    setTimeout(connectStatusEvents, 1500);
  }
}

function bundledUiRoot() {
  return path.resolve(__dirname, "..", "desktop-ui", "dist");
}

function logFrontendBuildIdentity() {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(
        path.join(bundledUiRoot(), "build-manifest.json"),
        "utf8",
      ),
    );
    console.info(
      `[Helena] frontend build ${manifest.assets.sha256} ` +
        `(revision ${manifest.frontend.revision ?? "unknown"}, ` +
        `${manifest.frontend.configuration})`,
    );
  } catch (error) {
    console.warn("[Helena] frontend build manifest unavailable.", error);
  }
}

function rendererUrlAllowed(raw) {
  return isAllowedRendererUrl(raw, {
    isDev,
    devUrl: DEV_URL,
    uiRoot: bundledUiRoot(),
  });
}

function senderIsTrusted(event) {
  const url = event.senderFrame?.url ?? "";
  return (
    event.senderFrame === event.sender.mainFrame &&
    rendererUrlAllowed(url)
  );
}

ipcMain.handle("helena:request", async (event, requestPath, options = {}) => {
  if (!senderIsTrusted(event)) throw new Error("Origem IPC não autorizada.");
  const method =
    options && typeof options === "object" && !Array.isArray(options)
      ? options.method ?? "GET"
      : undefined;
  if (
    !isAllowedApiRequest(requestPath, method) ||
    !isValidApiOptions(options, method)
  ) {
    throw new Error("Rota ou método local não permitido.");
  }
  const response = await fetch(
    `http://127.0.0.1:${localPort()}${requestPath}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${localToken()}`,
        ...(options.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      },
      ...(options.body === undefined
        ? {}
        : { body: JSON.stringify(options.body) }),
      // O backend pode levar vários minutos para concluir um turno de chat; um timeout menor deixaria o turno
      // rodando e debitando créditos depois que o renderer já recebeu erro.
      signal: AbortSignal.timeout(15 * 60_000),
    },
  );
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, ok: response.ok, data };
});

ipcMain.handle("helena:open-external", async (event, target) => {
  if (!senderIsTrusted(event)) throw new Error("Origem IPC não autorizada.");
  if (!isAllowedExternalUrl(target)) throw new Error("Endereço externo inválido.");
  let url;
  url = new URL(target);
  await shell.openExternal(url.toString());
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 760,
    minHeight: 580,
    title: "Helena",
    icon: path.join(__dirname, "..", "assets", "icons", "helena-icon.png"),
    backgroundColor: "#f7f7f8",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.webContents.once("did-finish-load", () => { void consumePendingNotificationRoute(); });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedRendererUrl(url)) event.preventDefault();
  });
  if (isDev) void mainWindow.loadURL(DEV_URL);
  else
    void mainWindow.loadFile(
      path.join(__dirname, "..", "desktop-ui", "dist", "index.html"),
    );
  mainWindow.on("closed", () => {
    mainWindow = undefined;
  });
}

app.whenReady().then(async () => {
  try {
    await startBackend();
    logFrontendBuildIdentity();
    createWindow();
    connectStatusEvents();
  } catch (error) {
    const { dialog } = require("electron");
    dialog.showErrorBox(
      "Helena não iniciou",
      error instanceof Error ? error.message : String(error),
    );
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
  else {
    mainWindow?.show();
    void consumePendingNotificationRoute();
  }
});
app.on("before-quit", () => {
  quitRequested = true;
  statusSocket?.close();
  if (ownsDaemon) process.emit("SIGTERM");
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
