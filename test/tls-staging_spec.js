"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { X509Certificate } = require("node:crypto");
const SOURCE_FILE = process.env.PIXLITE_TEST_TLS || path.resolve(__dirname, "../lib/advatek-tls.js");
const SOURCE = fs.readFileSync(SOURCE_FILE, "utf8");
const { fixtures, read } = require("./advatek-fixture");
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function isolated({ phase = "root", synchronous = false, cancel = false, fail = true, hold = false, lateCancel = false, clock = false } = {}) {
    const { root, issuer } = fixtures();
    const leaf = read("valid.pem");
    const fingerprint = new X509Certificate(root).fingerprint256.replaceAll(":", "");
    const source = SOURCE.replace(/const ROOT_SHA256 = "[A-F0-9]+";/, 'const ROOT_SHA256 = "' + fingerprint + '";');
    const gate = deferred(), controller = new AbortController(), state = { writes: [], removals: [], children: 0, sockets: 0, siblingSettled: false, done: false, now: 0 };
    const pending = [];
    function writeFile(file, data, options) {
        const name = path.basename(file); state.writes.push({ name, options });
        if (!fail && !cancel) return Promise.resolve();
        const first = phase === "root" ? "root.pem" : "leaf.pem";
        const sibling = phase === "root" ? "openssl.cnf" : "issuer.pem";
        if (hold && (name === first || name === sibling)) return gate.promise.then(() => { state.siblingSettled = true; });
        if (cancel && lateCancel && name === sibling) return gate.promise.then(() => { state.siblingSettled = true; });
        if (cancel && (name === first || name === sibling)) {
            return new Promise((resolve, reject) => {
                const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                if (options.signal?.aborted) abort(); else options.signal?.addEventListener("abort", abort, { once: true });
                pending.push(resolve);
            });
        }
        if (name === first) { if (synchronous) throw new Error("synthetic write failure"); return Promise.reject(new Error("synthetic write failure")); }
        if (name === sibling) return gate.promise.then(() => { state.siblingSettled = true; });
        return Promise.resolve();
    }
    function execFile(file, args, options, callback) {
        state.children++; const child = new EventEmitter();
        globalThis.queueMicrotask(() => { callback(null, args[0] === "version" ? "OpenSSL 3.5.7" : "", ""); child.emit("close", 0, null); });
        return child;
    }
    function connect() {
        state.sockets++; const socket = new EventEmitter(); socket.destroyed = false;
        socket.destroy = () => { socket.destroyed = true; };
        const rootPeer = { raw: new X509Certificate(root).raw }; rootPeer.issuerCertificate = rootPeer;
        const issuerPeer = { raw: new X509Certificate(issuer).raw, issuerCertificate: rootPeer };
        socket.getPeerCertificate = () => ({ raw: new X509Certificate(leaf).raw, issuerCertificate: issuerPeer });
        globalThis.queueMicrotask(() => socket.emit("secureConnect")); return socket;
    }
    const m = new Module(SOURCE_FILE, module); m.filename = SOURCE_FILE; m.paths = module.paths;
    const original = m.require.bind(m);
    m.require = name => name === "node:fs/promises" ? {
        mkdtemp: async prefix => prefix + "fake", writeFile,
        rm: async () => { state.removals.push({ siblingSettled: state.siblingSettled }); }
    } : name === "node:child_process" ? { execFile } : name === "node:tls" ? { connect } : name === "node:perf_hooks" && clock ? { performance: { now: () => state.now } } : original(name);
    m._compile(source, SOURCE_FILE);
    const profile = m.exports.createAdvatekProfile({ expectedMac: "001122334455", opensslPath: path.resolve("fake-openssl"), ca: root });
    const operation = m.exports.connectVerifiedTLS({ host: "offline.invalid", port: 4443, profile, signal: controller.signal }).then(value => { state.done = true; state.value = value; }, error => { state.done = true; state.error = error; });
    return { state, controller, operation, release() { gate.resolve(); for (const resolve of pending) resolve(); } };
}
async function rejectsAfterSibling(phase, synchronous = false) {
    const h = isolated({ phase, synchronous });
    try {
        await turn();
        const sibling = phase === "root" ? "openssl.cnf" : "issuer.pem";
        assert(h.state.writes.some(row => row.name === sibling), "The sibling write must be started even if the first throws synchronously");
        assert.equal(h.state.done, false, "Failure cannot settle while a sibling staging write remains pending");
        assert.equal(h.state.removals.length, 0, "Cleanup cannot race the pending staging write");
        h.release(); await h.operation;
        assert.equal(h.state.error?.code, "tls_verifier");
        assert(h.state.removals.length > 0); assert(h.state.removals.every(row => row.siblingSettled));
    } finally { h.release(); await h.operation; }
}
describe("TLS staging settlement", function() {
    before(function() { this.timeout(15000); fixtures(); });
    it("waits for the config write after initial root staging rejects", () => rejectsAfterSibling("root"));
    it("waits for the issuer write after leaf staging rejects", () => rejectsAfterSibling("leaf"));
    it("starts and settles the sibling after a synchronous staging throw", () => rejectsAfterSibling("root", true));
    it("signals both writes and preserves cancellation before cleanup", async function() {
        const h = isolated({ cancel: true });
        try {
            await turn(); assert.equal(h.state.writes.length, 2);
            assert(h.state.writes.every(row => row.options.signal instanceof AbortSignal), "Every staging write receives the acceptance signal");
            h.controller.abort(); await turn();
            assert.equal(h.state.done, true); assert.equal(h.state.error?.code, "cancelled"); assert.equal(h.state.sockets, 0);
        } finally { h.release(); await h.operation; }
    });
    it("rechecks the absolute deadline after pending staging writes settle", async function() {
        const h = isolated({ hold: true, clock: true });
        try {
            await turn(); assert.equal(h.state.writes.length, 2); assert.equal(h.state.done, false);
            h.state.now = 5001; h.release(); await h.operation;
            assert.equal(h.state.error?.code, "tls_verifier"); assert.equal(h.state.sockets, 0);
            assert(h.state.removals.length > 0 && h.state.removals.every(row => row.siblingSettled));
        } finally { h.release(); await h.operation; }
    });
    it("waits for a late sibling that ignores best-effort cancellation", async function() {
        const h = isolated({ cancel: true, lateCancel: true });
        try {
            await turn(); h.controller.abort(); await turn();
            assert.equal(h.state.done, false); assert.equal(h.state.removals.length, 0);
            h.release(); await h.operation;
            assert.equal(h.state.error?.code, "cancelled"); assert.equal(h.state.sockets, 0);
            assert(h.state.removals.length > 0 && h.state.removals.every(row => row.siblingSettled));
        } finally { h.release(); await h.operation; }
    });
    it("retains exclusive writes and normal verified socket release", async function() {
        const h = isolated({ fail: false }); await h.operation;
        assert.ifError(h.state.error); assert(h.state.value); assert.equal(h.state.value.destroyed, false);
        assert.deepEqual(h.state.writes.map(row => row.name), ["root.pem", "openssl.cnf", "leaf.pem", "issuer.pem"]);
        assert(h.state.writes.every(row => row.options.flag === "wx" && row.options.mode === 0o600 && row.options.signal instanceof AbortSignal));
        h.state.value.destroy();
    });
});
