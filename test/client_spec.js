"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const root = require("node:path").resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { PixLiteClient, MAX_BYTES } = require(root + "/lib/client");
const { command, read } = require(root + "/lib/controls");
const { mock } = require("./mock");
const PASSWORD = "local-fixture-only-7mG";

describe("Loopback operator transport", function() {
    let server, client;
    beforeEach(async function() {
        server = await mock();
        client = new PixLiteClient({ host: "127.0.0.1", port: server.port, secure: false, timeoutMs: 200, password: PASSWORD });
    });
    afterEach(async function() { client.close(); await server.close(); });

    it("does not contact anything on construction or close", function() {
        client.close();
        assert.equal(server.requests.length, 0);
    });
    it("validates addresses without resolving names or opening a connection", function() {
        for (const host of ["127.0.0.1", "controller.local", "controller.local.", "pixlite_bench", "::1", "::ffff:192.0.2.84"]) {
            const candidate = new PixLiteClient({ ...client.options, host }); candidate.close();
        }
        for (const host of ["127.0.0.1:4443", "http://127.0.0.1", "controller/path", "999.999.999.999", "127.1", "192.000.2.84", "123", "controller..local", "-controller.local", "[::1]", "1:2:3", "fe80::1%3", "fe80::1%eth0", " "]) {
            assert.throws(() => new PixLiteClient({ ...client.options, host }), { code: "invalid_config" }, host);
        }
        assert.equal(server.requests.length, 0);
    });
    for (const status of [401, 403]) it(`gives local Operator guidance for HTTP ${status} without retrying`, async function() {
        server.handle = (entry, req, res) => { res.writeHead(status); res.end(PASSWORD); };
        await assert.rejects(client.run(command("pause", {})), error => {
            assert.equal(error.code, "http_error"); assert.equal(error.outcome, "unknown");
            assert.match(error.message, /Operator Password.*User Management/);
            assert.ok(!error.message.includes(PASSWORD)); return true;
        });
        assert.equal(server.requests.filter(entry => entry.body).length, 1);
    });
    for (const [apiCode, action, expected] of [[16, "scene", /File not found.*exact Scene Name or Playlist Name/], [10, "next", /Start a playlist.*Operator access/], [10, "pause", /current playback mode.*Operator access/]]) {
        it(`gives context-specific local guidance for code ${apiCode} on ${action}`, async function() {
            server.handle = (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, err: { code: apiCode, msg: PASSWORD } });
            await assert.rejects(client.run(command(action, action === "scene" ? { file: "Welcome.scn" } : {})), error => {
                assert.equal(error.code, "api_rejected"); assert.equal(error.outcome, "rejected"); assert.equal(error.apiCode, apiCode);
                assert.match(error.message, expected); assert.ok(!error.message.includes(PASSWORD)); return true;
            });
            assert.equal(server.requests.filter(entry => entry.body).length, 1);
        });
    }
    it("checks version before a single correctly ordered operator write", async function() {
        const result = await client.run(command("scene", { file: "Welcome.scn" }));
        assert.equal(result.pixlite.outcome, "acknowledged");
        assert.equal(server.requests.length, 2);
        assert.equal(server.requests[0].url, "/ver");
        const request = server.requests[1];
        assert.equal(request.url, `/v1.9/?user=oper&auth=${createHash("sha256").update(PASSWORD).digest("base64url")}`);
        assert.equal(request.raw, '{"req":"modePlayback","id":1,"params":{"op":"File","file":"Welcome.scn","cnt":0,"fadeMs":0}}');
        assert.equal(client.active.size, 0);
    });
    it("accepts playback-control acknowledgements without a result", async function() {
        assert.equal((await client.run(command("pause", {}))).pixlite.outcome, "acknowledged");
    });
    it("runs every command over HTTP with a fresh identity check", async function() {
        for (const action of ["scene", "playlist", "resume", "pause", "restart", "previous", "next", "live", "blank", "freeze"]) {
            const values = action === "scene" ? { file: "Welcome.scn" } : action === "playlist" ? { file: "Evening.pl" } : {};
            assert.equal((await client.run(command(action, values))).pixlite.action, action);
        }
        assert.equal(server.requests.length, 20);
        assert.equal(server.requests.filter(entry => entry.url === "/ver").length, 10);
    });
    // X32-S is a fictional future-model fixture, not a product claim.
    for (const model of ["PixLite A4-S Mk3", "PixLite E4-S Mk3", "PixLite E16-S Mk3", "PixLite T8-S Mk3", "PixLite T16X-S Mk3", "PixLite X32-S Mk3"]) {
        it(`uses the shared SHOWTime operations for ${model}`, async function() {
            server.version.prodName = model;
            for (const action of ["scene", "playlist", "resume", "pause", "restart", "previous", "next", "live", "blank", "freeze"]) {
                const values = action === "scene" ? { file: "Welcome.scn" } : action === "playlist" ? { file: "Evening.pl" } : {};
                const result = await client.run(command(action, values));
                assert.equal(result.pixlite.model, model);
                assert.equal(result.pixlite.outcome, "acknowledged");
            }
            for (const action of ["status", "media"]) assert.equal((await client.run(read(action))).pixlite.outcome, "observed");
            assert.equal(server.requests.filter(entry => entry.url === "/ver").length, 12);
        });
    }
    it("redacts a credential echoed inside a valid Mk3 model name", async function() {
        server.version.prodName = "PixLite " + PASSWORD + " Mk3";
        const result = await client.run(read("status"));
        assert.equal(result.pixlite.outcome, "observed");
        assert.equal(typeof result.pixlite.model, "string");
        assert(!JSON.stringify(result).includes(PASSWORD));
    });
    it("returns observed status and media without claiming continuous freshness", async function() {
        const status = await client.run(read("status"));
        assert.deepEqual(status.payload, server.status);
        assert.equal(status.pixlite.outcome, "observed");
        assert.ok(Date.parse(status.pixlite.observedAt));
        assert.deepEqual((await client.run(read("media"))).payload, server.files);
        assert.equal(server.requests.filter(entry => entry.url === "/ver").length, 2);
    });
    it("reads statistics without changing playback or claiming a newly sampled value", async function() {
        const before = JSON.stringify(server.status);
        server.statistic = { dev: { temp: { current: 0 } }, pixPwrOuts: { voltage: [0, null], fuseGood: [false, null] } };
        const first = await client.run(read("statistics"));
        const retained = await client.run(read("statistics"));
        assert.deepEqual(first.payload, server.statistic);
        assert.deepEqual(retained.payload, first.payload);
        assert.equal(first.pixlite.outcome, "observed");
        assert.ok(Date.parse(first.pixlite.observedAt));
        assert.equal(Object.hasOwn(first.pixlite, "sampledAt"), false);
        assert.equal(JSON.stringify(server.status), before);
        assert.deepEqual(server.requests.filter(entry => entry.body).map(entry => entry.body.req), ["statisticRead", "statisticRead"]);
        assert.deepEqual(server.requests[1].body.params, { path: [""] });
    });
    it("retains E-series unsupported power statistics without manufacturing zero or healthy states", async function() {
        server.version.prodName = "PixLite E16-S Mk3";
        server.constant.dev = { pwrOut: false, pwrPixVolts: false, pixPorts: 16, pwrBanksIn: 1, auxPorts: 0 };
        server.statistic = { dev: { bankVolt: [24000], temp: { current: 32.5 } }, pixPwrOuts: null,
            pixData: { inFrmRate: 0, outFrmRate: 40 }, ethProt: { inUni: { artNet: null, sACN: null } } };
        assert.deepEqual((await client.run(read("capabilities"))).payload, server.constant);
        assert.deepEqual((await client.run(read("statistics"))).payload, server.statistic);
    });
    it("retains A4 power faults, recovery, units, universe arrays and counter resets exactly as reported", async function() {
        for (const state of ["Good", "OvrCur", "Good", "Inactv"]) {
            server.statistic = { dev: { bankVolt: [24000], temp: { current: 32.5 } },
                pixPwrOuts: { current: [1250], voltage: [24000], fuseGood: [state === "Good"], stat: [state] },
                ethProt: { inUni: { sACN: { uniNum: [1], timedOut: [false], inGood: [state === "Good" ? 0 : 200] } } } };
            assert.deepEqual((await client.run(read("statistics"))).payload, server.statistic);
        }
        assert(server.requests.filter(entry => entry.body).every(entry => entry.body.req === "statisticRead"));
    });
    it("returns device constants for capability-aware flows without inventing missing readings", async function() {
        const result = await client.run(read("capabilities"));
        assert.deepEqual(result.payload, server.constant);
        assert.deepEqual(server.requests[1].body.params, { path: ["dev"] });
        server.statistic = {};
        assert.deepEqual((await client.run(read("statistics"))).payload, {});
    });
    it("preserves unavailable E-series power readings without reporting them as healthy", async function() {
        server.version.prodName = "PixLite E16-S Mk3";
        server.statistic = { dev: { temp: { current: null } }, pixPwrOuts: { voltage: null, fuseGood: null } };
        const result = await client.run(read("statistics"));
        assert.deepEqual(result.payload, server.statistic);
        assert.equal(result.pixlite.model, "PixLite E16-S Mk3");
        assert.equal(result.pixlite.outcome, "observed");
        assert.equal(Object.hasOwn(result.payload, "healthy"), false);
        assert.equal(Object.hasOwn(result.payload.pixPwrOuts, "current"), false);
    });
    for (const action of ["statistics", "capabilities"]) {
        for (const invalid of [undefined, null, [], "wrong"]) {
            it(`rejects ${action} with missing or malformed result ${JSON.stringify(invalid)}`, async function() {
                server[action === "statistics" ? "statistic" : "constant"] = invalid;
                await assert.rejects(client.run(read(action)), { code: "protocol_error", outcome: "failed" });
                assert.equal(server.requests.filter(entry => entry.body).length, 1);
            });
        }
    }
    it("rejects capabilities without its requested dev object", async function() {
        server.constant = {};
        await assert.rejects(client.run(read("capabilities")), { code: "protocol_error", outcome: "failed" });
    });
    for (const [name, edit, code] of [
        ["wrong product", version => { version.prodName = "Other product"; }, "unsupported_device"],
        ["malformed model name", version => { version.prodName = { name: "PixLite T16X-S Mk3" }; }, "unsupported_device"],
        ["oversized model name", version => { version.prodName = "PixLite " + "X".repeat(60) + " Mk3"; }, "unsupported_device"],
        ["wrong family", version => { version.prodFamily = 0; }, "unsupported_device"],
        ["disabled operator", version => { version.operUser.en = false; }, "operator_disabled"],
        ["old API", version => { version.apiVer[0].min = [0, 8]; }, "unsupported_api"],
        ["invalid API range", version => { version.apiVer[0].min = [10, 9]; }, "unsupported_api"]
    ]) {
        it(`rejects ${name} before authentication or writes`, async function() {
            edit(server.version);
            await assert.rejects(client.run(command("pause", {})), { code, outcome: "rejected" });
            assert.equal(server.requests.length, 1);
        });
    }
    it("rejects a missing required password before authenticated requests", async function() {
        client.options.password = "";
        await assert.rejects(client.run(read("status")), { code: "credentials_required" });
        assert.equal(server.requests.length, 1);
    });
    it("uses the empty-password hash only for an explicitly passwordless operator", async function() {
        server.version.operUser.authReqd = false;
        const empty = new PixLiteClient({ host: "127.0.0.1", port: server.port, secure: false, timeoutMs: 200, password: "" });
        try {
            await empty.run(read("status"));
            assert.ok(server.requests[1].url.endsWith(createHash("sha256").update("").digest("base64url")));
        } finally { empty.close(); }
    });
    it("checks optional expected MAC before sending a write", async function() {
        client.options.expectedMac = "11:22:33:44:55:66";
        await assert.rejects(client.run(command("pause", {})), { code: "identity_mismatch" });
        assert.deepEqual(server.requests.filter(entry => entry.body).map(entry => entry.body.req), ["constantRead"]);
        client.options.expectedMac = "AA:BB:CC:DD:EE:FF";
        assert.equal((await client.run(command("pause", {}))).pixlite.outcome, "acknowledged");
    });
    it("redacts raw and derived credentials, including echoed controller data", async function() {
        server.status.echo = `${PASSWORD} ${client.auth} http://127.0.0.1/?auth=${client.auth}`;
        const serialized = JSON.stringify(await client.run(read("status")));
        assert.ok(!serialized.includes(PASSWORD));
        assert.ok(!serialized.includes(client.auth));
        assert.ok(!serialized.includes("http://"));
    });
    for (const [name, handler, code, outcome] of [
        ["API rejection", (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, err: { code: 16, msg: PASSWORD } }), "api_rejected", "rejected"],
        ["interrupted API operation", (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, err: { code: 13, msg: PASSWORD } }), "api_interrupted", "unknown"],
        ["operational API error", (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, err: { code: 17, msg: PASSWORD } }), "api_error", "unknown"],
        ["future API error", (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, err: { code: 37, msg: PASSWORD } }), "api_error", "unknown"],
        ["wrong response ID", (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id + 1, result: {} }), "protocol_error", "unknown"],
        ["wrong response type", (entry, req, res, json) => json({ resp: "statusRead", id: entry.body.id, result: {} }), "protocol_error", "unknown"],
        ["uncorrelated API error", (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id + 1, err: { code: 1 } }), "protocol_error", "unknown"],
        ["conflicting result and error", (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, result: {}, err: { code: 1 } }), "protocol_error", "unknown"],
        ["wrong content type", (entry, req, res) => { res.setHeader("Content-Type", "text/html"); res.end("not JSON"); }, "protocol_error", "unknown"],
        ["malformed JSON", (entry, req, res) => { res.setHeader("Content-Type", "application/json"); res.end("{"); }, "protocol_error", "unknown"],
        ["oversized response", (entry, req, res) => { res.setHeader("Content-Type", "application/json"); res.end("x".repeat(MAX_BYTES + 1)); }, "protocol_error", "unknown"],
        ["redirect", (entry, req, res) => { res.writeHead(307, { Location: "/elsewhere" }); res.end(); }, "http_error", "unknown"],
        ["HTTP failure", (entry, req, res) => { res.writeHead(503); res.end(PASSWORD); }, "http_error", "unknown"],
        ["missing command result status", (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, result: {} }), "protocol_error", "unknown"],
        ["disconnect after acceptance", (entry, req) => req.socket.destroy(), "transport_error", "unknown"],
        ["truncated response", (entry, req, res) => { res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 1000 }); res.write("{"); setImmediate(() => res.destroy()); }, "transport_error", "unknown"],
        ["response never arrives", () => {}, "timeout", "unknown"]
    ]) {
        it(`handles ${name} without a retry or credential leak`, async function() {
            server.handle = handler;
            await assert.rejects(client.run(command("scene", { file: "Welcome.scn" })), error => {
                assert.equal(error.code, code);
                assert.equal(error.outcome, outcome);
                if (code.startsWith("api_")) assert.ok(Number.isSafeInteger(error.apiCode));
                assert.ok(!JSON.stringify(error).includes(PASSWORD));
                assert.ok(!error.message.includes(PASSWORD));
                return true;
            });
            assert.equal(server.requests.filter(entry => entry.body?.req === "modePlayback").length, 1);
            assert.equal(client.busy, false);
            assert.equal(client.active.size, 0);
        });
    }
    it("rejects malformed read data rather than marking it observed", async function() {
        server.files = [{ file: "bad.scn", size: "wrong" }];
        await assert.rejects(client.run(read("media")), { code: "protocol_error", outcome: "failed" });
    });
    it("rejects an empty media attribute string, as Table 60 requires at least one octet", async function() {
        server.files = [{ file: "bad.scn", attr: "", size: 0 }];
        await assert.rejects(client.run(read("media")), { code: "protocol_error", outcome: "failed" });
    });
    for (const [apiCode, code] of [[13, "api_interrupted"], [37, "api_error"]]) {
        it(`keeps API error ${apiCode} on a read failed rather than reporting an unknown write`, async function() {
            server.handle = (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, err: { code: apiCode, msg: PASSWORD } });
            await assert.rejects(client.run(read("status")), { code, outcome: "failed" });
            assert.equal(server.requests.filter(entry => entry.body).length, 1);
        });
    }
    it("preserves a future status mode and an observed mode error without claiming healthy playback", async function() {
        server.status = { mode: "later-mode", laterField: { enabled: true }, state: { err: { code: 37, msg: `Mode error ${PASSWORD}` } } };
        const result = await client.run(read("status"));
        assert.equal(result.pixlite.outcome, "observed");
        assert.equal(result.payload.mode, "later-mode");
        assert.equal(result.payload.state.err.code, 37);
        assert.deepEqual(result.payload.laterField, { enabled: true });
        assert.ok(!JSON.stringify(result).includes(PASSWORD));
    });
    it("bounds a peer that continually sends partial data by an absolute deadline", async function() {
        client.options.timeoutMs = 80;
        server.handle = (entry, req, res) => {
            res.setHeader("Content-Type", "application/json");
            res.write("{");
            const timer = setInterval(() => res.write(" "), 5);
            res.on("close", () => clearInterval(timer));
        };
        await assert.rejects(client.run(command("pause", {})), { code: "timeout", outcome: "unknown" });
        assert.equal(client.active.size, 0);
        assert.equal(server.requests.filter(entry => entry.body).length, 1);
    });
    it("rejects a competing input without queuing it", async function() {
        let accepted;
        const started = new Promise(resolve => { accepted = resolve; });
        server.handle = () => { accepted(); };
        const first = client.run(command("pause", {}));
        const failure = assert.rejects(first, { code: "timeout" });
        await started;
        await assert.rejects(client.run(command("next", {})), { code: "busy" });
        await failure;
        assert.equal(server.requests.filter(entry => entry.body).length, 1);
    });
    it("cancels an in-flight write and refuses work after close", async function() {
        let accepted;
        const started = new Promise(resolve => { accepted = resolve; });
        server.handle = () => { accepted(); };
        const pending = client.run(command("pause", {}));
        const failure = assert.rejects(pending, { outcome: "unknown" });
        await started;
        client.close();
        await failure;
        await assert.rejects(client.run(read("status")), { code: "closed" });
        assert.equal(server.requests.filter(entry => entry.body).length, 1);
    });
    it("cancels one request through its caller signal", async function() {
        const abort = new AbortController();
        let accepted;
        const started = new Promise(resolve => { accepted = resolve; });
        server.handle = () => { accepted(); };
        const pending = client.run(command("pause", {}), abort.signal);
        const failure = assert.rejects(pending, { code: "cancelled", outcome: "unknown" });
        await started;
        abort.abort();
        await failure;
        assert.equal(client.active.size, 0);
    });
    it("supports two independent controllers without sharing a busy lock", async function() {
        const otherServer = await mock();
        const other = new PixLiteClient({ host: "127.0.0.1", port: otherServer.port, secure: false, timeoutMs: 200, password: PASSWORD });
        try { assert.equal((await Promise.all([client.run(read("status")), other.run(read("status"))])).length, 2); }
        finally { other.close(); await otherServer.close(); }
    });
});

describe("Loopback HTTPS trust", function() {
    let server, tls;
    before(async function() {
        tls = { key: readFileSync(".local/tls/key.pem"), cert: readFileSync(".local/tls/cert.pem") };
        server = await mock(tls);
    });
    after(async function() { if (server) await server.close(); });
    it("rejects an untrusted certificate without reaching HTTP", async function() {
        const client = new PixLiteClient({ host: "127.0.0.1", port: server.port, secure: true, timeoutMs: 1000, password: PASSWORD });
        try { await assert.rejects(client.run(read("status")), { code: "tls_trust", outcome: "failed" }); assert.equal(server.requests.length, 0); }
        finally { client.close(); }
    });
    it("accepts an explicitly trusted loopback certificate", async function() {
        const client = new PixLiteClient({ host: "127.0.0.1", port: server.port, secure: true, ca: tls.cert, timeoutMs: 1000, password: PASSWORD });
        try { assert.equal((await client.run(read("status"))).pixlite.outcome, "observed"); }
        finally { client.close(); }
    });
    for (const [prefix, code] of [["client-only-", "tls_purpose"], ["wrong-host-", "tls_identity"], ["expired-", "tls_validity"]]) {
        it(`reports ${code} from an actual TLS handshake before a write`, async function() {
            const fixture = { key: readFileSync(`.local/tls/${prefix === "expired-" ? "" : prefix}key.pem`), cert: readFileSync(`.local/tls/${prefix}cert.pem`) };
            const peer = await mock(fixture);
            const client = new PixLiteClient({ host: "127.0.0.1", port: peer.port, secure: true, ca: fixture.cert, timeoutMs: 1000, password: PASSWORD });
            try {
                await assert.rejects(client.run(command("pause", {})), error => {
                    assert.equal(error.code, code);
                    assert.equal(error.outcome, "failed");
                    assert.ok(!JSON.stringify(error).includes(PASSWORD));
                    assert.ok(!error.message.includes("127.0.0.1"));
                    return true;
                });
                assert.equal(peer.requests.length, 0);
                assert.equal(client.busy, false);
                assert.equal(client.active.size, 0);
            } finally { client.close(); await peer.close(); }
        });
    }
});
