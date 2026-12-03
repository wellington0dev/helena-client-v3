import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function quoteSecurityArgument(value: string): string {
    return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export interface OutboxProtector {
    /** Undefined means the OS credential store is unavailable; callers must fail closed. */
    encrypt(plaintext: string): string | undefined;
    decrypt(ciphertext: string): string | undefined;
}

export class AesGcmOutboxProtector implements OutboxProtector {
    private readonly resolveKey: () => Buffer | undefined;

    constructor(resolveKey: () => Buffer | undefined) {
        this.resolveKey = resolveKey;
    }

    encrypt(plaintext: string): string | undefined {
        const key = this.resolveKey();
        if (!key || key.length !== 32) return undefined;
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    }

    decrypt(envelope: string): string | undefined {
        const key = this.resolveKey();
        if (!key || key.length !== 32) return undefined;
        try {
            const packed = Buffer.from(envelope, "base64");
            if (packed.length < 29) return undefined;
            const decipher = crypto.createDecipheriv("aes-256-gcm", key, packed.subarray(0, 12));
            decipher.setAuthTag(packed.subarray(12, 28));
            return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8");
        } catch {
            return undefined;
        }
    }
}

/**
 * AES-GCM envelope with a random key held by the current user's OS credential
 * store: Secret Service on Linux, Keychain on macOS, and DPAPI CurrentUser on
 * Windows. No application-embedded or plaintext fallback key is used.
 */
export class SystemOutboxProtector implements OutboxProtector {
    private cachedKey?: Buffer;
    private readonly keyFile: string;
    private readonly cipher: AesGcmOutboxProtector;

    constructor(keyFile: string) {
        this.keyFile = keyFile;
        this.cipher = new AesGcmOutboxProtector(() => this.key());
    }

    encrypt(plaintext: string): string | undefined {
        return this.cipher.encrypt(plaintext);
    }

    decrypt(envelope: string): string | undefined {
        return this.cipher.decrypt(envelope);
    }

    private key(create = true): Buffer | undefined {
        if (this.cachedKey) return this.cachedKey;
        try {
            const stored = this.loadKey();
            if (stored) {
                if (stored.length !== 32) return undefined;
                this.cachedKey = stored;
                return stored;
            }
            if (!create) return undefined;
            const generated = crypto.randomBytes(32);
            if (!this.storeKey(generated)) return undefined;
            this.cachedKey = generated;
            return generated;
        } catch {
            return undefined;
        }
    }

    private loadKey(): Buffer | undefined {
        const account = os.userInfo().username || "current-user";
        if (process.platform === "linux") {
            try {
                const value = execFileSync("secret-tool", ["lookup", "service", "helena-execution-outbox", "account", account], {
                    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
                }).trim();
                return value ? Buffer.from(value, "base64") : undefined;
            } catch {
                return undefined;
            }
        }
        if (process.platform === "darwin") {
            try {
                // `security -i` reads the command from stdin. Avoid putting the
                // returned credential in another process's argv.
                const command = `find-generic-password -s "helena-execution-outbox" -a ${quoteSecurityArgument(account)} -w`;
                const value = execFileSync("security", ["-i"], {
                    encoding: "utf8", input: `${command}\n`, stdio: ["pipe", "pipe", "ignore"],
                }).trim();
                return value ? Buffer.from(value, "base64") : undefined;
            } catch {
                return undefined;
            }
        }
        if (process.platform === "win32" && fs.existsSync(this.keyFile)) {
            const protectedKey = fs.readFileSync(this.keyFile, "utf8").trim();
            const value = this.runDpapi("Unprotect", protectedKey);
            return value ? Buffer.from(value, "base64") : undefined;
        }
        return undefined;
    }

    private storeKey(key: Buffer): boolean {
        const account = os.userInfo().username || "current-user";
        const encoded = key.toString("base64");
        if (process.platform === "linux") {
            execFileSync("secret-tool", ["store", "--label=Helena execution outbox", "service", "helena-execution-outbox", "account", account], {
                input: encoded, stdio: ["pipe", "ignore", "ignore"],
            });
            return true;
        }
        if (process.platform === "darwin") {
            // The `-i` REPL receives the command through stdin so the key never
            // appears in the process list as a command-line argument.
            const command = `add-generic-password -U -s "helena-execution-outbox" -a ${quoteSecurityArgument(account)} -w ${encoded}`;
            execFileSync("security", ["-i"], {
                input: `${command}\n`, stdio: ["pipe", "ignore", "ignore"],
            });
            return true;
        }
        if (process.platform === "win32") {
            const protectedKey = this.runDpapi("Protect", encoded);
            if (!protectedKey) return false;
            fs.mkdirSync(path.dirname(this.keyFile), { recursive: true, mode: 0o700 });
            fs.writeFileSync(this.keyFile, protectedKey, { mode: 0o600 });
            return true;
        }
        return false;
    }

    private runDpapi(operation: "Protect" | "Unprotect", value: string): string | undefined {
        const safeValue = Buffer.from(value, "utf8").toString("base64");
        const script = [
            "Add-Type -AssemblyName System.Security;",
            "$encoded=[Console]::In.ReadToEnd().Trim();",
            "$b=[Convert]::FromBase64String($encoded);",
            `$r=[Security.Cryptography.ProtectedData]::${operation}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);`,
            "[Convert]::ToBase64String($r)",
        ].join("");
        return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
            encoding: "utf8", input: safeValue, stdio: ["pipe", "pipe", "ignore"],
        }).trim();
    }
}
