"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const helper = require("node-red-node-test-helper");
const flow = JSON.parse(fs.readFileSync(path.join(process.env.PIXLITE_TEST_EXAMPLES || path.resolve(__dirname, "../examples"), "05 Statistics monitoring.json"), "utf8"));
const source = flow.find(node => node.type === "function");
const { runtimePath, requireFromRuntime } = require("./node-red-runtime");
const rbe = requireFromRuntime("@node-red/nodes/core/function/rbe");
const trigger = requireFromRuntime("@node-red/nodes/core/function/89-trigger");
const functionNode = requireFromRuntime("@node-red/nodes/core/function/10-function");
const inject = requireFromRuntime("@node-red/nodes/core/common/20-inject");
const comment = requireFromRuntime("@node-red/nodes/core/common/90-comment");
const pixlite = require(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const { mock } = require("./mock");
helper.init(runtimePath);

describe("Statistics monitoring example", function() {
    let values, errors;
    beforeEach(function() { values = new Map(); errors = []; });
    function run(msg, threshold = 60) {
        return vm.runInNewContext("(function() {" + source.func + "})()", {
            msg, env: { get: () => threshold }, context: { get: key => values.get(key), set: (key, value) => values.set(key, value) },
            node: { error: error => errors.push(error) }, Date
        });
    }
    const reading = value => ({ payload: { dev: { temp: { current: value } } }, pixlite: { observedAt: new Date().toISOString() } });
    it("preserves zero and negative Celsius readings without inventing sample times", function() {
        for (const value of [0, -12.5, 60]) {
            const result = run(reading(value));
            assert.equal(result.monitoring.state, "normal");
            assert.equal(result.monitoring.value, value);
            assert.equal(result.monitoring.unit, "degC");
            assert.equal(result.monitoring.sampleTime, null);
        }
    });
    it("reports threshold and fault-to-recovery without asserting new sensor samples", function() {
        assert.equal(run(reading(61)).monitoring.state, "above");
        const result = run(reading(35));
        assert.equal(result.monitoring.state, "normal");
        assert.equal(result.monitoring.lastReported.value, 35);
    });
    it("keeps identical repeated reports and their receipt times distinct from sample freshness", function() {
        const result = run(reading(35));
        const repeated = run(reading(35));
        assert.equal(repeated.monitoring.value, result.monitoring.value);
        assert.equal(repeated.monitoring.sampleTime, null);
    });
    it("marks absent or null sensors not_reported and retains the historical value separately", function() {
        run(reading(35));
        for (const value of [undefined, null]) {
            const result = run(reading(value));
            assert.equal(result.monitoring.state, "not_reported");
            assert(!Object.hasOwn(result.monitoring, "value"));
            assert.equal(result.monitoring.lastReported.value, 35);
        }
    });
    it("refuses malformed or nonfinite temperatures", function() {
        for (const value of ["35", NaN, Infinity, {}, true]) assert.equal(run(reading(value)).monitoring.state, "unavailable");
    });
    it("marks missing, future or old observation timestamps stale", function() {
        for (const observedAt of [undefined, "invalid", new Date(Date.now() + 60000).toISOString(), new Date(Date.now() - 30001).toISOString()]) {
            const msg = reading(35); msg.pixlite.observedAt = observedAt;
            assert.equal(run(msg).monitoring.state, "stale");
        }
    });
    it("does not reuse a last-reported value as a current reading after disconnect or timeout", function() {
        run(reading(35));
        const failed = run({ error: { message: "Request timed out" }, pixlite: { code: "timeout" } });
        assert.equal(failed.monitoring.state, "unavailable");
        assert.equal(failed.monitoring.reason, "timeout");
        assert(!Object.hasOwn(failed.monitoring, "value"));
        assert.equal(failed.monitoring.lastReported.value, 35);
        assert.equal(run({ payload: { monitoringStale: true } }).monitoring.state, "stale");
        assert.equal(run(reading(35)).monitoring.state, "normal");
    });
    it("validates configurable thresholds", function() {
        for (const threshold of [null, "", NaN, Infinity]) assert.equal(run(reading(35), threshold), null);
        assert.equal(errors.length, 4);
        assert.equal(run(reading(35), 30).monitoring.state, "above");
        assert.equal(run(reading(35), "30").monitoring.state, "above");
    });
    describe("core monitoring blocks", function() {
        beforeEach(async function() { await helper.startServer(); });
        afterEach(async function() { await helper.unload(); await helper.stopServer(); });
        it("emits only state transitions through the actual change-detection block", async function() {
            await helper.load(rbe, [{ ...flow.find(n => n.type === "rbe"), id: "changes", wires: [["out"]] }, { id: "out", type: "helper" }]);
            const results = [];
            helper.getNode("out").on("input", msg => results.push(msg.monitoring.state));
            for (const state of ["normal", "normal", "above", "above", "unavailable", "normal"]) {
                helper.getNode("changes").receive({ payload: {}, topic: "controller/temperature", monitoring: { state } });
            }
            await new Promise(resolve => setTimeout(resolve, 50));
            assert.deepEqual(results, ["normal", "above", "unavailable", "normal"]);
        });
        it("reports stale when no further observations arrive and clears timers on unload", async function() {
            await helper.load(trigger, [{ ...flow.find(n => n.type === "trigger"), id: "watch", duration: "30", units: "ms", wires: [["out"]] }, { id: "out", type: "helper" }]);
            const received = new Promise(resolve => helper.getNode("out").once("input", resolve));
            helper.getNode("watch").receive(reading(35));
            assert.equal((await received).payload.monitoringStale, true);
            await helper.unload();
        });
    });
    describe("complete imported flow", function() {
        let server;
        beforeEach(async function() { server = await mock(); await helper.startServer(); });
        afterEach(async function() { await helper.unload(); await helper.stopServer(); await server.close(); });
        it("runs real reads, Function thresholds, change detection, Catch and recovery without startup traffic", async function() {
            const nodes = JSON.parse(JSON.stringify(flow));
            for (const n of nodes) {
                if (n.type === "pixlite-controller") Object.assign(n, { host: "127.0.0.1", port: server.port, secure: false, tlsProfile: "standard", expectedMac: "" });
                if (n.type === "debug") n.type = "helper";
                if (n.type === "tab") n.env[0].value = "30";
            }
            await helper.load([pixlite, functionNode, inject, comment, rbe, trigger], nodes, { "pixlite-stats-controller": { password: "fixture-password" } });
            assert.equal(server.requests.length, 0);
            const event = () => new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error("Monitoring event did not arrive")), 2000);
                helper.getNode("pixlite-stats-events").once("input", msg => { clearTimeout(timer); resolve(msg); });
            });
            const readStatistics = async expected => {
                const received = event();
                helper.getNode("pixlite-stats-inject").receive({});
                assert.equal((await received).monitoring.state, expected);
            };
            server.statistic = { dev: { temp: { current: 32.5 } } };
            await readStatistics("above");
            server.statistic.dev.temp.current = 0;
            await readStatistics("normal");
            server.handle = (entry, request, response, json) => json({ resp: entry.body.req, id: entry.body.id, err: 16 });
            await readStatistics("unavailable");
            server.handle = null;
            await readStatistics("normal");
            server.statistic = { dev: { temp: null }, pixPwrOuts: null };
            await readStatistics("not_reported");
            assert(server.requests.filter(entry => entry.body).every(entry => entry.body.req === "statisticRead"));
        });
    });
});
