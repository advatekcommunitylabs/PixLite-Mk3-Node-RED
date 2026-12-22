"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { createHash } = require("node:crypto");
const { createRequire } = require("node:module");
const helper = require("node-red-node-test-helper");
const root = require("node:path").resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { PixLiteClient } = require(root + "/lib/client");
const { command, read } = require(root + "/lib/controls");
const { mock } = require("./mock");
const pixlite = require(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const runtimePath = require.resolve(process.env.PIXLITE_TEST_NODE_RED || "node-red");
const runtimeRequire = createRequire(runtimePath);
const httpNodes = runtimeRequire("@node-red/nodes/core/network/21-httpin.js");
helper.init(runtimePath);

const PASSWORD = "audit-fixture-password-82g";
const AUTH = createHash("sha256").update(PASSWORD).digest("base64url");

// Sensitive and __proto__ keys are dropped, not renamed. The literal
// [redacted] key survives without collisions or downstream prototype changes.
function keyedData(password = PASSWORD, auth = AUTH) {
    return Object.assign(JSON.parse('{"__proto__":{"polluted":"fixture-only"}}'), {
        ordinary: "keep-value",
        "[redacted]": "keep-existing-key",
        [password]: "drop-raw-key",
        [`prefix-${password}-suffix`]: "drop-containing-raw-key",
        [auth]: "drop-hash-key",
        [`prefix-${auth}-suffix`]: "drop-containing-hash-key",
        nested: Object.assign(JSON.parse('{"__proto__":{"polluted":"nested-fixture"}}'), {
            unaffected: 42, [password]: "drop-nested-key", [auth]: "drop-nested-hash"
        }),
        echo: `${password} ${auth}`
    });
}

function assertCleanKeys(value, password = PASSWORD, auth = AUTH) {
    const expectedKeys = ["[redacted]", "echo", "nested", "ordinary"];
    assert.deepEqual(Object.keys(value).sort(), expectedKeys.sort());
    assert.equal(value.ordinary, "keep-value");
    assert.equal(value["[redacted]"], "keep-existing-key");
    assert.deepEqual(value.nested, { unaffected: 42 });
    assert.equal(Object.hasOwn(value, "__proto__"), false);
    assert.equal(Object.getPrototypeOf(value), Object.prototype);
    assert.equal({}.polluted, undefined);
    assert.ok(!JSON.stringify(value).includes(password));
    assert.ok(!JSON.stringify(value).includes(auth));
    assert.equal(value.echo, "[redacted] [redacted]");
}

describe("Independent audit: credentials and result metadata", function() {
    let peer, client;
    beforeEach(async function() { peer = await mock(); });
    afterEach(async function() { client?.close(); await peer.close(); });

    function connect(password = PASSWORD) {
        client = new PixLiteClient({ host: "127.0.0.1", port: peer.port, secure: false, timeoutMs: 500, password });
        return client;
    }

    for (const [password, action, write] of [
        ["acknowledged", "pause", true], ["observed", "status", false],
        ["pause", "pause", true], ["status", "status", false],
        ["v1.9", "status", false], ["PixLite A4-S Mk3", "status", false]
    ]) {
        it(`preserves generated metadata and filters device metadata with credential ${JSON.stringify(password)}`, async function() {
            connect(password);
            peer.version.fwVer = `untrusted firmware echo ${password} ${client.auth}`;
            const output = await client.run(write ? command(action, {}) : read(action));
            assert.equal(output.pixlite.action, action);
            assert.equal(output.pixlite.outcome, write ? "acknowledged" : "observed");
            assert.equal(output.pixlite.api, "v1.9");
            // Model text is controller-supplied, unlike action/outcome/API enums.
            if ("PixLite A4-S Mk3".includes(password)) assert.ok(!output.pixlite.model.includes(password));
            else assert.equal(output.pixlite.model, "PixLite A4-S Mk3");
            assert.equal(output.pixlite.requestId, 1);
            assert.ok(Date.parse(output.pixlite[write ? "acknowledgedAt" : "observedAt"]));
            assert.ok(!output.pixlite.firmware.includes(password));
            assert.ok(!output.pixlite.firmware.includes(client.auth));
        });
    }

    it("drops raw/hash credential keys recursively and preserves unaffected own properties", function() {
        connect();
        const original = keyedData();
        assertCleanKeys(client.safe(original));
        assert.equal(original[PASSWORD], "drop-raw-key", "sanitization must not mutate its source");
        assert.equal(original.nested[PASSWORD], "drop-nested-key");
    });

    it("drops sensitive keys from controller status payloads before success output", async function() {
        connect();
        peer.status = keyedData();
        const output = await client.run(read("status"));
        assert.equal(output.pixlite.outcome, "observed");
        assertCleanKeys(output.payload);
    });
});

describe("Independent audit: actual HTTP In, PixLite and HTTP Response routing", function() {
    let peer, httpServer;
    beforeEach(async function() { peer = await mock(); await helper.startServer(); });
    afterEach(async function() {
        if (httpServer) {
            httpServer.closeAllConnections();
            await new Promise(resolve => httpServer.close(resolve));
            httpServer = undefined;
        }
        await helper.unload();
        await helper.stopServer();
        await peer.close();
    });

    async function load(rejectOperation) {
        let nodeApp;
        const flow = [
            { id: "audit-tab", type: "tab", label: "Audit HTTP loopback only" },
            { id: "audit-config", type: "pixlite-controller", host: "127.0.0.1", port: peer.port, secure: false, timeoutMs: 500 },
            { id: "audit-in", type: "http in", method: "get", url: "/audit-pixlite", wires: [["audit-before"]] },
            { id: "audit-before", type: "helper", wires: [["audit-command"]] },
            { id: "audit-command", type: "pixlite-command", controller: "audit-config", action: "pause", fadeMs: 0, wires: [["audit-after"]] },
            { id: "audit-catch", type: "catch", scope: ["audit-command"], uncaught: false, wires: [["audit-after"]] },
            { id: "audit-after", type: "helper", wires: [["audit-response"]] },
            { id: "audit-response", type: "http response", statusCode: "", headers: {}, wires: [] }
        ];
        for (const node of flow) if (node.type !== "tab" && node.type !== "pixlite-controller") {
            Object.assign(node, { z: "audit-tab", x: 200, y: 100 });
        }
        await helper.load(RED => {
            pixlite(RED);
            httpNodes(RED);
            nodeApp = RED.httpNode;
        }, flow, { "audit-config": { password: PASSWORD } });

        const state = { completions: 0, delivered: [], original: undefined };
        const action = helper.getNode("audit-command");
        const complete = action._complete;
        action._complete = function(msg, error) {
            state.completions++;
            return complete.call(this, msg, error);
        };
        helper.getNode("audit-before").on("input", msg => {
            state.original = { req: msg.req, res: msg.res, rawResponse: msg.res._res, id: msg._msgid };
            msg.note = keyedData();
            msg.payload = keyedData();
            msg[PASSWORD] = "drop-top-level-raw-key";
            msg[AUTH] = "drop-top-level-hash-key";
            Object.defineProperty(msg, "__proto__", {
                value: { polluted: "top-level-fixture" }, enumerable: true, configurable: true, writable: true
            });
            helper.getNode("audit-before").send(msg);
        });
        helper.getNode("audit-after").on("input", msg => {
            state.delivered.push({ req: msg.req, res: msg.res, id: msg._msgid, note: msg.note, payload: msg.payload, pixlite: msg.pixlite,
                sensitiveKeys: Object.keys(msg).filter(key => key.includes(PASSWORD) || key.includes(AUTH) || key === "__proto__"),
                prototype: Object.getPrototypeOf(msg) });
            msg.statusCode = rejectOperation ? 409 : 200;
            msg.payload = { outcome: msg.pixlite.outcome, code: msg.pixlite.code || null, note: msg.note };
            helper.getNode("audit-after").send(msg);
        });
        if (rejectOperation) peer.handle = (entry, request, response, json) => {
            json({ resp: entry.body.req, id: entry.body.id, err: { code: 13, msg: `${PASSWORD} ${AUTH}` } });
        };
        httpServer = http.createServer(nodeApp);
        await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
        return state;
    }

    function request() {
        return new Promise((resolve, reject) => {
            const req = http.get({ hostname: "127.0.0.1", port: httpServer.address().port, path: "/audit-pixlite" }, res => {
                let text = "";
                res.setEncoding("utf8");
                res.on("data", chunk => { text += chunk; });
                res.on("error", reject);
                res.on("end", () => {
                    try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
                    catch (error) { reject(error); }
                });
            });
            req.setTimeout(1500, () => req.destroy(new Error("HTTP Response did not complete through the PixLite flow")));
            req.on("error", reject);
        });
    }

    for (const rejectOperation of [false, true]) {
        it(`preserves actual request/response handles, sanitized data and one completion on ${rejectOperation ? "Catch error" : "success"}`, async function() {
            const state = await load(rejectOperation);
            const response = await request();
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(response.status, rejectOperation ? 409 : 200);
            assert.equal(response.body.outcome, rejectOperation ? "unknown" : "acknowledged");
            assert.equal(response.body.code, rejectOperation ? "api_interrupted" : null);
            assertCleanKeys(response.body.note);
            assert.equal(state.delivered.length, 1);
            assert.equal(state.completions, 1);
            const msg = state.delivered[0];
            assert.equal(msg.req, state.original.req);
            assert.equal(msg.res, state.original.res);
            assert.equal(msg.res._res, state.original.rawResponse);
            assert.equal(msg.id, state.original.id);
            assert.deepEqual(msg.sensitiveKeys, []);
            assert.equal(msg.prototype, Object.prototype);
            assertCleanKeys(msg.note);
            if (rejectOperation) assertCleanKeys(msg.payload);
            assert.equal(peer.requests.filter(entry => entry.body?.req === "playbackCtrl").length, 1);
        });
    }
});
