"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const childProcess = require("node:child_process");
const { X509Certificate } = require("node:crypto");
const https = require("node:https");
const { EventEmitter } = require("node:events");
const SOURCE_FILE = process.env.PIXLITE_TEST_TLS || require.resolve("../lib/advatek-tls.js");
assert(path.isAbsolute(SOURCE_FILE), "TLS test source must be an absolute path");
const production = require(SOURCE_FILE);

const SOURCE = fs.readFileSync(SOURCE_FILE, "utf8");
const { OPENSSL, MAC, DIRECTORY, read, fixtures } = require("./advatek-fixture");
let fixture;

// Test modules replace their trust anchor and optional process/deadline hooks
// in memory; production exposes no trust-anchor override.
function testModule(root = fixture.root, { execFile, tlsConnect, totalTimeout, closeTimeout, cleanupTimeout, inspectAclScript = false } = {}) {
    const fingerprint = new X509Certificate(root).fingerprint256.replaceAll(":", "");
    let source = SOURCE.replace(/const ROOT_SHA256 = "[A-F0-9]+";/, `const ROOT_SHA256 = "${fingerprint}";`);
    if (totalTimeout) source = source.replace("const TOTAL_TIMEOUT_MS = 5000;", `const TOTAL_TIMEOUT_MS = ${totalTimeout};`);
    if (closeTimeout) source = source.replace("const SETUP_CLOSE_TIMEOUT_MS = 3000;", `const SETUP_CLOSE_TIMEOUT_MS = ${closeTimeout};`);
    if (cleanupTimeout) source = source.replace("const FAILED_SETUP_CLEANUP_TIMEOUT_MS = 3000;", `const FAILED_SETUP_CLEANUP_TIMEOUT_MS = ${cleanupTimeout};`);
    if (inspectAclScript) source += "\nmodule.exports.testAclScript = PRIVATE_DIRECTORY_COMMON; module.exports.testSetupScript = PRIVATE_BASE_SCRIPT + ';' + PRIVATE_CHILD_SCRIPT; module.exports.testCleanupScript = FAILED_SETUP_CLEANUP_SCRIPT;\n";
    const isolated = new Module(SOURCE_FILE, module);
    isolated.filename = SOURCE_FILE;
    isolated.paths = module.paths;
    const originalRequire = isolated.require.bind(isolated);
    isolated.require = name => name === "node:child_process" && execFile ? { execFile } :
        name === "node:tls" && tlsConnect ? { connect: tlsConnect } : originalRequire(name);
    isolated._compile(source, SOURCE_FILE);
    return isolated.exports;
}

async function server(runTest, { cert = fixture.cert(), key = fixture.key, maxVersion } = {}) {
    const sockets = new Set();
    let bytes = 0;
    let requests = 0;
    let connections = 0;
    const server = https.createServer({ key, cert, maxVersion, ciphers: "DEFAULT:@SECLEVEL=0" }, (req, res) => {
        requests++;
        res.end("ok");
    });
    server.on("secureConnection", socket => socket.on("data", chunk => { bytes += chunk.length; }));
    server.on("connection", socket => { connections++; sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        await runTest({ host: "127.0.0.1", port: server.address().port,
            bytes: () => bytes, requests: () => requests, connections: () => connections });
    } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
    }
}

function profile(api, { expectedMac = MAC, ca = fixture.root, opensslPath = OPENSSL } = {}) {
    return api.createAdvatekProfile({ expectedMac, ca, opensslPath });
}
async function failWithoutHTTP(api, connection, expected, options = {}) {
    await assert.rejects(api.connectVerifiedTLS({ ...connection, profile: profile(api, options), signal: options.signal }), error => {
        assert.equal(error.message, error.code);
        return error.code === expected;
    });
    assert.equal(connection.bytes(), 0);
    assert.equal(connection.requests(), 0);
}
async function sendHTTP(socket) {
    await new Promise((resolve, reject) => {
        socket.once("error", reject);
        socket.once("end", resolve);
        socket.resume();
        socket.write("GET /ver HTTP/1.1\r\nHost: fixture\r\nConnection: close\r\n\r\n");
    });
}

function encodedScript(args, suffix) {
    const changed = [...args];
    changed[changed.length - 1] = Buffer.from(Buffer.from(changed.at(-1), "base64").toString("utf16le") + suffix, "utf16le").toString("base64");
    return changed;
}

function removeTestCandidate(candidate) {
    const base = path.resolve(require("node:os").homedir(), ".pixlite-mk3-tls");
    const resolved = path.resolve(candidate);
    assert.equal(path.dirname(resolved).toLowerCase(), base.toLowerCase());
    assert.match(path.basename(resolved), /^pixlite-mk3-tls-[a-f0-9]{32}$/);
    // Test-owned public marker only. Never recurse over failed-setup material.
    const marker = path.join(resolved, "fixture.txt");
    if (fs.existsSync(marker)) fs.unlinkSync(marker);
    if (fs.existsSync(resolved)) fs.rmdirSync(resolved);
}

describe("isolated Advatek TLS profile", function() {
    this.timeout(15000);
    before(function() { fixture = fixtures(); });

    it("gates a real Operator WebSocket upgrade and blocks a replacement with another MAC", async function() {
        this.timeout(30000);
        const { clientModule, controller, waitFor } = require("./operator-fixture");
        const { PixLiteClient } = clientModule(testModule());
        const bench = await controller({ key: fixture.key, cert: fixture.cert() });
        const client = new PixLiteClient({ ...bench.options, opensslPath: OPENSSL, ca: fixture.root });
        try {
            client.operator.start();
            await waitFor(() => client.operator.state === "ready" || client.operator.blocked, 14000);
            assert.equal(client.operator.state, "ready");
            assert.equal(bench.upgrades.length, 1);
            assert.deepEqual(bench.requests.map(item => item.req), ["constantRead"]);
            assert.equal((await client.run({ action: "status", req: "statusRead", params: { path: [""] }, write: false })).payload.mode, "live");
            await client.close();
            const wrong = new PixLiteClient({ ...bench.options, expectedMac: "AA:BB:CC:DD:EE:FF", opensslPath: OPENSSL, ca: fixture.root });
            try {
                wrong.operator.start();
                await waitFor(() => wrong.operator.blocked, 9000);
                assert.equal(wrong.operator.state, "tls_identity");
                assert.deepEqual(bench.paths, ["/ver"]);
                assert.equal(bench.upgrades.length, 1);
            } finally { await wrong.close(); }
        } finally {
            await client.close();
            await bench.close();
        }
    });

    it("runs existing command and read nodes through one verified WSS connection until unload", async function() {
        this.timeout(30000);
        const helper = require("node-red-node-test-helper");
        const { clientModule, nodesModule, controller, waitFor } = require("./operator-fixture");
        const nodes = nodesModule(clientModule(testModule()));
        helper.init(process.env.PIXLITE_TEST_NODE_RED || require.resolve("node-red"));
        const bench = await controller({ key: fixture.key, cert: fixture.cert() });
        const settings = { ...bench.options, type: "pixlite-controller", opensslPath: OPENSSL, ca: fixture.root.toString() };
        delete settings.password;
        const flow = [
            { id: "flow", type: "tab" }, { ...settings, id: "device" }, { ...settings, id: "duplicate" },
            { id: "cue", type: "pixlite-command", action: "scene", count: 0, fadeMs: 0, file: "Cue.scn", controller: "device" },
            { id: "pause", type: "pixlite-command", action: "pause", fadeMs: 0, controller: "device" },
            { id: "read", type: "pixlite-read", action: "status", controller: "device" },
            { id: "duplicateRead", type: "pixlite-read", action: "status", controller: "duplicate" },
            { id: "out", type: "helper" }
        ];
        for (const node of flow.slice(3)) Object.assign(node, { z: "flow", x: 200, y: 100, wires: node.id === "out" ? [] : [["out"]] });
        await helper.startServer();
        try {
            await helper.load(nodes, flow, { device: { password: bench.options.password }, duplicate: { password: bench.options.password } });
            const client = helper.getNode("device").client;
            assert.equal(helper.getNode("duplicate").configError.code, "duplicate_controller");
            await waitFor(() => client.operator.state === "ready", 15000);
            assert.deepEqual(bench.requests.map(body => body.req), ["constantRead"]);
            const outputs = [];
            helper.getNode("out").on("input", msg => outputs.push(msg));
            for (const id of ["cue", "pause", "read"]) {
                const next = outputs.length + 1;
                helper.getNode(id).receive({ payload: true, pixlite: { expiresAt: Date.now() + 5000 } });
                await waitFor(() => outputs.length === next);
            }
            assert.deepEqual(outputs.map(msg => msg.pixlite.outcome), ["acknowledged", "acknowledged", "observed"]);
            assert.deepEqual(bench.requests.map(body => body.req), ["constantRead", "modePlayback", "playbackCtrl", "statusRead"]);
            assert.equal(bench.upgrades.length, 1);
            assert.deepEqual(bench.paths, ["/ver"]);
            assert(!JSON.stringify(outputs).includes(client.auth));
            await helper.clearFlows();
            await waitFor(() => bench.socket.readyState === 3);
            assert.equal(client.transports.size, 0);
            assert.equal(client.operator.timer, undefined);
        } finally {
            await helper.unload();
            await helper.stopServer();
            await bench.close();
        }
    });

    it("constructs an opaque production profile without running an executable", function() {
        const result = production.createAdvatekProfile({ expectedMac: "00:11:22:33:44:55", opensslPath: path.resolve("absent-openssl") });
        assert.ok(Object.isFrozen(result));
        assert.deepEqual(Object.keys(result), []);
        assert.throws(() => production.createAdvatekProfile(null), error => error.code === "tls_profile");
        for (const options of [{ expectedMac: "*" }, { opensslPath: "openssl" }, { ca: fixture.root }, { ca: "invalid" }]) {
            assert.throws(() => production.createAdvatekProfile({ expectedMac: MAC, opensslPath: OPENSSL, ...options }), error => error.code === "tls_profile");
        }
    });

    it("rejects unbranded and cross-module profiles before connecting", async function() {
        const api = testModule();
        await assert.rejects(api.connectVerifiedTLS(null), error => error.code === "tls_profile");
        for (const value of [{}, profile(testModule())]) {
            await assert.rejects(api.connectVerifiedTLS({ host: "127.0.0.1", port: 1, profile: value }), error => error.code === "tls_profile");
        }
    });

    it("admits both exact identities with case-insensitive MACs and sends HTTP only after verification", async function() {
        const counts = { setup: 0, version: 0, verify: 0, x509: 0 };
        const api = testModule(fixture.root, { inspectAclScript: true, execFile(file, args, options, callback) {
            if (args[0] === "-NoLogo") {
                counts.setup++;
                assert.equal(Buffer.from(args.at(-1), "base64").toString("utf16le"), api.testSetupScript);
            } else if (Object.hasOwn(counts, args[0])) counts[args[0]]++;
            return childProcess.execFile(file, args, options, callback);
        } });
        await server(async a => server(async b => {
            const [first, second] = await Promise.all([
                api.connectVerifiedTLS({ ...a, profile: profile(api, { expectedMac: "00-11-22-33-44-55" }) }),
                api.connectVerifiedTLS({ ...b, profile: profile(api, { expectedMac: "aa:bb:cc:dd:ee:ff" }) })
            ]);
            assert.equal(a.bytes(), 0);
            assert.equal(b.bytes(), 0);
            await Promise.all([sendHTTP(first), sendHTTP(second)]);
            assert.equal(a.requests(), 1);
            assert.equal(b.requests(), 1);
        }, { cert: fixture.cert("other"), key: read("other.key") }));
        assert.deepEqual(counts, { setup: process.platform === "win32" ? 2 : 0, version: 2, verify: 2, x509: 2 });
    });

    it("blocks cross-substitution while the other device instance remains usable", async function() {
        const api = testModule();
        await server(async a => server(async b => {
            const [accepted] = await Promise.all([
                api.connectVerifiedTLS({ ...a, profile: profile(api) }),
                failWithoutHTTP(api, b, "tls_identity")
            ]);
            await sendHTTP(accepted);
            assert.equal(a.requests(), 1);
        }, { cert: fixture.cert("other"), key: read("other.key") }));
    });

    it("disallows TLS 1.2 renegotiation on the verified client context", async function() {
        const api = testModule();
        await server(async connection => {
            const socket = await api.connectVerifiedTLS({ ...connection, profile: profile(api) });
            try {
                assert.equal(socket.getProtocol(), "TLSv1.2");
                let initiated;
                const error = await new Promise(resolve => {
                    initiated = socket.renegotiate({ rejectUnauthorized: false }, resolve);
                });
                assert.equal(initiated, false);
                assert.equal(error?.code, "ERR_SSL_NO_RENEGOTIATION");
            } finally { socket.destroy(); }
            assert.equal(connection.bytes(), 0);
            assert.equal(connection.requests(), 0);
        }, { maxVersion: "TLSv1.2" });
    });

    for (const [name, code, issuer] of [
        ["missing", "tls_identity"], ["duplicate", "tls_identity"], ["san", "tls_identity"],
        ["purpose", "tls_purpose"], ["modern", "tls_purpose"], ["keyusage", "tls_purpose"], ["netscape", "tls_purpose"],
        ["expired", "tls_validity"], ["future", "tls_validity"], ["critical", "tls_trust"],
        ["valid", "tls_purpose", "issuer-purpose"], ["valid", "tls_trust", "issuer-nonca"],
        ["valid", "tls_trust", "issuer-badusage"], ["valid", "tls_validity", "issuer-expired"],
        ["valid", "tls_validity", "issuer-future"], ["valid", "tls_trust", "issuer-critical"],
        ["valid", "tls_trust", "issuer-policy"], ["valid", "tls_trust", "issuer-name"],
        ["foreign", "tls_trust", "foreign-issuer"], ["weak", "tls_trust", "weak-issuer"], ["oversized", "tls_trust"]
    ]) {
        it(`rejects ${name}/${issuer || "issuer"} with zero HTTP bytes`, async function() {
            const api = testModule();
            const key = ["missing", "duplicate"].includes(name) ? read(name + ".key") : fixture.key;
            await server(connection => failWithoutHTTP(api, connection, code), { cert: fixture.cert(name, issuer), key });
        });
    }

    it("retains root validity and path-length checks", async function() {
        for (const [name, code] of [["root-expired.pem", "tls_validity"], ["root-future.pem", "tls_validity"], ["root-pathzero.pem", "tls_trust"]]) {
            const root = read(name);
            const api = testModule(root);
            await server(connection => failWithoutHTTP(api, connection, code, { ca: root }));
        }
    });

    it("rejects broken signatures and missing issuers before HTTP", async function() {
        const original = new X509Certificate(read("valid.pem"));
        const raw = Buffer.from(original.raw);
        raw[raw.length - 1] ^= 1;
        const bad = new X509Certificate(raw).toString();
        const api = testModule();
        for (const cert of [Buffer.from(bad + fixture.issuer.toString()), read("valid.pem")]) {
            await server(connection => failWithoutHTTP(api, connection, "tls_trust"), { cert });
        }
    });

    it("rejects an unsupported executable before the TLS handshake", async function() {
        const api = testModule(fixture.root, { execFile(file, args, options, callback) {
            if (args[0] !== "version") return childProcess.execFile(file, args, options, callback);
            return childProcess.execFile(process.execPath, ["-e", "process.stdout.write('OpenSSL 3.4.9')"], options, callback);
        } });
        await server(async connection => {
            await failWithoutHTTP(api, connection, "tls_verifier");
            assert.equal(connection.connections(), 0);
        });
    });

    it("rejects an already aborted request before any connection", async function() {
        const api = testModule();
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(api.connectVerifiedTLS({ host: "127.0.0.1", port: 1, profile: profile(api), signal: controller.signal }), error => error.code === "cancelled");
    });

    if (process.platform === "win32") it("fails closed before writing material when Windows ACL establishment fails", async function() {
        let directory;
        let closed = false;
        let cleanupCalls = 0;
        const api = testModule(fixture.root, { execFile(file, args, options, callback) {
            if (args[0] !== "-NoLogo") return childProcess.execFile(file, args, options, callback);
            if (directory) {
                cleanupCalls++;
                assert.equal(closed, true);
                assert.equal(fs.existsSync(directory), false);
                assert.ok(!Buffer.from(args.at(-1), "base64").toString("utf16le").includes("::CreateDirectory("));
                return childProcess.execFile(file, args, options, callback);
            }
            directory = options.env.PIXLITE_TLS_PRIVATE_DIRECTORY;
            assert.match(path.basename(directory), /^pixlite-mk3-tls-[a-f0-9]{32}$/);
            assert.equal(fs.existsSync(directory), false);
            const child = childProcess.execFile(process.execPath, ["-e", "process.exit(1)"], options, callback);
            child.once("close", () => { closed = true; });
            return child;
        } });
        await server(async connection => {
            await failWithoutHTTP(api, connection, "tls_verifier");
            assert.equal(connection.connections(), 0);
        });
        assert.equal(cleanupCalls, 1);
        assert.equal(fs.existsSync(directory), false);
    });

    if (process.platform === "win32") it("waits for setup close after an early abort callback before cleaning an empty candidate", async function() {
        const controller = new AbortController();
        let directory;
        let closed = false;
        let earlyCallback = false;
        let cleanupCalls = 0;
        const api = testModule(fixture.root, { inspectAclScript: true, execFile(file, args, options, callback) {
            if (args[0] !== "-NoLogo") return childProcess.execFile(file, args, options, callback);
            if (directory) {
                cleanupCalls++;
                assert.equal(closed, true);
                assert.equal(options.signal, undefined);
                assert.equal(Buffer.from(args.at(-1), "base64").toString("utf16le"), api.testCleanupScript);
                assert.deepEqual(fs.readdirSync(directory), []);
                return childProcess.execFile(file, args, options, callback);
            }
            directory = options.env.PIXLITE_TLS_PRIVATE_DIRECTORY;
            const child = childProcess.execFile(file, encodedScript(args, "; [Console]::Out.Write('READY'); [Console]::Out.Flush(); Start-Sleep -Seconds 60"), options,
                (error, stdout, stderr) => { earlyCallback ||= Boolean(error && !closed); callback(error, stdout, stderr); });
            child.once("close", () => { closed = true; });
            child.stdout.on("data", chunk => { if (chunk.toString().includes("READY")) controller.abort(); });
            return child;
        } });
        await server(connection => failWithoutHTTP(api, connection, "cancelled", { signal: controller.signal }));
        assert.equal(earlyCallback, true);
        assert.equal(cleanupCalls, 1);
        assert.equal(fs.existsSync(directory), false);
    });

    if (process.platform === "win32") it("cleans an empty successful setup when cancellation wins before qualification returns", async function() {
        const controller = new AbortController();
        let directory;
        const api = testModule(fixture.root, { execFile(file, args, options, callback) {
            if (args[0] !== "-NoLogo" || directory) return childProcess.execFile(file, args, options, callback);
            directory = options.env.PIXLITE_TLS_PRIVATE_DIRECTORY;
            return childProcess.execFile(file, args, options, (error, stdout, stderr) => {
                assert.deepEqual(fs.readdirSync(directory), []);
                controller.abort();
                callback(error, stdout, stderr);
            });
        } });
        await server(connection => failWithoutHTTP(api, connection, "cancelled", { signal: controller.signal }));
        assert.equal(fs.existsSync(directory), false);
    });

    for (const [name, mutation, verify] of [
        ["an additional Everyone ReadAndExecute grant",
            "$everyone=[System.Security.Principal.SecurityIdentifier]::new('S-1-1-0'); $changed.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($everyone,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))",
            "$found=$false; foreach ($entry in $actual.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) { if ($entry.IdentityReference.Value -eq 'S-1-1-0' -and $entry.AccessControlType -eq 'Allow') { $found=$true } }; if (!$found) { throw 'MutationNotApplied' }"],
        ["an inherited Windows DACL",
            "$changed.SetAccessRuleProtection($false,$true)",
            "$found=$false; foreach ($entry in $actual.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) { if ($entry.IsInherited) { $found=$true } }; if ($actual.AreAccessRulesProtected -or !$found) { throw 'MutationNotApplied' }"]
    ]) {
        if (process.platform === "win32") it(`rejects ${name} on an owned child before material or sockets`, async function() {
            let directory, mutated = false, cleanupCalls = 0, otherProcesses = 0, sockets = 0;
            const sections = "([System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Group)";
            const api = testModule(fixture.root, {
                tlsConnect() { sockets++; throw new Error("Unexpected socket before private ACL validation"); },
                execFile(file, args, options, callback) {
                    if (args[0] !== "-NoLogo") { otherProcesses++; return childProcess.execFile(file, args, options, callback); }
                    if (directory) {
                        cleanupCalls++;
                        assert.deepEqual(fs.readdirSync(directory), []);
                        return childProcess.execFile(file, args, options, callback);
                    }
                    directory = options.env.PIXLITE_TLS_PRIVATE_DIRECTORY;
                    assert.match(path.basename(directory), /^pixlite-mk3-tls-[a-f0-9]{32}$/);
                    assert.equal(path.dirname(path.resolve(directory)).toLowerCase(), path.resolve(require("node:os").homedir(), ".pixlite-mk3-tls").toLowerCase());
                    assert.equal(fs.existsSync(directory), false);
                    // Only this newly qualified empty child is weakened. Its
                    // base and ancestors are inspected by the production script.
                    const suffix = "; $target=$env:PIXLITE_TLS_PRIVATE_DIRECTORY; $changed=[System.IO.Directory]::GetAccessControl($target," + sections + "); " + mutation +
                        "; [System.IO.Directory]::SetAccessControl($target,$changed); $actual=[System.IO.Directory]::GetAccessControl($target," + sections + "); " + verify +
                        "; [Console]::Out.WriteLine('MUTATED'); Assert-PrivateDirectory $target";
                    return childProcess.execFile(file, encodedScript(args, suffix), options, (error, stdout, stderr) => {
                        mutated = stdout.includes("MUTATED");
                        callback(error, stdout, stderr);
                    });
                }
            });
            try {
                await assert.rejects(api.connectVerifiedTLS({ host: "127.0.0.1", port: 1, profile: profile(api) }),
                    error => error.code === "tls_verifier" && error.cleanupIncomplete === true);
                assert.equal(mutated, true, "The intended real child ACL mutation must have been read back");
                assert.equal(cleanupCalls, 1);
                assert.equal(otherProcesses, 0);
                assert.equal(sockets, 0);
                assert.deepEqual(fs.readdirSync(directory), []);
            } finally { if (directory) removeTestCandidate(directory); }
        });
    }

    if (process.platform === "win32") it("does not delete or write material when setup close cannot be observed", async function() {
        let calls = 0;
        let directory;
        const api = testModule(fixture.root, { closeTimeout: 40, execFile(file, args, options, callback) {
            calls++;
            directory = options.env.PIXLITE_TLS_PRIVATE_DIRECTORY;
            const child = new EventEmitter();
            setImmediate(() => callback(new Error("synthetic setup failure"), "", ""));
            return child;
        } });
        await server(async connection => {
            await assert.rejects(api.connectVerifiedTLS({ ...connection, profile: profile(api) }), error => {
                assert.equal(error.message, "tls_verifier");
                return error.code === "tls_verifier" && error.cleanupIncomplete === true;
            });
            assert.equal(connection.connections(), 0);
            assert.equal(connection.bytes(), 0);
        });
        assert.equal(calls, 1);
        assert.equal(fs.existsSync(directory), false);
    });

    if (process.platform === "win32") it("preserves a nonempty failed candidate and reports incomplete cleanup", async function() {
        let directory;
        let cleanupCalls = 0;
        const api = testModule(fixture.root, { execFile(file, args, options, callback) {
            if (args[0] !== "-NoLogo") return childProcess.execFile(file, args, options, callback);
            if (directory) { cleanupCalls++; return childProcess.execFile(file, args, options, callback); }
            directory = options.env.PIXLITE_TLS_PRIVATE_DIRECTORY;
            return childProcess.execFile(file, encodedScript(args,
                "; [System.IO.File]::WriteAllText([System.IO.Path]::Combine($env:PIXLITE_TLS_PRIVATE_DIRECTORY, 'fixture.txt'), 'synthetic'); throw 'SyntheticFailure'"), options, callback);
        } });
        try {
            await server(async connection => {
                await assert.rejects(api.connectVerifiedTLS({ ...connection, profile: profile(api) }), error => error.code === "tls_verifier" && error.cleanupIncomplete === true);
                assert.equal(connection.bytes(), 0);
                assert.equal(connection.connections(), 0);
            });
            assert.equal(cleanupCalls, 1);
            assert.deepEqual(fs.readdirSync(directory), ["fixture.txt"]);
        } finally { if (directory) removeTestCandidate(directory); }
    });

    if (process.platform === "win32") it("bounds failed-setup cleanup separately without releasing an unqualified socket", async function() {
        let directory;
        let cleanupChild;
        const api = testModule(fixture.root, { cleanupTimeout: 50, execFile(file, args, options, callback) {
            if (args[0] !== "-NoLogo") return childProcess.execFile(file, args, options, callback);
            if (directory) {
                assert.equal(options.timeout, 50);
                assert.equal(options.signal, undefined);
                assert.deepEqual(fs.readdirSync(directory), []);
                cleanupChild = childProcess.execFile(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], options, callback);
                return cleanupChild;
            }
            directory = options.env.PIXLITE_TLS_PRIVATE_DIRECTORY;
            return childProcess.execFile(file, encodedScript(args, "; throw 'SyntheticFailure'"), options, callback);
        } });
        try {
            await server(async connection => {
                await assert.rejects(api.connectVerifiedTLS({ ...connection, profile: profile(api) }), error => error.code === "tls_verifier" && error.cleanupIncomplete === true);
                assert.equal(connection.bytes(), 0);
            });
            assert.ok(cleanupChild.killed);
            assert.deepEqual(fs.readdirSync(directory), []);
        } finally { if (directory) removeTestCandidate(directory); }
    });

    if (process.platform === "win32") it("preserves a dangling reparse candidate and reports incomplete cleanup", async function() {
        let directory;
        let cleanupCalls = 0;
        const missingTarget = path.join(DIRECTORY, "missing-junction-target");
        const api = testModule(fixture.root, { execFile(file, args, options, callback) {
            if (args[0] !== "-NoLogo") return childProcess.execFile(file, args, options, callback);
            if (directory) { cleanupCalls++; return childProcess.execFile(file, args, options, callback); }
            directory = options.env.PIXLITE_TLS_PRIVATE_DIRECTORY;
            return childProcess.execFile(file, args, options, (error, stdout, stderr) => {
                assert.equal(error, null);
                assert.deepEqual(fs.readdirSync(directory), []);
                // Only this test's qualified empty candidate is replaced. The
                // missing target stays absent and receives no files or ACL writes.
                removeTestCandidate(directory);
                fs.symlinkSync(missingTarget, directory, "junction");
                callback(new Error("synthetic setup failure"), stdout, stderr);
            });
        } });
        try {
            await server(async connection => {
                await assert.rejects(api.connectVerifiedTLS({ ...connection, profile: profile(api) }), error => error.code === "tls_verifier" && error.cleanupIncomplete === true);
                assert.equal(connection.bytes(), 0);
                assert.equal(connection.connections(), 0);
            });
            assert.equal(cleanupCalls, 1);
            assert.ok(fs.lstatSync(directory).isSymbolicLink());
            assert.equal(fs.existsSync(missingTarget), false);
        } finally {
            if (directory && fs.existsSync(path.dirname(directory))) {
                const resolved = path.resolve(directory);
                assert.equal(path.dirname(resolved).toLowerCase(), path.resolve(require("node:os").homedir(), ".pixlite-mk3-tls").toLowerCase());
                assert.match(path.basename(resolved), /^pixlite-mk3-tls-[a-f0-9]{32}$/);
                if (fs.lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(resolved);
            }
        }
    });

    if (process.platform === "win32") it("rejects NULL DACLs and unsupported raw ACEs without changing filesystem ACLs", function() {
        this.timeout(30_000);
        const api = testModule(fixture.root, { inspectAclScript: true });
        const powershell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const cases = [
            "$raw = [System.Security.AccessControl.RawSecurityDescriptor]::new('O:' + $sid.Value + 'D:NO_ACCESS_CONTROL'); if ($null -ne $raw.DiscretionaryAcl) { throw 'ExpectedNullDacl' }",
            "$dacl = [System.Security.AccessControl.RawAcl]::new(2, 1); $dacl.InsertAce(0, [System.Security.AccessControl.CommonAce]::new([System.Security.AccessControl.AceFlags]::None, [System.Security.AccessControl.AceQualifier]::AccessAllowed, 2032127, $sid, $true, [byte[]](1,2,3,4))); $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new([System.Security.AccessControl.ControlFlags]::DiscretionaryAclPresent, $sid, $sid, $null, $dacl)",
            "$dacl = [System.Security.AccessControl.RawAcl]::new(4, 1); $dacl.InsertAce(0, [System.Security.AccessControl.ObjectAce]::new([System.Security.AccessControl.AceFlags]::None, [System.Security.AccessControl.AceQualifier]::AccessAllowed, 2032127, $sid, [System.Security.AccessControl.ObjectAceFlags]::None, [Guid]::Empty, [Guid]::Empty, $false, $null)); $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new([System.Security.AccessControl.ControlFlags]::DiscretionaryAclPresent, $sid, $sid, $null, $dacl)",
            "$raw = [System.Security.AccessControl.RawSecurityDescriptor]::new('O:' + $sid.Value + 'D:'); $noncanonical = $true"
        ];
        for (const buildDescriptor of cases) {
            const script = "$ProgressPreference = 'SilentlyContinue'; " + api.testAclScript + "; $noncanonical = $false; " + buildDescriptor + "; " + [
                "$fake = New-Object PSObject",
                "$fake | Add-Member NoteProperty AreAccessRulesCanonical (!$noncanonical)",
                "$fake | Add-Member ScriptMethod GetSecurityDescriptorBinaryForm { $bytes = New-Object byte[] $raw.BinaryLength; $raw.GetBinaryForm($bytes, 0); return ,$bytes }",
                "try { Assert-InspectableAcl $fake; [Console]::Out.Write('ACCEPTED') } catch { if ($_.Exception.Message -ne 'PrivateAcl') { throw }; [Console]::Out.Write('REJECTED') }"
            ].join("; ");
            // Allow for Windows PowerShell startup in this standalone descriptor test.
            const output = childProcess.execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
                Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, shell: false, timeout: 6000, maxBuffer: 8192, encoding: "utf8" });
            assert.equal(output, "REJECTED");
        }
    });

    for (const mode of ["abort", "deadline", "process-timeout"]) {
        it(`kills verification on ${mode} and never releases HTTP bytes`, async function() {
            let entered;
            let child;
            let closed;
            let verifierError;
            const started = new Promise(resolve => { entered = resolve; });
            const api = testModule(fixture.root, {
                execFile(file, args, options, callback) {
                    if (args[0] !== "verify") return childProcess.execFile(file, args, options, callback);
                    // Isolate the deadline sources on the synthetic verifier child.
                    const timeout = mode === "deadline" ? 10_000 : mode === "process-timeout" ? Math.min(100, options.timeout) : options.timeout;
                    child = childProcess.execFile(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { ...options, timeout }, (error, stdout, stderr) => {
                        verifierError = error;
                        callback(error, stdout, stderr);
                    });
                    closed = new Promise(resolve => child.once("close", resolve));
                    entered();
                    return child;
                }
            });
            const controller = new AbortController();
            await server(async connection => {
                const pending = failWithoutHTTP(api, connection, mode === "abort" ? "cancelled" : "tls_verifier", { signal: controller.signal });
                await Promise.race([started, pending.then(() => assert.fail("TLS rejected before the verifier child started"))]);
                if (mode === "abort") controller.abort();
                await Promise.all([pending, closed]);
                assert.ok(child.exitCode !== null || child.signalCode !== null);
                if (mode === "process-timeout") {
                    assert.equal(verifierError?.killed, true);
                    assert.notEqual(verifierError.code, "ABORT_ERR");
                } else assert.equal(verifierError?.code, "ABORT_ERR");
            });
        });
    }

    it("rejects a late successful verifier callback after cancellation", async function() {
        let verified;
        const reached = new Promise(resolve => { verified = resolve; });
        const api = testModule(fixture.root, { execFile(file, args, options, callback) {
            if (args[0] !== "verify") return childProcess.execFile(file, args, options, callback);
            return childProcess.execFile(file, args, options, (error, stdout, stderr) => {
                verified();
                setTimeout(() => callback(error, stdout, stderr), 50);
            });
        } });
        const controller = new AbortController();
        await server(async connection => {
            const pending = failWithoutHTTP(api, connection, "cancelled", { signal: controller.signal });
            await reached;
            controller.abort();
            await pending;
        });
    });

    it("aborts a stalled TLS handshake without sending application data", async function() {
        const api = testModule();
        const net = require("node:net");
        const sockets = new Set();
        let connections = 0;
        const stalled = net.createServer(socket => { connections++; sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
        await new Promise(resolve => stalled.listen(0, "127.0.0.1", resolve));
        try {
            await assert.rejects(api.connectVerifiedTLS({ host: "127.0.0.1", port: stalled.address().port, profile: profile(api) }), error => error.code === "tls_verifier");
            assert.equal(connections, 1);
        } finally {
            for (const socket of sockets) socket.destroy();
            await new Promise(resolve => stalled.close(resolve));
        }
    });
});
