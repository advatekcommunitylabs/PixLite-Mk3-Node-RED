"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const helper = require("node-red-node-test-helper");
const pixlite = require(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { mock } = require("./mock");
const { runtimePath, requireFromRuntime } = require("./node-red-runtime");
const functionNode = requireFromRuntime("@node-red/nodes/core/function/10-function");
const inject = requireFromRuntime("@node-red/nodes/core/common/20-inject");
const comment = requireFromRuntime("@node-red/nodes/core/common/90-comment");
const switches = requireFromRuntime("@node-red/nodes/core/function/10-switch");
const rbe = requireFromRuntime("@node-red/nodes/core/function/rbe");
helper.init(runtimePath);

describe("Monitoring node in Node-RED", function() {
    let server;
    beforeEach(async function() {
        server = await mock();
        server.version.apiVer[0].min = [0, 10];
        server.constant.dev = { macAddr: "AA:BB:CC:DD:EE:FF", pixPorts: 4, pwrBanksIn: 1, ethPorts: 2, pwrOut: true, pwrPixVolts: true };
        server.statistic = { dev: { temp: { current: 0 }, bankVolt: [24000] },
            pixPwrOuts: { current: [1000, 0, 0, 0], stat: ["OvrCur", "Good", "Good", "Good"] },
            ethProt: { inUni: { sACN: { uniNum: [42], timedOut: [false] } } } };
        await helper.startServer();
    });
    afterEach(async function() { await helper.unload(); await helper.stopServer(); await server.close(); });
    async function load(settings = {}) {
        const flow = [
            { id: "tab", type: "tab", label: "Monitoring fixture" },
            { id: "controller", type: "pixlite-controller", host: "127.0.0.1", port: server.port, secure: false, timeoutMs: 500 },
            { id: "monitor", type: "pixlite-monitor", controller: "controller", metric: "temperature", index: 1, protocol: "sACN", ...settings, wires: [["out"]] },
            { id: "out", type: "helper" },
            { id: "catch", type: "catch", scope: ["monitor"], uncaught: false, wires: [["errors"]] },
            { id: "errors", type: "helper" }
        ];
        for (const node of flow) if (node.type !== "tab" && node.type !== "pixlite-controller") Object.assign(node, { z: "tab", x: 200, y: 100 });
        await helper.load(pixlite, flow, { controller: { password: "fixture-monitor" } });
        return helper.getNode("monitor");
    }
    function output(id = "out") {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Expected monitoring output")), 2000);
            helper.getNode(id).once("input", msg => { clearTimeout(timer); resolve(msg); });
        });
    }
    it("deploys and closes without any device traffic", async function() {
        await load(); await helper.clearFlows(); assert.equal(server.requests.length, 0);
    });
    it("preserves routing and zero values with the negotiated API and no write", async function() {
        const node = await load(); const received = output();
        node.receive({ _msgid: "monitor-id", topic: "site/rack/temp", correlation: 14, payload: true });
        const msg = await received;
        assert.equal(msg.payload.value, 0); assert.equal(msg.payload.quality, "reported");
        assert.equal(msg.payload.unit, "degC"); assert.equal(msg.payload.sampleTime, null);
        assert.equal(msg.topic, "site/rack/temp"); assert.equal(msg.correlation, 14);
        assert.equal(msg.pixlite.api, "v1.10"); assert.equal(msg.pixlite.outcome, "observed");
        assert.equal(msg.pixlite.controllerId, "controller");
        assert.deepEqual(server.requests.filter(r => r.body).map(r => r.body.req), ["constantRead", "statisticRead"]);
    });
    for (const metric of ["outputCurrent", "outputVoltage", "powerState", "fuseGood"]) {
        it(`reports unsupported ${metric} on a controller without power sensing`, async function() {
            server.constant.dev.pwrOut = false; server.constant.dev.pwrPixVolts = false; server.statistic.pixPwrOuts = null;
            const node = await load({ metric }); const received = output(); node.receive({});
            const msg = await received;
            assert.equal(msg.payload.quality, "unsupported"); assert.equal(msg.payload.value, null);
        });
    }
    it("reports overcurrent and recovery literally without resetting the fuse", async function() {
        const node = await load({ metric: "powerState", index: "1" });
        let received = output(); node.receive({}); assert.equal((await received).payload.value, "OvrCur");
        server.statistic.pixPwrOuts.stat[0] = "Good";
        received = output(); node.receive({}); assert.equal((await received).payload.value, "Good");
        assert(server.requests.filter(r => r.body).every(r => ["constantRead", "statisticRead"].includes(r.body.req)));
    });
    it("correlates a raw timeout flag to the reported universe without inventing loss polarity", async function() {
        const node = await load({ metric: "signalTimedOut", index: "1" }); const received = output(); node.receive({});
        const { payload } = await received;
        assert.equal(payload.universe, 42); assert.equal(payload.value, false); assert.equal(payload.semantics, "raw_timed_out");
    });
    for (const settings of [{ metric: "reset" }, { metric: "__proto__" }, { metric: "outputCurrent", index: "" }, { metric: "outputCurrent", index: 0 }, { metric: "signalTimedOut", protocol: "unknown" }]) {
        it(`rejects invalid imported settings ${JSON.stringify(settings)} before network traffic`, async function() {
            const node = await load(settings); const received = output("errors"); node.receive({});
            assert.equal((await received).pixlite.code, "invalid_input"); assert.equal(server.requests.length, 0);
        });
    }
    it("routes read failure to Catch, with no stale success or automatic retry", async function() {
        const node = await load();
        server.handle = (entry, request, response) => response.destroy();
        const received = output("errors"); node.receive({});
        const msg = await received; assert.equal(msg.pixlite.outcome, "failed");
        assert.equal(msg.pixlite.action, "monitor"); assert.equal(server.requests.length, 2);
    });
    it("retains the original one-shot editor reading choices", function() {
        const definitions = {};
        const html = fs.readFileSync(process.env.PIXLITE_TEST_EDITOR || path.join(root, "nodes/pixlite.html"), "utf8");
        vm.runInNewContext(html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1], {
            RED: { nodes: { registerType: (name, definition) => { definitions[name] = definition; } }, editor: { getEditStack: () => [] } }, URL
        });
        const def = definitions["pixlite-monitor"];
        for (const metric of ["temperature", "temperatureMin", "temperatureMax", "cpu", "inputVoltage", "outputCurrent", "outputVoltage", "powerState", "fuseGood", "inputFrameRate", "outputFrameRate", "recordFrameRate", "ethernetLink", "signalTimedOut"]) {
            assert(def.defaults.metric.validate(metric));
            assert(html.includes(`value="${metric}"`));
            assert(def.label.call({ metric, index: 1 }));
        }
        for (const index of [0, "", null, true, 1.5, 256]) assert.equal(def.defaults.index.validate.call({ metric: "outputCurrent" }, index), false);
        assert(def.defaults.index.validate.call({ metric: "signalTimedOut" }, "65535"));
        assert.equal(def.defaults.protocol.validate.call({ metric: "signalTimedOut" }, "Artnet"), false);
    });
    it("runs the shared-statistics example and health transition without startup requests", async function() {
        const flows = JSON.parse(fs.readFileSync(path.join(process.env.PIXLITE_TEST_EXAMPLES || path.join(root, "examples"), "06 Selected statistics.json"), "utf8"));
        for (const n of flows) {
            if (n.type === "pixlite-controller") Object.assign(n, { host: "127.0.0.1", port: server.port, secure: false, tlsProfile: "standard", expectedMac: "" });
            if (n.type === "debug") n.type = "helper";
        }
        server.handle = (entry, req, res, json) => {
            const response = result => json({ resp: entry.body.req, id: entry.body.id, result });
            if (entry.body.req === "configRead") return response({ config: { auxPort: { mode: [] }, pix: { dataSrc: "sACN" }, trig: { src: [] } } });
            if (entry.body.req === "constantRead") return response({ constant: server.constant });
            if (entry.body.req === "statisticRead") return response({ statistic: server.statistic });
            if (entry.body.req === "statusRead") return response({ status: { mode: "live", state: {}, store: [] } });
        };
        await helper.load([pixlite, functionNode, inject, comment, switches, rbe], flows, { "pixlite-typed-controller": { password: "fixture-monitor" } });
        assert.equal(server.requests.length, 0);
        let received = output("pixlite-typed-out");
        const initialHealth = output("pixlite-typed-alarm");
        helper.getNode("pixlite-typed-read").receive({});
        const current = await received;
        await initialHealth;
        assert.equal(current.payload.value, 1); assert.equal(current.payload.port, 1); assert.equal(current.payload.unit, "A");
        assert.equal(server.requests.filter(r => r.body?.req === "statisticRead").length, 1);
        server.statistic.dev.temp.current = 61;
        received = output("pixlite-typed-alarm");
        helper.getNode("pixlite-typed-read").receive({});
        assert.equal((await received).payload.health, "error");
        server.constant.dev.pwrOut = false;
        received = output("pixlite-typed-out");
        helper.getNode("pixlite-typed-read").receive({});
        assert.equal((await received).payload.quality, "unsupported");
    });
});
