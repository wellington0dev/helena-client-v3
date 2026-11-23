import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { UnsafeMcpUrlError, validateMcpHttpUrl, mcpListTools } from "./mcp-connection-client.ts";

/** Porta efêmera num host loopback — o dono pode apontar MCP local para 127.0.0.1 de propósito. */
function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, "127.0.0.1", () => {
            const port = (server.address() as AddressInfo).port;
            resolve({ server, url: `http://127.0.0.1:${port}` });
        });
    });
}

function close(server: http.Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

test("D3: valida esquema e rejeita credenciais embutidas, mas preserva URLs locais legítimas", () => {
    assert.equal(validateMcpHttpUrl("http://127.0.0.1:3000/mcp").origin, "http://127.0.0.1:3000");
    assert.equal(validateMcpHttpUrl("https://mcp.exemplo.com/sse").protocol, "https:");
    assert.throws(() => validateMcpHttpUrl("file:///etc/passwd"), (e) => e instanceof UnsafeMcpUrlError && e.code === "unsafe_scheme");
    assert.throws(() => validateMcpHttpUrl("gopher://127.0.0.1/1"), (e) => e instanceof UnsafeMcpUrlError && e.code === "unsafe_scheme");
    assert.throws(() => validateMcpHttpUrl("http://user:pass@127.0.0.1/mcp"), (e) => e instanceof UnsafeMcpUrlError && e.code === "embedded_credentials");
    assert.throws(() => validateMcpHttpUrl("nao-e-uma-url"), (e) => e instanceof UnsafeMcpUrlError && e.code === "invalid_url");
});

test("D3: redirect 3xx NÃO é seguido e o Authorization nunca chega ao host de destino", async () => {
    let trapHits = 0;
    let sawAuth = false;
    const trap = await listen((_req, res) => {
        trapHits++;
        res.writeHead(200).end("trap");
    });
    const origin = await listen((req, res) => {
        if (req.headers.authorization?.includes("SEGREDO")) sawAuth = true;
        // Redirect para OUTRO host/porta — exatamente o vetor SSRF por reenvio de header.
        res.writeHead(302, { Location: `${trap.url}/metadata` }).end();
    });

    try {
        await assert.rejects(() => mcpListTools(`${origin.url}/mcp`, "SEGREDO"));
    } finally {
        await close(origin.server);
        await close(trap.server);
    }

    assert.equal(sawAuth, true, "o teste é válido só se o header chegou ao host original");
    assert.equal(trapHits, 0, "o redirect não pode ser seguido, senão o Bearer vazaria para outro host");
});
