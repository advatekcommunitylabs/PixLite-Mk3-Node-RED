"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const helper = require("node-red-node-test-helper");
const pixlite = require(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { Health } = require(path.join(root, "lib/health"));
const { project, METRICS } = require(path.join(root, "lib/monitoring"));
const { fileMock } = require("./file-mock");
const { runtimePath, requireFromRuntime } = require("./node-red-runtime");
helper.init(runtimePath);

const { snapshot } = require("./monitoring-fixtures");
const fileNode = requireFromRuntime("@node-red/nodes/core/storage/10-file");
const injectNode = requireFromRuntime("@node-red/nodes/core/common/20-inject");
const commentNode = requireFromRuntime("@node-red/nodes/core/common/90-comment");

describe("Expanded monitoring projection", function() {
    for (const metric of Object.keys(METRICS)) it("projects documented reading " + metric, () => {
        const s = snapshot(), config = { metric, index: metric === "auxInFrmRate" || metric === "auxTimedOut" ? 2 : 1 };
        const result = project(config, s.statistic, s.capabilities, 10, s);
        assert.equal(result.quality, "reported", metric + ": " + result.reason);
        assert.notEqual(result.value, null);
    });
    it("selects universe identity across row reorder and refuses ambiguous identities", () => {
        const s = snapshot(), control = { metric: "universeSourceName", universe: 99 };
        const read = () => project(control, s.statistic, s.capabilities, 10, s);
        assert.equal(read().value, "Backup");
        for (const array of Object.values(s.statistic.ethProt.inUni.sACN)) array.reverse();
        assert.equal(read().value, "Backup");
        s.statistic.ethProt.inUni.sACN.uniNum[1] = 99;
        assert.equal(read().reason, "ambiguous_universe");
    });
    it("does not interpret inapplicable auxiliary modes or link duplex as faults", () => {
        const s = snapshot();
        assert.equal(project({ metric: "auxTimedOut", index: 1 }, s.statistic, s.capabilities, 10, s).quality, "unsupported");
        assert.equal(project({ metric: "auxTimedOut", index: 2 }, s.statistic, s.capabilities, 10, s).value, false);
        assert.equal(project({ metric: "ethernetLinkFullDup", index: 2 }, s.statistic, s.capabilities, 10, s).quality, "unsupported");
        assert.equal(project({ metric: "ethernetLink", index: 2 }, s.statistic, s.capabilities, 10, s).value, false);
        assert.equal(project({ metric: "auxInFrmRate", index: 1 }, s.statistic, s.capabilities, 10, s).value, 0);
        assert.equal(project({ metric: "auxRecFrmRate", index: 2 }, s.statistic, s.capabilities, 10, s).quality, "unsupported");
        s.config.pix.dataSrc = "Art-Net";
        for (const metric of ["pixelSyncAddr", "pixelForceSync", "auxSyncAddr", "auxForceSync"]) {
            assert.equal(project({ metric }, s.statistic, s.capabilities, 10, s).reason, "protocol_not_applicable");
        }
    });
    for (const count of [0, 1, 2, 3]) it("supports " + count + " configured trigger sources", () => {
        const s = snapshot(); s.config.trig.src = Array(count).fill("sACN"); s.statistic.trig.fr = Array(count).fill(0); s.statistic.trig.av = Array(count).fill(false);
        for (const metric of ["triggerFrameRate", "triggerAvailable"]) {
            const result = project({ metric }, s.statistic, s.capabilities, 10, s);
            assert.equal(result.quality, count === 0 ? "unsupported" : "reported");
        }
    });
    it("keeps missing storage, no error and mode context explicit", () => {
        const s = snapshot(); delete s.status.state.err;
        assert.equal(project({ metric: "modeErrored" }, s.statistic, s.capabilities, 10, s).value, false);
        s.status.mode = "live"; s.status.store = [];
        assert.equal(project({ metric: "paused" }, s.statistic, s.capabilities, 10, s).quality, "unsupported");
        assert.equal(project({ metric: "storageAvailable" }, s.statistic, s.capabilities, 10, s).reason, "no_storage");
    });
    it("exposes all selector metrics and four new node types in the actual editor", () => {
        const definitions = {}, html = fs.readFileSync(process.env.PIXLITE_TEST_EDITOR || path.join(root, "nodes/pixlite.html"), "utf8");
        for (const script of html.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) vm.runInNewContext(script[1], {
            RED: { nodes: { registerType: (name, def) => { definitions[name] = def; } }, editor: { getEditStack: () => [] } }, URL
        });
        for (const metric of Object.keys(METRICS)) assert(definitions["pixlite-value"].defaults.metric.validate(metric));
        for (const type of ["pixlite-value", "pixlite-statistics", "pixlite-health", "pixlite-transfer"]) assert(html.includes('data-help-name="' + type + '"'));
        for (const value of ["", null, true, 0, 999, 1000.5]) assert.equal(definitions["pixlite-statistics"].defaults.intervalMs.validate(value), false);
        const reading = definitions["pixlite-value"].defaults;
        assert.equal(reading.index.validate.call({ metric: "outputCurrent" }, 256), false);
        assert.equal(reading.index.validate.call({ metric: "triggerAvailable" }, 4), false);
        assert.equal(reading.universe.validate.call({ protocol: "artNet" }, 32769), false);
        const health = definitions["pixlite-health"].defaults;
        assert.equal(health.error.validate.call({ comparison: "above" }, "abc"), false);
        assert.equal(health.warning.validate.call({ comparison: "above", error: "50" }, "60"), false);
        assert.equal(health.error.validate.call({ comparison: "equals" }, "OvrCur"), true);
    });
});

describe("Health transitions and freshness", function() {
    const value = (v, at, quality = "reported") => ({ value: v, quality, observedAt: new Date(at).toISOString() });
    it("applies warning/error thresholds, hysteresis and explicit recovery", () => {
        const h = new Health({ warning: 60, error: 70, hysteresis: 2, staleMs: 1000 });
        assert.equal(h.update(value(50, 0), 0).health, "healthy");
        assert.equal(h.update(value(60, 10), 10).health, "warning");
        assert.equal(h.update(value(70, 20), 20).health, "error");
        assert.equal(h.update(value(69, 30), 30).health, "error");
        assert.equal(h.update(value(68, 40), 40).health, "warning");
        assert.equal(h.update(value(58, 50), 50).event, "recovered");
        assert(!h.update(value(50, 60), 60).event);
    });
    it("requires another valid observation to sustain a transition", () => {
        const h = new Health({ error: 70, sustainMs: 200, staleMs: 1000 });
        assert.equal(h.update(value(80, 0), 0).health, "unknown");
        assert.equal(h.update(value(80, 0), 250).health, "unknown");
        assert.equal(h.update(value(80, 251), 251).health, "error");
    });
    it("never clears a fault on stale/unavailable data or timer expiry", () => {
        const h = new Health({ error: 70, staleMs: 1000 }); h.update(value(80, 0), 0);
        const stale = h.stale(1001); assert.equal(stale.health, "error"); assert.equal(stale.effectiveHealth, "unknown");
        assert.equal(h.update(value(null, 1002, "unsupported"), 1002).health, "error");
        const fresh = h.update(value(50, 1003), 1003); assert.equal(fresh.event, "recovered");
    });
    it("handles lower limits and explicit Boolean/state equality", () => {
        const lower = new Health({ comparison: "below", warning: 20, error: 18 });
        assert.equal(lower.update(value(17, 0), 0).health, "error");
        const state = new Health({ comparison: "equals", error: "OvrCur" });
        assert.equal(state.update(value("OvrCur", 0), 0).health, "error");
        assert.equal(state.update(value("Good", 1), 1).event, "recovered");
        const bool = new Health({ comparison: "equals", error: "false" });
        assert.equal(bool.update(value(false, 0), 0).health, "error");
    });
    for (const comparison of ["above", "below"]) it("does not flap on repeated exact thresholds: " + comparison, () => {
        const h = new Health({ comparison, error: 70, hysteresis: 0 });
        assert.equal(h.update(value(70, 0), 0).health, "error");
        for (const now of [1, 2, 3]) { const next = h.update(value(70, now), now); assert.equal(next.health, "error"); assert(!next.event); }
    });
    it("cannot recover a newer fault using an older healthy observation", () => {
        const h = new Health({ error: 70, staleMs: 1000 }); h.update(value(80, 200), 200);
        const old = h.update(value(30, 150), 201); assert.equal(old.health, "error"); assert.equal(old.ignored, true);
        assert.equal(h.update(value(30, 202), 202).event, "recovered");
    });
    it("rejects malformed reports without changing any accepted health state", () => {
        const h = new Health({ error: 70, staleMs: 1000, sustainMs: 10 });
        h.update(value(80, 0), 0); h.update(value(80, 20), 20);
        h.update(value(30, 30), 30);
        const state = JSON.stringify(h);
        for (const malformed of [value(null, 40), value("invalid", 40), value(NaN, 40), { value: 30, quality: "reported", observedAt: "invalid" }]) {
            assert.throws(() => h.update(malformed, 40), { code: "invalid_input" });
            assert.equal(JSON.stringify(h), state);
        }
        const accessor = { ...value(30, 40) }; Object.defineProperty(accessor, "value", { get() { throw Error("must not execute"); } });
        assert.throws(() => h.update(accessor, 40), { code: "invalid_input" }); assert.equal(JSON.stringify(h), state);
        assert.equal(h.update(value(30, 41), 41).event, "recovered");
    });
});

describe("Shared collector and passive blocks in Node-RED", function() {
    let server;
    beforeEach(async () => { server = await fileMock(); const s = snapshot(); Object.assign(server, { statistic: s.statistic, constant: { dev: s.capabilities }, status: s.status, config: s.config }); await helper.startServer(); });
    afterEach(async () => { await helper.unload(); await helper.stopServer(); await server.close(); });
    async function load(extra = [], collector = {}) {
        const flow = [{ id: "tab", type: "tab" },
            { id: "controller", type: "pixlite-controller", host: "127.0.0.1", port: server.port, secure: true, ca: server.ca, allowUpload: true, timeoutMs: 500 },
            { id: "collector", type: "pixlite-statistics", controller: "controller", polling: "manual", ...collector, wires: [["temp", "voltage", "snap"], ["events"]] },
            { id: "temp", type: "pixlite-value", metric: "temperature", wires: [["out"]] },
            { id: "voltage", type: "pixlite-value", metric: "inputVoltage", units: "engineering", wires: [["volts"]] },
            ...["snap", "out", "volts", "events", "errors"].map(id => ({ id, type: "helper" })),
            { id: "catch", type: "catch", scope: ["collector", "second", "temp", "voltage", "health", "transfer"], wires: [["errors"]] }, ...extra];
        for (const n of flow) if (!["tab", "pixlite-controller"].includes(n.type)) Object.assign(n, { z: "tab", x: 200, y: 100 });
        await helper.load(pixlite, flow);
        return helper.getNode("collector");
    }
    const receive = id => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("No output from " + id)), 2000);
        helper.getNode(id).once("input", msg => { clearTimeout(timer); resolve(msg); });
    });
    it("has no default startup requests and fans one cycle to many passive readings", async () => {
        const collector = await load(); assert.equal(server.requests.length, 0);
        const temp = receive("out"), voltage = receive("volts"), snap = receive("snap");
        collector.receive({ topic: "site", correlation: 9 });
        const [t, v, s] = await Promise.all([temp, voltage, snap]);
        assert.equal(t.payload.value, 32); assert.equal(v.payload.value, 24); assert.equal(v.payload.unit, "V");
        assert.equal(t.payload.cycleId, v.payload.cycleId); assert.equal(t.correlation, 9); assert.equal(t.topic, "site");
        assert.equal(server.requests.filter(r => r.body?.req === "statisticRead").length, 1);
        assert(s.payload.observations.statusAt && s.payload.observations.statisticsAt);
        assert(server.requests.every(r => [undefined, "constantRead", "configRead", "statusRead", "statisticRead"].includes(r.body?.req)));
    });
    it("refuses duplicate collector ownership without a second poll", async () => {
        await load([{ id: "second", type: "pixlite-statistics", controller: "controller", polling: "manual" }]);
        const error = receive("errors"); helper.getNode("second").receive({});
        assert.equal((await error).pixlite.code, "duplicate_collector"); assert.equal(server.requests.length, 0);
    });
    it("fails a partial cycle without replacing it with cached data", async () => {
        const collector = await load(); const first = receive("snap"); collector.receive({}); await first;
        let snapshots = 0; helper.getNode("snap").on("input", () => snapshots++);
        server.hook = (entry, req, res, json) => { if (entry.body?.req !== "statusRead") return false; json({ resp: "statusRead", id: entry.body.id, result: {} }); return true; };
        const error = receive("errors"); collector.receive({});
        assert.equal((await error).pixlite.code, "protocol_error"); assert.equal(snapshots, 0);
        assert.equal(server.requests.filter(r => r.body?.req === "statisticRead").length, 1);
    });
    it("reports a busy controller as paused without traffic or a backlog", async () => {
        const collector = await load(); helper.getNode("controller").client.busy = true;
        const event = receive("events"), error = receive("errors"); collector.receive({});
        assert.equal((await event).payload.quality, "paused"); assert.equal((await error).pixlite.code, "busy");
        helper.getNode("controller").client.busy = false; assert.equal(server.requests.length, 0);
    });
    it("starts periodic reads only after the opted-in interval and stops them on redeploy", async () => {
        await load([], { polling: "interval", intervalMs: 1000 }); assert.equal(server.requests.length, 0);
        await receive("snap"); await helper.clearFlows();
        const count = server.requests.length; await new Promise(resolve => setTimeout(resolve, 1050)); assert.equal(server.requests.length, count);
    });
    it("emits stale health once and stops its timer on redeploy", async () => {
        await load([{ id: "health", type: "pixlite-health", error: 70, staleMs: 100, wires: [["healthOut"], ["changes"]] },
            { id: "healthOut", type: "helper" }, { id: "changes", type: "helper" }]);
        const first = receive("changes"); helper.getNode("health").receive({ payload: { metric: "temperature", value: 80, quality: "reported", observedAt: new Date().toISOString() } }); await first;
        const stale = await receive("changes"); assert.equal(stale.payload.quality, "stale"); assert.equal(stale.payload.health, "error");
        await helper.clearFlows();
    });
    it("preserves download bytes through the actual transfer node", async () => {
        const bytes = Buffer.from("node-red-byte-test\0\xff"); server.files.set("Bytes.scn", bytes);
        await load([{ id: "transfer", type: "pixlite-transfer", controller: "controller", action: "download", file: "Bytes.scn", wires: [["download"], ["progress"]] },
            { id: "download", type: "helper" }, { id: "progress", type: "helper" }]);
        const output = receive("download"); helper.getNode("transfer").receive({ correlation: 1 }); const msg = await output;
        assert(msg.payload.equals(bytes)); assert.equal(msg.correlation, 1);
    });
    it("does not corrupt counter baselines with old observations or another device", async () => {
        await load([{ id: "counter", type: "pixlite-value", metric: "diagnosticCount", calculation: "delta", wires: [["counterOut"]] }, { id: "counterOut", type: "helper" }]);
        const base = Date.now();
        async function reading(count, ms, device = "one") {
            const s = snapshot(); s.deviceId = device; s.observedAt = new Date(base + ms).toISOString(); s.statistic.diag.errCnt = count;
            const output = receive("counterOut"); helper.getNode("counter").receive({ payload: s }); return (await output).payload;
        }
        assert.equal((await reading(10, 0)).quality, "unavailable");
        assert.equal((await reading(20, 200)).value, 10);
        assert.equal((await reading(15, 150)).quality, "unavailable");
        assert.equal((await reading(25, 300)).value, 5);
        assert.equal((await reading(100, 400, "two")).quality, "unavailable");
        assert.equal((await reading(2, 500)).reason, "counter_reset_or_time_change");
        assert.equal((await reading(4, 600)).value, 2);
    });
    it("cancels an identified job through its actual node and reports partial uncertainty", async () => {
        await load([{ id: "transfer", type: "pixlite-transfer", controller: "controller", action: "upload", file: "Cancel.scn", wires: [["download"], ["progress"]] },
            { id: "download", type: "helper" }, { id: "progress", type: "helper" }]);
        let stalled; const block = new Promise(resolve => { stalled = resolve; });
        server.hook = entry => { if (entry.body?.req === "fileUpldBlock") { stalled(); return true; } return false; };
        const began = receive("progress"), error = receive("errors"); helper.getNode("transfer").receive({ payload: Buffer.alloc(32) });
        const jobId = (await began).payload.jobId; await block;
        helper.getNode("transfer").receive({ cancel: true, jobId });
        const failed = await error; assert.equal(failed.pixlite.partialPossible, true); assert.equal(failed.pixlite.outcome, "unknown");
    });
    it("runs the packaged file-transfer example through the real core File In node", async () => {
        const directory = fs.mkdtempSync(path.resolve(__dirname, "../.local/file-example-"));
        const source = path.join(directory, "source.scn"), bytes = Buffer.from("example transfer\0\xff"); fs.writeFileSync(source, bytes);
        try {
            const flows = JSON.parse(fs.readFileSync(path.join(process.env.PIXLITE_TEST_EXAMPLES || path.join(root, "examples"), "07 File transfer.json"), "utf8"));
            for (const n of flows) {
                if (n.type === "pixlite-controller") Object.assign(n, { host: "127.0.0.1", port: server.port, secure: true, tlsProfile: "standard", ca: server.ca, expectedMac: "", allowUpload: true, timeoutMs: 1000 });
                if (n.type === "debug") n.type = "helper";
                if (n.id === "transfer-source") n.filename = source;
            }
            await helper.load([pixlite, fileNode, injectNode, commentNode], flows); assert.equal(server.requests.length, 0);
            const ready = receive("transfer-result"); helper.getNode("transfer-upload-trigger").receive({});
            assert.equal((await ready).pixlite.outcome, "verified"); assert(server.files.get("Deployment.scn").equals(bytes));
            const downloaded = receive("transfer-download-result"); helper.getNode("transfer-download-trigger").receive({});
            assert((await downloaded).payload.equals(bytes));
        } finally { fs.unlinkSync(source); fs.rmdirSync(directory); }
    });
});
