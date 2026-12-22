"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const tls = require("node:tls");
const helper = require("node-red-node-test-helper");
const { controller, clientModule, nodesModule, waitFor } = require("./operator-fixture");

helper.init(process.env.PIXLITE_TEST_NODE_RED || require.resolve("node-red"));

describe("WebSocket flow lifecycle", function() {
    let bench, connections, verify;
    beforeEach(async function() {
        const cert = fs.readFileSync(".local/tls/cert.pem");
        bench = await controller({ cert, key: fs.readFileSync(".local/tls/key.pem") });
        connections = 0;
        verify = ({ host, port, signal }) => new Promise((resolve, reject) => {
            const socket = tls.connect({ host, port, signal, ca: cert }, () => resolve(socket));
            socket.once("error", reject);
        });
        await helper.startServer();
    });
    afterEach(async function() {
        await helper.unload();
        await helper.stopServer();
        await bench.close();
    });

    async function load(disabled = false) {
        const nodes = nodesModule(clientModule({
            createAdvatekProfile: () => ({}),
            connectVerifiedTLS(options) { connections++; return verify(options); }
        }));
        const settings = { ...bench.options, type: "pixlite-controller" };
        delete settings.password;
        const flow = [
            { id: "tab", type: "tab", disabled }, { id: "device", ...settings }, { id: "other", ...settings },
            { id: "cue", type: "pixlite-command", action: "pause", fadeMs: 0, controller: "device", wires: [["ack"]] },
            { id: "stats", type: "pixlite-statistics", controller: "device", polling: "manual", wires: [["sample"], []] },
            { id: "ack", type: "helper" }, { id: "sample", type: "helper" },
            { id: "catch", type: "catch", scope: ["cue"], wires: [["error"]] },
            { id: "error", type: "helper" }
        ];
        for (const node of flow.slice(3)) Object.assign(node, { z: "tab", x: 120, y: 120 });
        await helper.load(nodes, flow, { device: { password: bench.options.password } });
        return helper.getNode("device");
    }

    it("accepts one command when Read statistics has just sent its first request", async function() {
        const device = await load();
        await waitFor(() => device.client.operator.state === "ready");
        const socket = device.client.operator.connection.socket;
        const send = socket.send;
        const cue = helper.getNode("cue"), stats = helper.getNode("stats");
        const errors = [];
        helper.getNode("error").on("input", msg => errors.push(msg));
        socket.send = function(data, ...args) {
            const result = send.call(this, data, ...args);
            if (JSON.parse(data).req === "constantRead") globalThis.queueMicrotask(() => cue.receive({}));
            return result;
        };
        let ack, sample;
        helper.getNode("ack").on("input", msg => { ack = msg; });
        helper.getNode("sample").on("input", msg => { sample = msg; });
        stats.receive({});
        await waitFor(() => errors.length || (ack && sample));
        assert.deepEqual(errors, []);
        assert.equal(ack.pixlite.outcome, "acknowledged");
        assert.equal(sample.payload.kind, "pixlite-snapshot");
        assert.deepEqual(bench.requests.map(r => r.req),
            ["constantRead", "constantRead", "configRead", "statusRead", "statisticRead", "playbackCtrl"]);
        assert.equal(bench.upgrades.length, 1);
    });

    it("opens no connections for disabled flows or unused configurations", async function() {
        await load(true);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(connections, 0);
        assert.equal(bench.upgrades.length, 0);
    });

    it("retains a statistics consumer and releases the last user on partial removal", async function() {
        const device = await load();
        await waitFor(() => device.client.operator.state === "ready");
        await helper.getNode("cue").close(true);
        assert.equal(device.client.operator.listeners.size, 1);
        assert(device.client.operator.connection.ready);
        await helper.getNode("stats").close(true);
        await waitFor(() => bench.socket.readyState === 3);
        assert.equal(device.client.closed, false);
        assert.equal(device.client.transports.size, 0);
        assert.equal(device.client.operator.timer, undefined);
        device.attachOperator(helper.getNode("error"));
        await waitFor(() => bench.upgrades.length === 2 && device.client.operator.connection?.ready);
        assert.deepEqual(bench.requests.map(r => r.req), ["constantRead", "constantRead"]);
    });

    it("rejects a cue expiring during synchronous status handling before WebSocket send", async function() {
        const device = await load();
        await waitFor(() => device.client.operator.state === "ready");
        const cue = helper.getNode("cue"), errors = [];
        helper.getNode("error").on("input", msg => errors.push(msg));
        const original = Date.now, status = cue.status;
        let advanced = false;
        cue.status = function(value) {
            if (value.text === "requesting") {
                advanced = true;
                Date.now = () => original() + 60000;
            }
            return status.call(this, value);
        };
        try {
            cue.receive({ pixlite: { expiresAt: original() + 30000 } });
            await waitFor(() => errors.length);
        } finally { Date.now = original; cue.status = status; }
        assert(advanced);
        assert.equal(errors[0].pixlite.code, "stale_command");
        assert.equal(errors[0].pixlite.outcome, "rejected");
        assert.deepEqual(bench.requests.map(r => r.req), ["constantRead"]);
        assert.equal(device.client.operator.connection.pending, undefined);
        assert(device.client.operator.connection.ready);
    });

    it("logs a safe cleanup failure and retains the identity when the verifier cannot settle", async function() {
        let fail;
        verify = () => new Promise((resolve, reject) => { fail = reject; });
        const device = await load();
        await waitFor(() => fail);
        const errors = [];
        device.error = error => errors.push(String(error));
        await helper.getNode("cue").close(true);
        const closing = helper.getNode("stats").close(true);
        fail(Object.assign(new Error("private details"), { cleanupIncomplete: true }));
        await closing;
        assert.equal(errors.length, 1);
        assert.match(errors[0], /cleanup incomplete/);
        assert(!errors[0].includes("private details"));
        const other = helper.getNode("other");
        other.attachOperator(helper.getNode("error"));
        assert.equal(other.configError.code, "cleanup_incomplete");
        assert.equal(connections, 1);
        assert.equal(bench.upgrades.length, 0);
    });
});
