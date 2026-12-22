"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const tls = require("node:tls");
const { EventEmitter } = require("node:events");
const { fileMock } = require("./file-mock");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const source = path.join(root, "lib/client.js");
const { transfer } = require(path.join(root, "lib/transfer"));
const registerOptions = require(path.join(root, "lib/options-admin"));

// Isolate the asynchronous gate/HTTP boundary. Certificate trust is separately
// exercised by the unchanged full Advatek TLS profile suite and negative peers.
function isolatedClient(verifier) {
    const isolated = new Module(source, module); isolated.filename = source; isolated.paths = module.paths;
    const original = isolated.require.bind(isolated);
    isolated.require = name => name === "./advatek-tls" ? { createAdvatekProfile: () => ({}), connectVerifiedTLS: verifier } : original(name);
    isolated._compile(fs.readFileSync(source, "utf8"), source);
    return isolated.exports.PixLiteClient;
}
async function socketFor(server) {
    const socket = tls.connect({ host: "127.0.0.1", port: server.port, ca: server.ca, rejectUnauthorized: true });
    await new Promise((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); });
    return socket;
}
const options = server => ({ host: "127.0.0.1", port: server.port, secure: true, password: "gate-fixture", tlsProfile: "advatek", expectedMac: "AA:BB:CC:DD:EE:FF", opensslPath: path.resolve(".local/test-verifier"), timeoutMs: 1000 });

describe("Advatek transfer transport gate and shutdown", function() {
    let server, client;
    beforeEach(async () => { server = await fileMock(); });
    afterEach(async () => { client?.close(); await server.close(); });
    const request = (client, transport, id = 1, signal) => client.exchange("/v1.10/?user=oper&auth=fixture", { req: "fileList", id, params: { pattern: ["*"] } }, false, signal, { transport });
    it("sends zero HTTP while the verifier is pending and reuses only the released socket", async () => {
        let release, entered;
        const began = new Promise(resolve => { entered = resolve; });
        const Client = isolatedClient(() => new Promise(resolve => { release = resolve; entered(); }));
        client = new Client(options(server)); const transport = client.transferTransport();
        try {
            const result = request(client, transport); await began; assert.equal(server.requests.length, 0);
            release(await socketFor(server)); await result; await request(client, transport, 2);
            assert.equal(server.requests.length, 2); assert.equal(server.connections, 1);
        } finally { await transport.close(); }
        assert.equal(client.transports.size, 0); assert.equal(transport.sockets.size, 0);
    });
    for (const finish of ["reject", "late-socket"]) it("awaits verifier cleanup after cancellation: " + finish, async () => {
        let complete, fail, entered;
        const began = new Promise(resolve => { entered = resolve; });
        const Client = isolatedClient(() => new Promise((resolve, reject) => { complete = resolve; fail = reject; entered(); }));
        client = new Client(options(server)); const abort = new AbortController(), transport = client.transferTransport(abort.signal);
        const pending = request(client, transport, 1, abort.signal), rejected = assert.rejects(pending);
        await began; abort.abort(); await rejected;
        let closed = false; const stopped = transport.close().then(() => { closed = true; });
        await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false); assert.equal(client.transports.size, 1);
        if (finish === "reject") fail(new Error("fixture verifier cleanup settled")); else complete(await socketFor(server));
        await stopped; assert.equal(server.requests.length, 0); assert.equal(client.transports.size, 0); assert.equal(transport.sockets.size, 0);
    });
    it("verifies a replacement socket after the peer closes keepalive", async () => {
        let verifies = 0;
        const Client = isolatedClient(async () => { verifies++; return socketFor(server); });
        server.hook = (entry, req, res, json) => {
            if (entry.body?.req !== "fileList") return false;
            res.setHeader("Connection", "close"); json({ resp: "fileList", id: entry.body.id, result: { files: [] } }); return true;
        };
        client = new Client(options(server)); const transport = client.transferTransport();
        try { await request(client, transport); await request(client, transport, 2); assert.equal(verifies, 2); }
        finally { await transport.close(); }
    });
    it("retains incomplete verifier cleanup and refuses another operation", async () => {
        const Client = isolatedClient(async () => { const e = new Error("cleanup fixture"); e.code = "tls_verifier"; e.cleanupIncomplete = true; throw e; });
        client = new Client(options(server)); const transport = client.transferTransport();
        await assert.rejects(request(client, transport)); await assert.rejects(transport.close(), { code: "cleanup_incomplete" });
        assert.equal(client.cleanupIncomplete, true); assert.equal(server.requests.length, 0);
        await assert.rejects(client.session("transfer", undefined, async () => ({})), { code: "cleanup_incomplete" });
    });
    it("uses the real Advatek verifier and sends no HTTP with an unrelated certificate", async function() {
        this.timeout(10000);
        const { PixLiteClient } = require(source);
        client = new PixLiteClient({ ...options(server), timeoutMs: 7000, allowUpload: true,
            opensslPath: process.env.PIXLITE_TEST_OPENSSL || (process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\openssl.exe" : "/usr/bin/openssl") });
        await assert.rejects(transfer(client, { action: "upload", file: "Untrusted.scn" }, Buffer.from("bytes")),
            error => error.code.startsWith("tls_") && error.outcome === "failed");
        assert.equal(server.requests.length, 0); assert.equal(client.transports.size, 0);
    });
});

describe("Advatek device options transport shutdown", function() {
    let server, client;
    beforeEach(async () => { server = await fileMock(); });
    afterEach(async () => { client?.close(); await server.close(); });

    function setup() {
        let handler;
        const controller = { type: "pixlite-controller", client };
        registerOptions({
            auth: { needsPermission: () => undefined },
            httpAdmin: { post: (route, permission, callback) => { handler = callback; } },
            nodes: { getNode: () => controller }
        });
        const response = new EventEmitter();
        Object.assign(response, {
            set() {},
            status(code) { this.statusCode = code; return this; },
            json(body) { this.body = body; }
        });
        return { response, pending: handler({ body: { controllerId: "controller", kind: "readings" } }, response) };
    }

    for (const stop of ["browser disconnect", "controller redeploy"]) it("keeps the lock until the verifier settles after " + stop, async () => {
        let fail, entered;
        const began = new Promise(resolve => { entered = resolve; });
        const Client = isolatedClient(({ signal }) => new Promise((resolve, reject) => { fail = reject; entered(signal); }));
        client = new Client(options(server));
        const { response, pending } = setup();
        const signal = await began;
        try {
            if (stop === "browser disconnect") {
                response.destroyed = true;
                response.emit("close");
            } else {
                client.close();
            }
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(signal.aborted, true);
            assert.equal(client.busy, true);
            assert.equal(server.requests.length, 0);
            assert.equal(response.body, undefined);
            if (!client.closed) await assert.rejects(client.session("media"), { code: "busy" });
        } finally {
            fail(new Error("fixture verifier cleanup settled"));
            await pending;
        }
        assert.equal(client.busy, false);
        assert.equal(client.transports.size, 0);
        assert.equal(server.requests.length, 0);
        if (client.closed) assert.equal(response.body?.code, "closed");
        else assert.equal(response.body, undefined);
    });

    it("reports incomplete verifier cleanup and refuses another refresh", async () => {
        const Client = isolatedClient(async () => {
            throw Object.assign(new Error("private TLS fixture details"), { cleanupIncomplete: true });
        });
        client = new Client(options(server));
        for (let i = 0; i < 2; i++) {
            const { response, pending } = setup();
            await pending;
            assert.equal(response.statusCode, 503);
            assert.equal(response.body?.code, "cleanup_incomplete");
            assert(!response.body.message.includes("private TLS fixture details"));
        }
        assert.equal(client.cleanupIncomplete, true);
        assert.equal(server.requests.length, 0);
    });
});
