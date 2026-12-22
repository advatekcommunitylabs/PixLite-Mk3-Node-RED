"use strict";

const assert = require("node:assert/strict");
const { METRICS, monitorRequest, project } = require("../lib/monitoring");

describe("Typed monitoring metrics", function() {
    const dev = { pixPorts: 2, pwrBanksIn: 2, pwrOut: true, pwrPixVolts: true, ethPorts: 2 };
    const stats = () => ({
        dev: { temp: { current: 32.5, min: -1, max: 45 }, cpu: 12.5, bankVolt: [5000, 0] },
        pixPwrOuts: { current: [1000, 0], voltage: [4900, 0], stat: ["Good", "OvrCur"], fuseGood: [true, false] },
        pixData: { inFrmRate: 45, outFrmRate: 46, recFrmRate: 0 },
        eth: { extp: { linkUp: [true, false] } },
        ethProt: { inUni: { sACN: { uniNum: [1, 2], timedOut: [false, true] }, artNet: { uniNum: [32768], timedOut: [true] } } }
    });
    const read = (metric, options = {}, values = stats(), constants = dev) => project(monitorRequest({ metric, ...options }), values, constants);
    it("never reports output voltage when its parent power capability is false or missing", function() {
        for (const pwrOut of [false, undefined, null]) {
            const result = read("outputVoltage", {}, stats(), { ...dev, pwrOut, pwrPixVolts: true });
            assert.equal(result.value, null);
            assert.equal(result.quality, pwrOut === false ? "unsupported" : "unavailable");
        }
    });
    it("preserves the legacy physical-fuse state only for the API v1.9 fallback", function() {
        const values = stats(); values.pixPwrOuts.stat[0] = "FuseBlwn";
        const control = monitorRequest({ metric: "powerState" });
        assert.equal(project(control, values, dev, 9).value, "FuseBlwn");
        assert.equal(project(control, values, dev, 9).quality, "reported");
        assert.equal(project(control, values, dev, 10).quality, "unavailable");
    });
    it("uses only documented read requests with selected subtrees", function() {
        for (const metric of Object.keys(METRICS)) {
            const request = monitorRequest({ metric });
            assert.equal(request.req, METRICS[metric].source === "status" ? "statusRead" : "statisticRead");
            assert.equal(request.write, false);
            assert.equal(request.action, "monitor");
            assert.equal(request.params.path.length, 1);
        }
        assert.deepEqual(monitorRequest({ metric: "signalTimedOut", protocol: "artNet" }).params, { path: ["ethProt.inUni.artNet"] });
    });
    it("validates metric, port/bank index and protocol without coercing user input", function() {
        for (const metric of ["__proto__", "constructor", "modeLive", undefined]) assert.throws(() => monitorRequest({ metric }), { code: "invalid_input" });
        for (const index of [0, -1, 1.5, "1", NaN, Infinity, 256]) assert.throws(() => monitorRequest({ metric: "outputCurrent", index }), { code: "invalid_input" });
        for (const protocol of ["Art-Net", "sacn", "__proto__", {}]) assert.throws(() => monitorRequest({ metric: "signalTimedOut", protocol }), { code: "invalid_input" });
        assert.throws(() => monitorRequest(Object.create({ metric: "temperature" })), { code: "invalid_input" });
        assert.throws(() => monitorRequest(Object.defineProperty({}, "metric", { get() { throw Error("must not run"); } })), { code: "invalid_input" });
    });
    for (const [metric, value, unit] of [
        ["temperature", 32.5, "degC"], ["temperatureMin", -1, "degC"], ["temperatureMax", 45, "degC"],
        ["cpu", 12.5, "%"], ["inputVoltage", 5000, "mV"], ["outputCurrent", 1000, "mA"],
        ["outputVoltage", 4900, "mV"], ["powerState", "Good", "state"], ["fuseGood", true, "boolean"],
        ["inputFrameRate", 45, "Hz"], ["outputFrameRate", 46, "Hz"], ["recordFrameRate", 0, "Hz"], ["ethernetLink", true, "boolean"]
    ]) {
        it(`projects ${metric} in its native unit`, function() {
            const result = read(metric);
            assert.equal(result.value, value);
            assert.equal(result.unit, unit);
            assert.equal(result.quality, "reported");
            assert(!Object.hasOwn(result, "sampleTime"));
        });
    }
    it("maps one-based ports and banks without losing zero or false values", function() {
        for (const metric of ["inputVoltage", "outputCurrent", "outputVoltage"]) assert.equal(read(metric, { index: 2 }).value, 0);
        assert.equal(read("fuseGood", { index: 2 }).value, false);
        assert.equal(read("ethernetLink", { index: 2 }).value, false);
        assert.equal(read("powerState", { index: 2 }).value, "OvrCur");
        assert.equal(read("outputCurrent", { index: 2 }).port, 2);
    });
    it("distinguishes an unsupported power sensor from a zero reading or missing capability", function() {
        for (const metric of ["outputCurrent", "powerState", "fuseGood"]) {
            const result = read(metric, {}, { pixPwrOuts: null }, { ...dev, pwrOut: false });
            assert.equal(result.quality, "unsupported"); assert.equal(result.value, null);
        }
        assert.equal(read("outputVoltage", {}, stats(), { ...dev, pwrPixVolts: false }).quality, "unsupported");
        assert.equal(read("inputVoltage", {}, stats(), { ...dev, pwrBanksIn: 0 }).quality, "unsupported");
        assert.equal(read("outputCurrent", {}, stats(), {}).quality, "unavailable");
    });
    it("rejects missing, malformed and mismatched per-port arrays", function() {
        for (const current of [null, undefined, [], [1], [1, 2, 3], "1", [null, 1], [NaN, 1], [1.5, 1], [-1, 1]]) {
            const values = stats(); values.pixPwrOuts.current = current;
            assert.equal(read("outputCurrent", {}, values).quality, "unavailable");
        }
        assert.equal(read("outputCurrent", { index: 3 }).quality, "unsupported");
        assert.equal(read("outputCurrent", {}, stats(), { ...dev, pixPorts: "2" }).quality, "unavailable");
    });
    it("refuses nonfinite, coerced and out-of-range scalar values", function() {
        for (const temperature of [null, undefined, NaN, Infinity, "32", true]) {
            const values = stats(); values.dev.temp.current = temperature;
            assert.equal(read("temperature", {}, values).quality, "unavailable");
        }
        for (const cpu of [-1, 101, NaN, Infinity]) {
            const values = stats(); values.dev.cpu = cpu;
            assert.equal(read("cpu", {}, values).quality, "unavailable");
        }
    });
    it("does not consume inherited readings, capabilities or getters", function() {
        const values = stats();
        values.dev.temp = Object.create({ current: 35 });
        assert.equal(read("temperature", {}, values).quality, "unavailable");
        Object.defineProperty(values.dev.temp, "current", { get() { throw Error("must not run"); } });
        assert.equal(read("temperature", {}, values).quality, "unavailable");
        assert.equal(read("outputCurrent", {}, stats(), Object.create(dev)).quality, "unavailable");
    });
    it("keeps stream flags literal and associates them with the reported universe", function() {
        const sACN = read("signalTimedOut", { index: 2 });
        assert.equal(sACN.value, true); assert.equal(sACN.universe, 2);
        assert.equal(sACN.protocol, "sACN"); assert.equal(sACN.semantics, "raw_timed_out");
        assert.equal(read("signalTimedOut").value, false);
        assert.equal(read("signalTimedOut", { protocol: "artNet" }).universe, 32768);
        assert(!Object.hasOwn(sACN, "lost"));
    });
    it("distinguishes unconfigured and unused streams from malformed stream arrays", function() {
        let values = stats(); values.ethProt.inUni.sACN = null;
        assert.equal(read("signalTimedOut", {}, values).quality, "unsupported");
        values = stats(); values.ethProt.inUni.sACN.uniNum[0] = 0;
        assert.equal(read("signalTimedOut", {}, values).reason, "unused_stream");
        values = stats(); values.ethProt.inUni.sACN.timedOut = [true];
        assert.equal(read("signalTimedOut", {}, values).quality, "unavailable");
        values = stats(); values.ethProt.inUni.sACN.uniNum[0] = 64000;
        assert.equal(read("signalTimedOut", {}, values).quality, "unavailable");
    });
    it("preserves only documented power states without inventing an overcurrent inference", function() {
        const values = stats(); values.pixPwrOuts.stat[0] = "Inactv";
        assert.equal(read("powerState", {}, values).value, "Inactv");
        values.pixPwrOuts.stat[0] = "unrecognised";
        assert.equal(read("powerState", {}, values).quality, "unavailable");
        assert.equal(read("fuseGood", { index: 2 }).value, false);
    });
});
