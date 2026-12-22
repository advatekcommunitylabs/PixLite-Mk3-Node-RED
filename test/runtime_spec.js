"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const helper = require("node-red-node-test-helper");
const { readFileSync } = require("node:fs");
const pixlite = require(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const { mock } = require("./mock");
const PASSWORD = "runtime-fixture-password-4hF";
helper.init(process.env.PIXLITE_TEST_NODE_RED || require.resolve("node-red"));

function input(node, timeoutMs = 2000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Expected runtime output did not arrive")), timeoutMs);
        node.once("input", msg => { clearTimeout(timer); resolve(msg); });
    });
}

describe("Actual Node-RED runtime", function() {
    let server;
    beforeEach(async function() { server = await mock(); await helper.startServer(); });
    afterEach(async function() { await helper.unload(); await helper.stopServer(); await server.close(); });

    async function load(overrides = {}, controllerOverrides = {}) {
        const flow = [
            { id: "tab", type: "tab", label: "Isolated fixture" },
            { id: "controller", type: "pixlite-controller", host: "127.0.0.1", port: server.port, secure: false, timeoutMs: 300, ...controllerOverrides },
            { id: "action", z: "tab", type: "pixlite-command", controller: "controller", action: "scene", file: "Welcome.scn", count: 0, fadeMs: 0, wires: [["out"]], ...overrides },
            { id: "other-action", z: "tab", type: "pixlite-command", controller: "controller", action: "next", fadeMs: 0, wires: [["out"]] },
            { id: "out", z: "tab", type: "helper" },
            { id: "catch", z: "tab", type: "catch", scope: ["action", "other-action"], uncaught: false, wires: [["errors"]] },
            { id: "errors", z: "tab", type: "helper" },
            { id: "complete", z: "tab", type: "complete", scope: ["action"], wires: [["completions"]] },
            { id: "completions", z: "tab", type: "helper" },
            { id: "status", z: "tab", type: "status", scope: ["action"], wires: [["statuses"]] },
            { id: "statuses", z: "tab", type: "helper" }
        ];
        // Canvas coordinates distinguish runtime nodes from config nodes in real flow files.
        for (const node of flow) if (node.z) { node.x = 200; node.y = 100; }
        await helper.load(pixlite, flow, { controller: { password: PASSWORD } });
        return helper.getNode("action");
    }

    it("rejects expired WebSocket cues and closes a pending connection on unload", async function() {
        const node = await load({}, { persistentWss: true, secure: true, tlsProfile: "advatek",
            expectedMac: "AA:BB:CC:DD:EE:FF", opensslPath: require("node:path").resolve(".local/absent-verifier") });
        const client = helper.getNode("controller").client;
        const caught = input(helper.getNode("errors"));
        node.receive({ pixlite: { expiresAt: Date.now() - 1000 } });
        assert.equal((await caught).pixlite.code, "stale_command");
        await helper.clearFlows();
        assert(client.closed);
        assert.equal(client.transports.size, 0);
        assert.equal(client.operator.listeners.size, 0);
        assert.equal(server.requests.length, 0);
    });
    it("loads and unloads without contacting the controller", async function() {
        await load();
        await helper.clearFlows();
        assert.equal(server.requests.length, 0);
    });
    it("executes input, preserves routing properties and completes exactly once", async function() {
        const node = await load();
        const received = input(helper.getNode("out"));
        let completions = 0;
        const completed = new Promise(resolve => helper.getNode("completions").on("input", () => { completions++; resolve(); }));
        node.receive({ _msgid: "fixture-id", topic: "building/arrival", correlation: 42, payload: true });
        const msg = await received;
        await completed;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(msg._msgid, "fixture-id");
        assert.equal(msg.topic, "building/arrival");
        assert.equal(msg.correlation, 42);
        assert.equal(msg.pixlite.outcome, "acknowledged");
        assert.equal(completions, 1);
    });
    it("applies explicit numeric payload overrides without changing the configured action", async function() {
        const node = await load({ usePayload: true });
        const received = input(helper.getNode("out"));
        node.receive({ payload: { file: "Evening.scn", count: 3, fadeMs: 750 } });
        await received;
        assert.deepEqual(server.requests[1].body.params, { op: "File", file: "Evening.scn", cnt: 3, fadeMs: 750 });
    });
    for (const [name, payload] of [
        ["invalid file", { file: "../bad.scn" }],
        ["string numeric override", { fadeMs: "500" }],
        ["null numeric override", { fadeMs: null }],
        ["unexpected controller override", { host: "192.0.2.1" }],
        ["prototype property", JSON.parse('{"__proto__":{"host":"192.0.2.1"}}')],
        ["non-object override", true]
    ]) {
        it(`routes ${name} to Catch with zero network requests`, async function() {
            const node = await load({ usePayload: true });
            const caught = input(helper.getNode("errors"));
            node.receive({ payload });
            const error = await caught;
            assert.equal(error.pixlite.code, "invalid_input");
            assert.equal(error.pixlite.outcome, "rejected");
            assert.equal(server.requests.length, 0);
            assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        });
    }
    it("reports invalid controller configuration without a request", async function() {
        const node = await load({}, { host: "http://bad?auth=anything" });
        const caught = input(helper.getNode("errors"));
        node.receive({ payload: true });
        assert.equal((await caught).pixlite.code, "invalid_config");
        assert.equal(server.requests.length, 0);
    });
    for (const [kind, configuration] of [
        ["command", { host: "http://invalid-host" }],
        ["read", { secure: true, tlsProfile: "advatek", expectedMac: "", opensslPath: "openssl" }]
    ]) {
        it(`redacts known credentials from invalid ${kind} configuration Catch messages`, async function() {
            const node = await load(kind === "read" ? { type: "pixlite-read", action: "status" } : {}, configuration);
            assert.equal(helper.getNode("controller").client, undefined);
            const auth = createHash("sha256").update(PASSWORD).digest("base64url");
            const req = { routing: "request" }, res = { end() {} };
            const outcomes = [];
            helper.getNode("errors").on("input", msg => outcomes.push(msg));
            const caught = input(helper.getNode("errors"));
            node.receive({ _msgid: "invalid-config-credential", topic: "site/control", req, res,
                payload: { text: PASSWORD, auth }, note: PASSWORD, buffer: Buffer.from(auth), [PASSWORD]: "drop" });
            const result = await caught;
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(result.pixlite.code, "invalid_config");
            assert.equal(result.pixlite.outcome, "rejected");
            assert.equal(result._msgid, "invalid-config-credential");
            assert.equal(result.topic, "site/control");
            assert.equal(result.req, req); assert.equal(result.res, res);
            assert(Buffer.isBuffer(result.buffer));
            const text = JSON.stringify({ payload: result.payload, note: result.note,
                buffer: result.buffer.toString(), logs: helper.log().args });
            assert(!text.includes(PASSWORD)); assert(!text.includes(auth));
            assert(!Object.hasOwn(result, PASSWORD));
            assert.equal(outcomes.length, 1);
            assert.equal(server.requests.length, 0);
            assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        });
    }
    for (const configuration of [
        { tlsProfile: "verify-off" },
        { secure: true, tlsProfile: "advatek", expectedMac: "", opensslPath: "openssl" },
        { secure: true, tlsProfile: "advatek", expectedMac: "AA:BB:CC:DD:EE:FF", opensslPath: "openssl" }
    ]) {
        it(`rejects an invalid imported TLS profile ${JSON.stringify(configuration)} without traffic`, async function() {
            const node = await load({}, configuration);
            const caught = input(helper.getNode("errors"));
            node.receive({ payload: true });
            assert.equal((await caught).pixlite.code, "invalid_config");
            assert.equal(server.requests.length, 0);
            assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        });
    }
    it("forwards explicit Advatek TLS settings and catches verifier failure without traffic or success", async function() {
        this.timeout(16_000);
        // Leave room for the 5 s verifier cap and up to 6 s of Windows cleanup
        // so this fixture observes the verifier error before the request deadline.
        const node = await load({}, { secure: true, tlsProfile: "advatek", expectedMac: "AA:BB:CC:DD:EE:FF",
            opensslPath: require("node:path").resolve(".local/does-not-exist-openssl"), timeoutMs: 13_000 });
        assert.equal(server.requests.length, 0);
        const caught = input(helper.getNode("errors"), 14_000);
        node.receive({ payload: true, note: PASSWORD });
        const error = await caught;
        assert.equal(error.pixlite.code, "tls_verifier");
        assert.equal(error.pixlite.outcome, "failed");
        assert.equal(server.requests.length, 0);
        assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        assert.ok(!JSON.stringify({ error, logs: helper.log().args }).includes(PASSWORD));
    });
    for (const [name, secure] of [
        ["missing", undefined], ["null", null], ["string true", "true"],
        ["string false", "false"], ["numeric zero", 0], ["numeric one", 1]
    ]) {
        it(`rejects an imported ${name} HTTPS flag without cleartext traffic`, async function() {
            const node = await load({}, { secure });
            const caught = input(helper.getNode("errors"));
            node.receive({ payload: true });
            const error = await caught;
            assert.equal(error.pixlite.code, "invalid_config");
            assert.equal(error.pixlite.outcome, "rejected");
            assert.equal(server.requests.length, 0);
            assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        });
    }
    it("routes a TLS purpose failure to Catch without dispatch, success or credential leakage", async function() {
        await server.close();
        const cert = readFileSync(".local/tls/client-only-cert.pem", "utf8");
        server = await mock({ key: readFileSync(".local/tls/client-only-key.pem"), cert });
        const node = await load({}, { secure: true, ca: cert });
        const caught = input(helper.getNode("errors"));
        node.receive({ payload: true, note: PASSWORD });
        const error = await caught;
        assert.equal(error.pixlite.code, "tls_purpose");
        assert.equal(error.pixlite.outcome, "failed");
        assert.equal(server.requests.length, 0);
        assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        assert.ok(!JSON.stringify({ error, logs: helper.log().args }).includes(PASSWORD));
    });
    for (const action of ["status", "statistics", "capabilities", "media"]) {
        it(`supports ${action} reads through the real runtime`, async function() {
            const node = await load({ type: "pixlite-read", action });
            assert.equal(server.requests.length, 0);
            const received = input(helper.getNode("out"));
            node.receive({ payload: null });
            const msg = await received;
            const expected = { status: server.status, statistics: server.statistic, capabilities: server.constant, media: server.files };
            assert.deepEqual(msg.payload, expected[action]);
            assert.equal(msg.pixlite.outcome, "observed");
        });
    }
    for (const action of ["statistics", "capabilities"]) {
        it(`routes malformed ${action} to Catch without a retry or success`, async function() {
            const node = await load({ type: "pixlite-read", action });
            server[action === "statistics" ? "statistic" : "constant"] = null;
            const caught = input(helper.getNode("errors"));
            node.receive({ topic: "monitoring" });
            const error = await caught;
            assert.equal(error.pixlite.code, "protocol_error");
            assert.equal(error.pixlite.outcome, "failed");
            assert.equal(error.topic, "monitoring");
            assert.equal(server.requests.filter(entry => entry.body).length, 1);
            assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        });
    }
    it("keeps known secrets out of Catch, status, success and runtime logs", async function() {
        const node = await load();
        const client = helper.getNode("controller").client;
        server.handle = (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, err: { code: 999, msg: `${PASSWORD} ${client.auth}` } });
        const statuses = [];
        helper.getNode("statuses").on("input", msg => statuses.push(msg));
        const caught = input(helper.getNode("errors"));
        node.receive({ payload: true, note: PASSWORD, buffer: Buffer.from(client.auth) });
        const error = await caught;
        await new Promise(resolve => setImmediate(resolve));
        const serialized = JSON.stringify({ error, statuses, logs: helper.log().args });
        assert.ok(!serialized.includes(PASSWORD));
        assert.ok(!serialized.includes(client.auth));
        assert.ok(!error.error.message.includes(PASSWORD));
        assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        assert.ok(!JSON.stringify(helper._redNodes.getFlows().flows).includes(PASSWORD));
    });
    it("reports unknown outcome through Catch after one accepted write disconnects", async function() {
        server.handle = (entry, req) => req.socket.destroy();
        const node = await load();
        const caught = input(helper.getNode("errors"));
        node.receive({ payload: true });
        const error = await caught;
        assert.equal(error.pixlite.outcome, "unknown");
        assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        assert.equal(server.requests.filter(entry => entry.body).length, 1);
    });
    it("keeps an interrupted operation unknown through Catch and never retries it", async function() {
        server.handle = (entry, req, res, json) => json({ resp: entry.body.req, id: entry.body.id, err: { code: 13, msg: PASSWORD } });
        const node = await load();
        const caught = input(helper.getNode("errors"));
        node.receive({ payload: true });
        const error = await caught;
        assert.equal(error.pixlite.code, "api_interrupted");
        assert.equal(error.pixlite.apiCode, 13);
        assert.equal(error.pixlite.outcome, "unknown");
        assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        assert.equal(server.requests.filter(entry => entry.body).length, 1);
        assert.ok(!JSON.stringify(error).includes(PASSWORD));
    });
    it("rejects competing inputs on a shared controller and never replays them", async function() {
        let accept;
        const accepted = new Promise(resolve => { accept = resolve; });
        server.handle = () => accept();
        const node = await load();
        const errors = [];
        helper.getNode("errors").on("input", msg => errors.push(msg));
        node.receive({ payload: true });
        await accepted;
        const busy = input(helper.getNode("errors"));
        helper.getNode("other-action").receive({ payload: true });
        assert.equal((await busy).pixlite.code, "busy");
        const timedOut = input(helper.getNode("errors"));
        await timedOut;
        assert.equal(errors.length, 2);
        assert.equal(server.requests.filter(entry => entry.body).length, 1);
    });
    it("aborts in-flight work on unload without sending success or another write", async function() {
        let accept;
        const accepted = new Promise(resolve => { accept = resolve; });
        server.handle = () => accept();
        const node = await load();
        const client = helper.getNode("controller").client;
        node.receive({ payload: true });
        await accepted;
        await helper.clearFlows();
        assert.equal(client.closed, true);
        assert.equal(client.active.size, 0);
        assert.equal(node.send.getCalls().filter(call => call.thisValue === node).length, 0);
        assert.equal(server.requests.filter(entry => entry.body).length, 1);
    });
});
