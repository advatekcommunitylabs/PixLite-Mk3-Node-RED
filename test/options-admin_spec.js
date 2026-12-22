"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const helper = require("node-red-node-test-helper");
const { fileMock } = require("./file-mock");
const { snapshot } = require("./monitoring-fixtures");
const pixlite = require(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const register = require(path.join(root, "lib/options-admin"));
helper.init(process.env.PIXLITE_TEST_NODE_RED || require.resolve("node-red"));

describe("Editor device options through the Node-RED admin API", function() {
    let peer;
    beforeEach(async () => {
        peer = await fileMock();
        const context = snapshot();
        Object.assign(peer, { statistic: context.statistic, config: context.config, status: context.status });
        Object.assign(peer.constant.dev, context.capabilities);
        await helper.startServer();
        await helper.load(pixlite, [
            { id: "tab", type: "tab" },
            { id: "controller", type: "pixlite-controller", name: "A4", host: "127.0.0.1", secure: true, ca: peer.ca,
                port: peer.port, expectedMac: "AA:BB:CC:DD:EE:FF", timeoutMs: 1000 },
            { id: "http-only", type: "pixlite-controller", host: "127.0.0.1", secure: false, port: peer.port, timeoutMs: 1000 },
            { id: "collector", type: "pixlite-statistics", z: "tab", controller: "controller", polling: "manual", wires: [[], []] },
            { id: "legacy", type: "pixlite-read", z: "tab", controller: "http-only", action: "media", wires: [[]] }
        ]);
    });
    afterEach(async () => { await helper.unload(); await helper.stopServer(); await peer.close(); });
    const refresh = (kind, controllerId = "controller") => helper.request().post("/pixlite-mk3/options").send({ controllerId, kind });

    it("registers behind Node-RED's flow-write permission", () => {
        const permissions = [];
        register({ auth: { needsPermission: value => { permissions.push(value); return value; } },
            httpAdmin: { post: (route, permission) => { assert.equal(route, "/pixlite-mk3/options"); assert.equal(permission, "flows.write"); } } });
        assert.deepEqual(permissions, ["flows.write"]);
    });
    it("makes no startup requests and reads only the selected settings over HTTPS", async () => {
        assert.equal(peer.requests.length, 0);
        const result = await refresh("readings").expect(200).expect("Cache-Control", "no-store");
        assert.deepEqual(result.body.readings.outputCurrent.indices, [1, 2]);
        assert.deepEqual(result.body.readings.auxTimedOut.indices, [2]);
        assert.deepEqual(result.body.readings.auxInFrmRate.indices, [1, 2]);
        assert.deepEqual(result.body.readings.triggerAvailable.indices, [1, 2]);
        assert.deepEqual(result.body.readings.universeSourceName.protocols, ["sACN"]);
        assert.deepEqual(result.body.universes.sACN, [42, 99]);
        assert.deepEqual(result.body.universes.artNet, [1]);
        assert.deepEqual(peer.requests.map(r => r.body?.req), [undefined, "constantRead", "statusRead", "constantRead", "configRead", "statisticRead"]);
        assert.deepEqual(peer.requests.at(-1).body.params.path, ["ethProt.inUni"]);
        assert(!result.text.includes("AA:BB:CC:DD:EE:FF"));
    });
    it("excludes unsupported sensors and ambiguous universes while preserving the live config", async () => {
        peer.constant.dev.pwrOut = false;
        peer.statistic.ethProt.inUni.sACN.uniNum = [0, 99, 99, 42];
        const result = await refresh("readings").expect(200);
        assert(!Object.hasOwn(result.body.readings, "outputVoltage"));
        assert(!Object.hasOwn(result.body.readings, "powerState"));
        assert.deepEqual(result.body.universes.sACN, [42]);
        assert.deepEqual(peer.config.auxPort.mode, ["DMX512Out", "DMX512In"]);
    });
    it("returns exact catalogue names and storage state, without any write", async () => {
        peer.files.set("Show.pl", Buffer.from("playlist"));
        peer.files.set("Duplicate.scn", Buffer.from("one"));
        peer.files.set("duplicate.scn", Buffer.from("two"));
        peer.files.set("a/unsafe.scn", Buffer.from("unsafe"));
        const playback = await refresh("playback").expect(200);
        assert.deepEqual(playback.body.files, ["Existing.scn", "Show.pl"]);
        assert(peer.requests.filter(r => r.body).every(r => r.url === "/v1.9/"));
        peer.requests.length = 0;
        const transfer = await refresh("transfer").expect(200);
        assert.deepEqual(transfer.body.storage, { state: "ready", freeBytes: 200 });
        assert.deepEqual(transfer.body.files, playback.body.files);
        assert.deepEqual(peer.requests.map(r => r.body?.req), [undefined, "constantRead", "statusRead", "fileList"]);
        assert(peer.requests.filter(r => r.body).every(r => r.url === "/v1.10/"));
    });
    it("rejects raw targets, unknown nodes, and plaintext before traffic", async () => {
        await helper.request().post("/pixlite-mk3/options").send({ controllerId: "controller", kind: "readings", host: "127.0.0.1" }).expect(400);
        await refresh("invoke", "controller").expect(400);
        await refresh("readings", "collector").expect(404);
        await refresh("readings", "http-only").expect(422);
        assert.equal(peer.requests.length, 0);
    });
    it("shares the operation lock and rejects mismatched device identity before collecting options", async () => {
        const { client } = helper.getNode("controller");
        client.busy = true;
        await refresh("readings").expect(409);
        assert.equal(peer.requests.length, 0);
        client.busy = false;
        peer.constant.dev.macAddr = "AA:BB:CC:DD:EE:00";
        await refresh("transfer").expect(409);
        assert.deepEqual(peer.requests.map(r => r.body?.req), [undefined, "constantRead"]);
    });
});
