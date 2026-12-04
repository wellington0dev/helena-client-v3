const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("helena", {
  platform: Object.freeze({
    name: "electron",
    bridgeVersion: 1,
    capabilities: Object.freeze([
      "authenticated-local-api",
      "status-events",
      "notification-navigation",
      "open-external",
    ]),
  }),
  request: (path, options) =>
    ipcRenderer.invoke("helena:request", path, options),
  openExternal: (url) => ipcRenderer.invoke("helena:open-external", url),
  onEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on("helena:event", listener);
    return () => ipcRenderer.removeListener("helena:event", listener);
  },
  // C03: abrir a Helena por uma ação do notificador do SO (inclusive com a janela fechada).
  // A rota já passou pela allowlist no daemon e novamente no processo principal.
  onNavigate: (callback) => {
    const listener = (_event, route) => callback(route);
    ipcRenderer.on("helena:navigate", listener);
    return () => ipcRenderer.removeListener("helena:navigate", listener);
  },
});
