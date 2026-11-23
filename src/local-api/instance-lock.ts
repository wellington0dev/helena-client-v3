import fs from "node:fs";
import path from "node:path";
import { configDir } from "./paths.ts";

/**
 * Lock de instância mínimo, sem dependência nova: `open(..., "wx")` + PID.
 *
 * A sonda HTTP do Electron sozinha não basta (P0-4): duas janelas podem iniciar o daemon ao mesmo
 * tempo e disputar a porta. O lock não substitui o `server.on("error")` — as duas camadas são
 * complementares: uma impede a raça, a outra garante falha explícita se ainda assim houver conflito.
 */

export interface InstanceLock {
    readonly filePath: string;
    readonly pid: number;
    release(): void;
}

export class InstanceLockError extends Error {
    readonly ownerPid: number | undefined;
    readonly lockPath: string;

    constructor(ownerPid: number | undefined, lockPath: string) {
        super(ownerPid
            ? `Já existe um daemon Helena em execução (PID ${ownerPid}). Feche-o antes de iniciar outro.`
            : `Não foi possível criar o lock do daemon em ${lockPath}.`);
        this.name = "InstanceLockError";
        this.ownerPid = ownerPid;
        this.lockPath = lockPath;
    }
}

function pidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // EPERM = processo existe, mas não pertence a este usuário: nunca remove o lock.
        return code === "EPERM";
    }
}

function readOwner(filePath: string): number | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { pid?: unknown };
        return typeof parsed.pid === "number" ? parsed.pid : undefined;
    } catch {
        return undefined;
    }
}

export function acquireInstanceLock(options: { filePath?: string; pid?: number } = {}): InstanceLock {
    const filePath = options.filePath ?? path.join(configDir(), "daemon.lock");
    const pid = options.pid ?? process.pid;
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = fs.openSync(filePath, "wx", 0o600);
            try {
                fs.writeFileSync(fd, JSON.stringify({ pid, createdAt: new Date().toISOString() }));
            } finally {
                fs.closeSync(fd);
            }
            if (process.platform !== "win32") {
                try { fs.chmodSync(filePath, 0o600); } catch { /* best-effort */ }
            }
            let released = false;
            return {
                filePath,
                pid,
                release() {
                    if (released) return;
                    released = true;
                    // Só apaga se ainda for o nosso lock — um processo novo pode ter reclamado o arquivo.
                    if (readOwner(filePath) === pid) {
                        try { fs.unlinkSync(filePath); } catch { /* já removido */ }
                    }
                },
            };
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "EEXIST") throw error;
            const owner = readOwner(filePath);
            if (owner !== undefined && pidAlive(owner)) throw new InstanceLockError(owner, filePath);
            // Lock órfão (PID inexistente): remove uma vez e tenta de novo.
            try { fs.unlinkSync(filePath); } catch { /* outro processo pode ter feito isso */ }
        }
    }
    throw new InstanceLockError(readOwner(filePath), filePath);
}
