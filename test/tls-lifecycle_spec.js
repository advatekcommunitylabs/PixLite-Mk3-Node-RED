"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const { execFileSync } = require("node:child_process");
const https = require("node:https");
const tls = require("node:tls");

const OPENSSL = process.env.PIXLITE_TEST_OPENSSL || (process.platform === "win32" ?
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe" : "/usr/bin/openssl");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const SOURCE_FILE = require.resolve(path.join(root, "lib/client"));
let directory;
let key;
let cert;

// These tests isolate the HTTP adapter's lifecycle. The deferred verifier is a
// test-only substitute, so success here does not establish certificate trust.
function isolatedClient(connectVerifiedTLS) {
    const isolated = new Module(SOURCE_FILE, module);
    isolated.filename = SOURCE_FILE;
    isolated.paths = module.paths;
    const originalRequire = isolated.require.bind(isolated);
    isolated.require = name => name === "./advatek-tls" ? {
        createAdvatekProfile() { return {}; }, connectVerifiedTLS
    } : originalRequire(name);
    isolated._compile(fs.readFileSync(SOURCE_FILE, "utf8"), SOURCE_FILE);
    return isolated.exports.PixLiteClient;
}

async function loopback(runTest) {
    let bytes = 0;
    let requests = 0;
    const sockets = new Set();
    const server = https.createServer({ key, cert }, (req) => {
        requests++;
        // Model a command whose HTTP request arrived but whose acknowledgement
        // was lost. The adapter must retain an unknown write outcome.
        req.socket.destroy();
    });
    server.on("secureConnection", socket => socket.on("data", chunk => { bytes += chunk.length; }));
    server.on("connection", socket => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        await runTest({ host: "127.0.0.1", port: server.address().port,
            bytes: () => bytes, requests: () => requests });
    } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
    }
}

async function fixtureSocket({ host, port }) {
    // This socket is only returned by the isolated test verifier. Production
    // verification remains in advatek-tls.js and has its own certificate tests.
    const socket = tls.connect({ host, port, rejectUnauthorized: false });
    await new Promise((resolve, reject) => {
        socket.once("secureConnect", resolve);
        socket.once("error", reject);
    });
    return socket;
}

function options(connection, timeoutMs = 100) {
    return { host: connection.host, port: connection.port, secure: true, tlsProfile: "advatek",
        opensslPath: OPENSSL, expectedMac: "00:11:22:33:44:55", password: "lifecycle-fixture-only", timeoutMs };
}

describe("Advatek TLS HTTP adapter lifecycle", function() {
    this.timeout(10000);

    before(function() {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "pixlite-tls-lifecycle-"));
        const keyFile = path.join(directory, "key.pem");
        const certFile = path.join(directory, "cert.pem");
        execFileSync(OPENSSL, ["req", "-new", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
            "-nodes", "-days", "2", "-subj", "/CN=loopback-fixture", "-keyout", keyFile, "-out", certFile],
        { windowsHide: true, stdio: "pipe" });
        key = fs.readFileSync(keyFile);
        cert = fs.readFileSync(certFile);
    });

    after(function() {
        if (!directory) return;
        const target = path.resolve(directory);
        assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
        assert.match(path.basename(target), /^pixlite-tls-lifecycle-[a-zA-Z0-9]+$/);
        fs.rmSync(target, { recursive: true, force: true });
    });

    for (const mode of ["deadline", "abort", "close", "late rejection"]) {
        it(`keeps HTTP private after ${mode} while verification is pending`, async function() {
            await loopback(async connection => {
                let complete;
                let entered;
                const started = new Promise(resolve => { entered = resolve; });
                const Client = isolatedClient(() => new Promise((resolve, reject) => {
                    complete = { resolve, reject };
                    entered();
                }));
                const client = new Client(options(connection));
                const controller = new AbortController();
                try {
                    const pending = client.exchange("/credential-fixture", { req: "playbackCtrl", id: 1, params: {} }, true, controller.signal);
                    const rejected = assert.rejects(pending, error => error.outcome === "failed");
                    await started;
                    if (mode === "abort") controller.abort();
                    if (mode === "close") client.close();
                    await rejected;
                    if (mode === "late rejection") {
                        const error = new Error("fixture verification failed");
                        error.code = "tls_trust";
                        complete.reject(error);
                        await new Promise(resolve => setImmediate(resolve));
                    } else {
                        const socket = await fixtureSocket(connection);
                        const closed = new Promise(resolve => socket.once("close", resolve));
                        complete.resolve(socket);
                        await closed;
                        assert.equal(socket.destroyed, true);
                    }
                    assert.equal(connection.bytes(), 0);
                    assert.equal(connection.requests(), 0);
                    assert.equal(client.active.size, 0);
                    assert.equal(client.transports.size, 0);
                } finally { client.close(); }
            });
        });
    }

    it("retains unknown after a released write loses its response without replay", async function() {
        await loopback(async connection => {
            const Client = isolatedClient(fixtureSocket);
            const client = new Client(options(connection, 2000));
            try {
                await assert.rejects(client.exchange("/credential-fixture", { req: "playbackCtrl", id: 1, params: {} }, true),
                    error => error.outcome === "unknown");
                assert.equal(connection.requests(), 1);
                assert(connection.bytes() > 0);
                assert.equal(client.active.size, 0);
                assert.equal(client.transports.size, 0);
            } finally { client.close(); }
        });
    });
});
