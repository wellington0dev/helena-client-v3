import os from "node:os";
import { config } from "./config.ts";
import { createDeviceIdentity, ensureDeviceCredential, loadDeviceIdentity, saveDeviceIdentity } from "./device-identity.ts";

export type PairingFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface DevicePairingOptions {
    fetch: PairingFetch;
    backendUrl?: string;
    displayName?: string;
    signal?: AbortSignal;
    wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

const PAIRING_POLL_MS = 2_500;
const abortError = () => new DOMException("Pareamento cancelado.", "AbortError");

/**
 * O servidor expira a solicitação pendente mas mantém `status: "pending"` até
 * outro `requestPairing` (e some da lista visual). Se o Client continuasse
 * consultando a solicitação vencida, a aprovação falharia para sempre e ele
 * ficaria preso até um reinício manual. Detecta a validade pelo `expiresAt`.
 */
function pairingExpired(expiresAt: unknown): boolean {
    if (typeof expiresAt !== "string") return false;
    const at = Date.parse(expiresAt);
    return Number.isFinite(at) && at <= Date.now();
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, milliseconds);
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortError());
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

async function json<T>(fetcher: PairingFetch, path: string, init?: RequestInit): Promise<T> {
    const response = await fetcher(path, init);
    if (!response.ok) throw new Error(`Falha no pareamento (${response.status}).`);
    return response.json() as Promise<T>;
}

/**
 * Creates or resumes the device's owner-scoped pairing request. The 256-bit
 * possession secret and generated credential stay on this Client; the browser
 * only receives the public device request and performs explicit approval.
 */
export async function pairDeviceAfterLogin(options: DevicePairingOptions): Promise<"paired" | "cancelled"> {
    const { fetch: fetcher, signal } = options;
    const backendUrl = options.backendUrl ?? config.backendUrl;
    const backendOrigin = new URL(backendUrl).origin;
    let identity = loadDeviceIdentity();
    if (identity && identity.backendUrl !== backendOrigin) {
        // A identidade guardada pertence a OUTRO servidor (ex.: pareamento local antigo
        // quando o daemon ainda apontava para localhost). A credencial do outro servidor
        // NUNCA pode ir para este — mas lançar aqui prendia o Client para sempre no
        // fallback de ticket de 60 s, sem nunca conseguir re-parear. Rotaciona para uma
        // identidade nova deste servidor e pede autorização normalmente.
        identity = createDeviceIdentity(backendUrl);
    }
    if (!identity) identity = createDeviceIdentity(backendUrl);
    if (signal?.aborted) return "cancelled";

    const statusPath = () => `/machines/devices/${encodeURIComponent(identity!.deviceId)}/pairing-status`;
    const requestFreshPairing = async (): Promise<void> => {
        const base = identity;
        if (!base) throw new Error("Identidade do dispositivo indisponível.");
        const request = await json<{ possessionSecret: string }>(fetcher, "/machines/devices/pairing-requests", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                deviceId: base.deviceId,
                displayName: options.displayName ?? config.machineName ?? os.hostname(),
            }),
            signal,
        });
        identity = { ...base, possessionSecret: request.possessionSecret };
        saveDeviceIdentity(identity);
    };

    let statusResponse = await fetcher(statusPath(), { signal });
    if (statusResponse.ok) {
        const current = await statusResponse.json() as { status: string; expiresAt?: string };
        if (current.status === "active" && identity.credential) return "paired";
        if (current.status === "revoked" || current.status === "rejected") {
            identity = createDeviceIdentity(backendUrl);
        } else if (current.status === "expired" || (current.status === "pending" && pairingExpired(current.expiresAt))) {
            // Solicitação vencida: reabre com o MESMO deviceId (o servidor reusa a linha).
            identity = { ...identity, possessionSecret: undefined };
            saveDeviceIdentity(identity);
        }
    } else if (statusResponse.status !== 404) {
        throw new Error(`Não foi possível verificar o pareamento (${statusResponse.status}).`);
    } else if (identity.credential || identity.possessionSecret) {
        // A 404 on the authenticated owner-scoped route means this identity belongs to another account
        // (or was removed). Never reuse its credential/proof for this login.
        identity = createDeviceIdentity(backendUrl);
    }
    if (signal?.aborted) return "cancelled";

    if (!identity.possessionSecret && !identity.credential) await requestFreshPairing();

    while (!signal?.aborted) {
        statusResponse = await fetcher(statusPath(), { signal });
        if (statusResponse.status === 404) {
            // The record may have been revoked and its identity rotated above; a missing request is not approval.
            throw new Error("A solicitação de pareamento não está mais disponível.");
        }
        if (!statusResponse.ok) throw new Error(`Não foi possível consultar o pareamento (${statusResponse.status}).`);
        const status = await statusResponse.json() as { status: string; expiresAt?: string };
        if (status.status === "active" && identity.credential) return "paired";
        if (status.status === "rejected" || status.status === "revoked") {
            throw new Error("O pareamento foi recusado. Faça login novamente para solicitar autorização.");
        }
        if (status.status === "expired" || (status.status === "pending" && pairingExpired(status.expiresAt))) {
            // A janela de autorização venceu sem resposta. Consultar a solicitação morta faria a
            // aprovação no navegador falhar para sempre; reabre com o MESMO deviceId e continua.
            identity = { ...identity, possessionSecret: undefined };
            saveDeviceIdentity(identity);
            await requestFreshPairing();
            continue;
        }
        if (status.status === "approved") {
            if (!identity.possessionSecret) throw new Error("A prova de posse local não está disponível.");
            identity = ensureDeviceCredential(identity);
            await json(fetcher, `/machines/devices/${encodeURIComponent(identity.deviceId)}/activate`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ credential: identity.credential, possessionSecret: identity.possessionSecret }),
                signal,
            });
            identity = { ...identity, possessionSecret: undefined };
            saveDeviceIdentity(identity);
            return "paired";
        }
        await (options.wait ?? wait)(PAIRING_POLL_MS, signal);
    }
    return "cancelled";
}
