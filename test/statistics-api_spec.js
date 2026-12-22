"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { PixLiteClient } = require(root + "/lib/client");
const { read, command } = require(root + "/lib/controls");
const { mock } = require("./mock");

describe("Monitoring API negotiation", function() {
    let server, client;
    beforeEach(async function() {
        server = await mock();
        client = new PixLiteClient({ host: "127.0.0.1", port: server.port, secure: false, timeoutMs: 500, password: "" });
        server.version.operUser.authReqd = false;
    });
    afterEach(async function() { client.close(); await server.close(); });

    for (const [range, minor] of [[[0, 9], 9], [[9, 10], 10], [[10, 10], 10], [[0, 11], 10]]) {
        for (const action of ["statistics", "capabilities"]) {
            it(`uses advertised v1.${minor} for ${action} on range ${range}`, async function() {
                server.version.apiVer[0].min = range;
                assert.equal(server.requests.length, 0);
                const result = await client.run(read(action));
                assert.equal(result.pixlite.api, `v1.${minor}`);
                assert.equal(result.pixlite.outcome, "observed");
                assert.match(server.requests[1].url, new RegExp(`^/v1\\.${minor}/`));
                assert.equal(Object.hasOwn(result.pixlite, "sampleTime"), false);
            });
        }
    }
    for (const range of [[0, 8], [11, 12], [10, 9], [-1, 10], [0, 10.5], ["0", 10], [0], null]) {
        it(`rejects unsupported or malformed monitoring range ${JSON.stringify(range)} before API traffic`, async function() {
            server.version.apiVer[0].min = range;
            await assert.rejects(client.run(read("statistics")), { code: "unsupported_api", outcome: "rejected" });
            assert.equal(server.requests.length, 1);
        });
    }
    for (const control of [command("freeze", {}), read("status"), read("media")]) {
        it(`preserves API v1.9 for ${control.action} when v1.10 is available`, async function() {
            server.version.apiVer[0].min = [0, 10];
            const result = await client.run(control);
            assert.equal(result.pixlite.api, "v1.9");
            assert.match(server.requests[1].url, /^\/v1\.9\//);
            server.version.apiVer[0].min = [10, 10];
            const before = server.requests.length;
            await assert.rejects(client.run(control), { code: "unsupported_api" });
            assert.equal(server.requests.length, before + 1);
        });
    }
    it("verifies the MAC through the same negotiated monitoring API before statistics", async function() {
        server.version.apiVer[0].min = [10, 10];
        client.options.expectedMac = "AA:BB:CC:DD:EE:FF";
        await client.run(read("statistics"));
        const requests = server.requests.filter(entry => entry.body);
        assert.deepEqual(requests.map(entry => entry.body.req), ["constantRead", "statisticRead"]);
        assert.deepEqual(requests[0].body.params, { path: ["dev.macAddr"] });
        assert(requests.every(entry => entry.url.startsWith("/v1.10/")));
        server.constant.dev.macAddr = "11:22:33:44:55:66";
        const before = server.requests.length;
        await assert.rejects(client.run(read("statistics")), { code: "identity_mismatch" });
        assert.equal(server.requests.length, before + 2);
    });
    it("rejects an unknown explicit API minor without network traffic", async function() {
        await assert.rejects(client.api("statisticRead", { path: [""] }, false, undefined, 11), { code: "unsupported_api" });
        assert.equal(server.requests.length, 0);
    });
});

describe("One-shot monitoring transport", function() {
    let server, client;
    let monitorRequest;
    before(function() { ({ monitorRequest } = require(root + "/lib/monitoring")); });
    beforeEach(async function() {
        server = await mock();
        server.version.apiVer[0].min = [0, 10];
        server.version.operUser.authReqd = false;
        server.constant.dev = { macAddr: "AA:BB:CC:DD:EE:FF", pwrBanksIn: 1, pixPorts: 4, pwrOut: true, pwrPixVolts: true };
        server.statistic = { dev: { temp: { current: 32.5 }, bankVolt: [24000] }, pixPwrOuts: { current: [1250] } };
        client = new PixLiteClient({ host: "127.0.0.1", port: server.port, secure: false, timeoutMs: 500, password: "" });
    });
    afterEach(async function() { client.close(); await server.close(); });

    it("reads capabilities and selected statistics in one locked operation with observation-only timestamps", async function() {
        const control = monitorRequest({ metric: "temperature" });
        const pending = client.run(control);
        await assert.rejects(client.run(read("status")), { code: "busy" });
        const result = await pending;
        assert.equal(result.payload.metric, "temperature");
        assert.equal(result.payload.value, 32.5);
        assert.equal(result.payload.quality, "reported");
        assert.equal(result.payload.sampleTime, null);
        assert.equal(result.payload.observedAt, result.pixlite.observedAt);
        assert.equal(result.pixlite.api, "v1.10");
        const requests = server.requests.filter(entry => entry.body);
        assert.deepEqual(requests.map(entry => entry.body.req), ["constantRead", "statisticRead"]);
        assert.deepEqual(requests[0].body.params, { path: ["dev"] });
        assert.deepEqual(requests[1].body.params, control.params);
        assert(requests.every(entry => entry.url.startsWith("/v1.10/")));
        assert.equal(client.busy, false);
    });
    it("reports unsupported E-series power sensing without inventing a zero current", async function() {
        server.constant.dev.pwrOut = false;
        server.statistic.pixPwrOuts = null;
        const result = await client.run(monitorRequest({ metric: "outputCurrent", index: 1 }));
        assert.equal(result.payload.quality, "unsupported");
        assert.equal(result.payload.value, null);
        assert.equal(result.payload.sampleTime, null);
    });
    for (const [range, api] of [[[0, 9], "v1.9"], [[10, 10], "v1.10"]]) {
        it(`supports a retained monitor reading over ${api} without claiming a new sample`, async function() {
            server.version.apiVer[0].min = range;
            const control = monitorRequest({ metric: "temperature" });
            const first = await client.run(control);
            const retained = await client.run(control);
            assert.equal(retained.pixlite.api, api);
            assert.equal(retained.payload.value, first.payload.value);
            assert.equal(retained.payload.sampleTime, null);
            assert.equal(Object.hasOwn(retained.payload, "sampledAt"), false);
            assert.equal(server.requests.filter(entry => entry.body).length, 4);
        });
    }
    it("rejects malformed capabilities before requesting statistics", async function() {
        server.constant.dev = null;
        await assert.rejects(client.run(monitorRequest({ metric: "temperature" })), { code: "protocol_error", outcome: "failed" });
        assert.deepEqual(server.requests.filter(entry => entry.body).map(entry => entry.body.req), ["constantRead"]);
    });
    it("rejects malformed statistics and releases the lock without retry", async function() {
        server.statistic = null;
        await assert.rejects(client.run(monitorRequest({ metric: "temperature" })), { code: "protocol_error", outcome: "failed" });
        assert.equal(server.requests.filter(entry => entry.body).length, 2);
        assert.equal(client.busy, false);
    });
});
