"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const SOURCE_FILE = process.env.PIXLITE_TEST_TLS || require.resolve("../lib/advatek-tls.js");
assert(path.isAbsolute(SOURCE_FILE), "TLS test source must be an absolute path");
const SOURCE = fs.readFileSync(SOURCE_FILE, "utf8");
const ROOT_PIN = SOURCE.match(/const ROOT_SHA256 = "([A-F0-9]+)";/)[1];
const MAC = "001122334455";
const ROOT = "-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----\n";

// This isolated instance tests deadline decisions with a controlled monotonic
// clock. Every process, socket and filesystem operation is replaced. Existing
// profile tests exercise real certificates, ACL scripts and OpenSSL separately.
function gate({ durations = {}, spawnCost = 0, cancelAt, cleanupError = false, ignoreAbortCallback = false } = {}) {
    let clock = 0;
    const calls = [], sockets = [], writes = [], directories = new Set(), timers = new Set();
    const caller = new AbortController();
    const state = { calls, sockets, writes, directories, caller };
    const move = stage => {
        clock += durations[stage] || 0;
        if (cancelAt === stage) caller.abort();
    };
    class Certificate {
        constructor(raw) {
            this.ca = String(raw) !== "leaf";
            this.fingerprint256 = this.ca ? ROOT_PIN : "11";
            this.subject = this.ca ? "CN=Synthetic root" : "CN=" + MAC;
            this.keyUsage = this.ca ? undefined : ["2.5.29.37.0"];
            this.publicKey = {};
        }
        checkIssued() { return true; }
        verify() { return true; }
        toString() { return ROOT; }
    }
    const rootPeer = { raw: Buffer.from("root") };
    rootPeer.issuerCertificate = rootPeer;
    const fakeTLS = {
        connect(options) {
            const socket = new EventEmitter();
            socket.alpnProtocol = "http/1.1";
            socket.destroyed = false;
            socket.destroy = () => {
                if (!socket.destroyed) { socket.destroyed = true; socket.emit("close"); }
            };
            socket.getPeerCertificate = () => ({ raw: Buffer.from("leaf"), issuerCertificate: rootPeer });
            sockets.push(socket);
            state.tcpAt = clock;
            assert.equal(options.rejectUnauthorized, false);
            Promise.resolve().then(() => { move("handshake"); if (!socket.destroyed) socket.emit("secureConnect"); });
            return socket;
        }
    };
    const fakeProcesses = {
        execFile(file, args, options, callback) {
            const cleanup = args[0] === "-NoLogo" && !options.signal;
            const stage = args[0] === "-NoLogo" ? (cleanup ? "failed cleanup" : "setup") : args[0];
            const child = new EventEmitter();
            const row = { stage, options, args, at: clock, closed: false };
            calls.push(row);
            if (stage === "setup") directories.add(options.env.PIXLITE_TLS_PRIVATE_DIRECTORY);
            clock += stage === "setup" ? spawnCost : 0;
            Promise.resolve().then(() => {
                move(stage);
                let error;
                if (options.signal?.aborted && !ignoreAbortCallback) error = Object.assign(new Error("synthetic abort"), { code: "ABORT_ERR" });
                if (cleanup && cleanupError) error = Object.assign(new Error("synthetic cleanup timeout"), { killed: true });
                if (cleanup && !error) directories.delete(options.env.PIXLITE_TLS_PRIVATE_DIRECTORY);
                row.callbackCode = error?.code;
                callback(error, stage === "version" ? "OpenSSL 3.5.9" : "", "");
                row.closed = true;
                child.emit("close", error ? null : 0, error ? "SIGTERM" : null);
            });
            return child;
        }
    };
    const fakeFS = {
        async mkdtemp() { throw new Error("Windows setup must be exercised"); },
        async writeFile(file, value, options) { writes.push({ file, value, options }); move("write"); },
        async rm(directory) { move("remove"); directories.delete(directory); }
    };
    const fakeRequire = name => {
        if (name === "node:tls") return fakeTLS;
        if (name === "node:child_process") return fakeProcesses;
        if (name === "node:fs/promises") return fakeFS;
        if (name === "node:fs") return { readFileSync() { throw new Error("Explicit synthetic root required"); } };
        if (name === "node:crypto") return { ...crypto, X509Certificate: Certificate };
        if (name === "node:perf_hooks") return { performance: { now: () => clock } };
        if (name === "node:os") return { homedir: () => path.dirname(SOURCE_FILE), tmpdir: () => path.dirname(SOURCE_FILE) };
        assert.equal(name, "node:path", "Unexpected production dependency must not access real I/O");
        return path;
    };
    fakeRequire.resolve = name => require.resolve(name, { paths: [path.dirname(SOURCE_FILE)] });
    const isolated = { exports: {} };
    vm.runInNewContext(SOURCE, {
        require: fakeRequire, module: isolated, exports: isolated.exports, Buffer, AbortController,
        process: { platform: "win32", env: { SystemRoot: path.parse(SOURCE_FILE).root } },
        setTimeout(callback, delay) {
            // Deliberately withhold every timer callback. Only monotonic checks
            // can reject elapsed acceptance deadlines in these tests.
            const timer = { callback, delay };
            timers.add(timer);
            return timer;
        },
        clearTimeout(timer) { timers.delete(timer); }
    }, { filename: SOURCE_FILE });
    const api = isolated.exports;
    const profile = api.createAdvatekProfile({ expectedMac: MAC, opensslPath: SOURCE_FILE, ca: ROOT });
    state.run = () => api.connectVerifiedTLS({ host: "127.0.0.1", port: 4443, profile, signal: caller.signal });
    state.now = () => clock;
    state.pendingTimers = () => timers.size;
    return state;
}

async function rejected(state, code = "tls_verifier", cleanupIncomplete = false) {
    await assert.rejects(state.run(), error => {
        assert.equal(error.code, code);
        assert.equal(Boolean(error.cleanupIncomplete), cleanupIncomplete);
        return true;
    });
    assert(state.sockets.every(socket => socket.destroyed));
    assert.equal(state.pendingTimers(), 0);
}

describe("Advatek TLS monotonic acceptance deadline", function() {
    it("allows 3.5 seconds of setup followed by all verification stages below five seconds", async function() {
        const state = gate({ durations: { setup: 3500, version: 100, handshake: 300, verify: 200, x509: 100, remove: 100 } });
        const socket = await state.run();
        assert.equal(socket.destroyed, false);
        assert.equal(state.now(), 4300);
        assert.deepEqual(state.calls.map(row => row.stage), ["setup", "version", "verify", "x509"]);
        assert.equal(state.calls[0].options.timeout, 4000);
        assert(state.calls.slice(1).every(row => row.options.timeout <= 1500));
        assert.equal(state.writes.length, 4);
        assert.equal(state.directories.size, 0);
        assert.equal(state.pendingTimers(), 0);
        assert(state.calls[2].args.includes("-x509_strict"));
        assert(state.calls[2].args.includes("-policy_check"));
        assert(state.calls[2].args.includes("-trusted"));
        socket.destroy();
    });

    it("clamps each subprocess to the remaining acceptance budget after launch cost", async function() {
        const state = gate({ spawnCost: 800, durations: { setup: 3500, version: 100, handshake: 100, verify: 150, x509: 100, remove: 100 } });
        const socket = await state.run();
        assert.deepEqual(state.calls.map(row => row.options.timeout), [4000, 700, 500, 350]);
        assert.equal(state.now(), 4850);
        socket.destroy();
    });

    it("rejects successful setup after expiry even when the overall timer never runs", async function() {
        const state = gate({ durations: { setup: 5100 } });
        await rejected(state);
        assert.equal(state.sockets.length, 0);
        assert.equal(state.writes.length, 0);
        assert.deepEqual(state.calls.map(row => row.stage), ["setup", "failed cleanup"]);
        assert.equal(state.calls[1].options.timeout, 3000);
        assert.equal(state.calls[1].options.signal, undefined);
        assert.equal(state.calls[0].closed, true);
        assert.equal(state.directories.size, 0);
    });

    it("aborts the observed setup child when synchronous launch consumes the whole budget", async function() {
        const state = gate({ spawnCost: 5100 });
        await rejected(state);
        assert.equal(state.calls[0].options.signal.aborted, true);
        assert.equal(state.calls[0].closed, true);
        assert.equal(state.calls[1].stage, "failed cleanup");
        assert.equal(state.writes.length, 0);
        assert.equal(state.sockets.length, 0);
    });

    it("does not start TLS after a late successful OpenSSL version callback", async function() {
        const state = gate({ durations: { setup: 100, version: 4900 } });
        await rejected(state);
        assert.equal(state.sockets.length, 0);
        assert.deepEqual(state.calls.map(row => row.stage), ["setup", "version"]);
    });

    it("does not start the next subprocess after certificate writes consume the budget", async function() {
        const state = gate({ durations: { write: 2500 } });
        await rejected(state);
        assert.deepEqual(state.calls.map(row => row.stage), ["setup"]);
        assert.equal(state.writes.length, 2);
        assert.equal(state.sockets.length, 0);
    });

    it("rejects a handshake reaching the absolute deadline before certificate work", async function() {
        const state = gate({ durations: { setup: 100, version: 100, handshake: 4800 } });
        await rejected(state);
        assert.deepEqual(state.calls.map(row => row.stage), ["setup", "version"]);
        assert.equal(state.writes.length, 2);
    });

    it("rejects a late successful chain verification callback before the extension check", async function() {
        const state = gate({ durations: { setup: 100, verify: 4900 } });
        await rejected(state);
        assert.deepEqual(state.calls.map(row => row.stage), ["setup", "version", "verify"]);
    });

    it("rejects a late successful extension check before socket release", async function() {
        const state = gate({ durations: { setup: 100, x509: 4900 } });
        await rejected(state);
        assert.equal(state.calls.at(-1).stage, "x509");
    });

    it("rejects expiry during final directory removal after all certificate checks passed", async function() {
        const state = gate({ durations: { setup: 100, remove: 4900 } });
        await rejected(state);
        assert.deepEqual(state.calls.map(row => row.stage), ["setup", "version", "verify", "x509"]);
        assert.equal(state.directories.size, 0);
    });

    it("preserves caller cancellation when successful setup returns late", async function() {
        const state = gate({ durations: { setup: 100 }, cancelAt: "setup", ignoreAbortCallback: true });
        await rejected(state, "cancelled");
        assert.equal(state.calls[0].callbackCode, undefined);
        assert.equal(state.sockets.length, 0);
        assert.equal(state.writes.length, 0);
        assert.equal(state.calls.at(-1).stage, "failed cleanup");
    });

    it("rejects a successful verifier callback received after caller cancellation", async function() {
        const state = gate({ cancelAt: "verify", ignoreAbortCallback: true });
        await rejected(state, "cancelled");
        assert.equal(state.calls.at(-1).stage, "verify");
        assert.equal(state.calls.at(-1).callbackCode, undefined);
    });

    it("preserves cancellation during final removal and never releases its verified socket", async function() {
        const state = gate({ cancelAt: "remove" });
        await rejected(state, "cancelled");
        assert.equal(state.calls.at(-1).stage, "x509");
        assert.equal(state.directories.size, 0);
    });

    it("retains incomplete cleanup reporting after setup expiry without releasing a socket", async function() {
        const state = gate({ durations: { setup: 5100 }, cleanupError: true });
        await rejected(state, "tls_verifier", true);
        assert.equal(state.directories.size, 1);
        assert.equal(state.sockets.length, 0);
        assert.equal(state.writes.length, 0);
        assert.equal(state.calls.at(-1).options.timeout, 3000);
    });
});
