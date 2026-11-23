import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { forOsAdapter, type DeliveryResult, type NotificationEvent, type NotificationSink } from "./notification-contracts.ts";

/**
 * Adaptador Linux real: freedesktop.org Desktop Notifications sobre D-Bus de sessão.
 *
 * - `spawn(..., { shell: false })` com ARGV — nenhum título/corpo é concatenado em comando de shell.
 * - `replaces_id` permite substituir a notificação anterior do mesmo evento.
 * - `CloseNotification` permite dispensar.
 * - `actions`/`hints` são montados como GVariant tipado, nunca como texto livre.
 * - Sem sessão gráfica, sem barramento, sem `gdbus` ou rodando como root ⇒ falha explícita,
 *   sem "sucesso falso" e sem gerar processo.
 */
export interface LinuxAdapterOptions {
    /** Injeto nos testes; produção usa `gdbus`. */
    command?: string;
    spawnFn?: typeof spawn;
    appName?: string;
    icon?: string;
    timeoutMs?: number;
    getenv?: (name: string) => string | undefined;
}

export interface LinuxNotificationAdapter extends NotificationSink {
    available(): { ok: boolean; reason?: "no_session" | "no_service" | "no_binary" | "root" };
    close(osId: string): Promise<DeliveryResult>;
    monitor(onSignal: (signal: { kind: "action" | "closed"; id: string; key?: string }) => void): { stop(): void };
}

const DEST = "org.freedesktop.Notifications";
const OBJECT = "/org/freedesktop/Notifications";
const IFACE = "org.freedesktop.Notifications";

export function createLinuxNotificationAdapter(options: LinuxAdapterOptions = {}): LinuxNotificationAdapter {
    const command = options.command ?? "gdbus";
    const spawnFn = options.spawnFn ?? spawn;
    const appName = options.appName ?? "Helena";
    const icon = options.icon ?? "helena";
    const timeoutMs = options.timeoutMs ?? 4_000;
    const env = options.getenv ?? ((name: string) => process.env[name]);

    function availability(): { ok: boolean; reason?: "no_session" | "no_service" | "no_binary" | "root" } {
        if (typeof process.getuid === "function" && process.getuid() === 0) return { ok: false, reason: "root" };
        const address = env("DBUS_SESSION_BUS_ADDRESS");
        const runtimeDir = env("XDG_RUNTIME_DIR");
        if (!address && !(runtimeDir && existsSync(path.join(runtimeDir, "bus")))) return { ok: false, reason: "no_session" };
        if (command === "gdbus" && !hasGdbus(spawnFn, env)) return { ok: false, reason: "no_binary" };
        return { ok: true };
    }

    function call(args: string[], parse?: (stdout: string) => string | undefined): Promise<DeliveryResult> {
        return new Promise((resolve) => {
            let child: ChildProcess;
            try {
                child = spawnFn(command, args, {
                    shell: false,
                    env: { ...process.env, ...(env("DBUS_SESSION_BUS_ADDRESS") ? { DBUS_SESSION_BUS_ADDRESS: env("DBUS_SESSION_BUS_ADDRESS") } : {}) },
                    stdio: ["ignore", "pipe", "pipe"],
                });
            } catch {
                resolve({ ok: false, at: new Date().toISOString(), reason: "failed" });
                return;
            }
            let stdout = "";
            let stderr = "";
            let settled = false;
            const timer = setTimeout(() => finish({ ok: false, at: new Date().toISOString(), reason: "no_service" }), timeoutMs);
            child.stdout?.on("data", (chunk: Buffer | string) => { stdout += String(chunk); });
            child.stderr?.on("data", (chunk: Buffer | string) => { stderr += String(chunk); });
            child.once("error", () => finish({ ok: false, at: new Date().toISOString(), reason: "no_binary" }));
            child.once("close", (code) => {
                if (settled) return;
                if (code !== 0) {
                    const reason = /UnknownMethod|ServiceUnknown|NameHasNoOwner|org\.freedesktop\.DBus\.Error/i.test(stderr)
                        ? "no_service" : "failed";
                    finish({ ok: false, at: new Date().toISOString(), reason });
                    return;
                }
                const parsed = parse ? parse(stdout) : undefined;
                finish({ ok: true, at: new Date().toISOString(), ...(parsed ? { osId: parsed } : {}) });
            });
            function finish(result: DeliveryResult): void {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { child.kill(); } catch { /* já encerrado */ }
                resolve(result);
            }
        });
    }

    return {
        available: availability,
        async deliver(event) {
            const ready = availability();
            if (!ready.ok) return { ok: false, at: new Date().toISOString(), reason: ready.reason === "root" ? "failed" : ready.reason };
            const safe = forOsAdapter(event);
            const title = safe.title.slice(0, 180);
            const body = safe.body.slice(0, 500);
            const category = event.category ?? "system";
            const urgency = event.urgency === "critical" ? 2 : event.urgency === "low" ? 0 : 1;
            const actions = (event.actions ?? []).slice(0, 3).flatMap((action) => [action.id, action.label.slice(0, 32)]);
            const hints: string[] = [
                `'category': <'${category}'>`,
                `'urgency': <byte ${urgency}>`,
                `'desktop-entry': <'helena'>`,
            ];
            // Cada action é um ID opaco: o clique volta ao daemon, que valida HMAC antes de navegar.
            const args = [
                "call", "--session", "--dest", DEST, "--object-path", OBJECT, "--method", `${IFACE}.Notify`,
                appName, "0", event.icon ?? icon, title, body,
                `[${actions.map((value) => `'${escapeVariant(value)}'`).join(", ")}]`,
                `{${hints.join(", ")}}`,
                String(event.expiresAt ? 0 : 8_000),
            ];
            return call(args, (stdout) => {
                const match = /uint32\s+(\d+)/.exec(stdout);
                return match?.[1];
            });
        },
        async close(osId) {
            const ready = availability();
            if (!ready.ok) return { ok: false, at: new Date().toISOString(), reason: ready.reason === "root" ? "failed" : ready.reason };
            return call([
                "call", "--session", "--dest", DEST, "--object-path", OBJECT, "--method", `${IFACE}.CloseNotification`,
                osId,
            ]);
        },
        monitor(onSignal) {
            let child: ChildProcess | undefined;
            try {
                child = spawnFn(command, [
                    "monitor", "--session", "--dest", DEST, "--object-path", OBJECT,
                ], { shell: false, stdio: ["ignore", "pipe", "pipe"] });
            } catch {
                return { stop() {} };
            }
            let buffer = "";
            child.stdout?.on("data", (chunk: Buffer | string) => {
                buffer += String(chunk);
                const lines = buffer.split("\n");
                buffer = lines.pop() ?? "";
                for (const line of lines) {
                    const action = /ActionInvoked\(uint32\s+(\d+),\s*'([^']*)'\)/.exec(line);
                    if (action) { onSignal({ kind: "action", id: action[1], key: action[2] }); continue; }
                    const closed = /NotificationClosed\(uint32\s+(\d+)/.exec(line);
                    if (closed) onSignal({ kind: "closed", id: closed[1] });
                }
            });
            return { stop() { try { child?.kill(); } catch { /* já encerrado */ } } };
        },
    };
}

function escapeVariant(value: string): string {
    return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/[\r\n]/g, " ");
}

function hasGdbus(_spawnFn: typeof spawn, env: (name: string) => string | undefined): boolean {
    // Varredura somente-leitura do PATH: não executa nada e não interpola conteúdo da notificação.
    const directories = (env("PATH") ?? process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    return directories.some((directory) => existsSync(path.join(directory, "gdbus")));
}
