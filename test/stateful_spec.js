"use strict";

const assert = require("node:assert/strict");
const root = require("node:path").resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { PixLiteClient } = require(root + "/lib/client");
const { command, read } = require(root + "/lib/controls");
const { startMock, PASSWORD, MAC } = require("../scripts/mock-controller");

describe("Stateful loopback controller", function() {
    let peer, client;
    beforeEach(async function() {
        peer = await startMock();
        client = new PixLiteClient({ host: "127.0.0.1", port: peer.port, secure: false, password: PASSWORD,
            expectedMac: MAC, timeoutMs: 500 });
    });
    afterEach(async function() { client.close(); await peer.close(); });
    const status = async () => (await client.run(read("status"))).payload;
    const fault = mode => fetch(`http://127.0.0.1:${peer.port}/review/fault`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode })
    }).then(response => { assert.equal(response.status, 200); return response.json(); });

    it("reads back all ten controls with the observed params/state schema and leaves media intact", async function() {
        const before = (await client.run(read("media"))).payload;
        await client.run(command("scene", { file: "Welcome.scn", count: 2, fadeMs: 500 }));
        let observed = await status();
        assert.deepEqual(observed.params, { op: "File", file: "Welcome.scn", cnt: 2, fadeMs: 500 });
        assert.equal(observed.state.paus, false);
        await client.run(command("pause", {}));
        assert.equal((await status()).state.paus, true);
        await client.run(command("resume", {}));
        assert.equal((await status()).state.paus, false);
        await client.run(command("restart", {}));
        assert.equal((await status()).state.timS, 0);
        await client.run(command("playlist", { file: "Evening.pl" }));
        assert.equal((await status()).state.item, 1);
        await client.run(command("next", {}));
        assert.equal((await status()).state.item, 2);
        await client.run(command("previous", {}));
        assert.equal((await status()).state.item, 1);
        await client.run(command("live", {}));
        assert.equal((await status()).mode, "live");
        for (const [action, op] of [["blank", "Blank"], ["freeze", "Freeze"]]) {
            await client.run(command(action, {}));
            observed = await status();
            assert.equal(observed.mode, "playback");
            assert.equal(observed.params.op, op);
        }
        assert.deepEqual((await client.run(read("media"))).payload, before);
        assert.equal(peer.requests.filter(entry => ["modePlayback", "modeLive", "playbackCtrl"].includes(entry.req)).length, 10);
    });
    for (const [mode, code] of [["disconnect-after-write", "transport_error"], ["wrong-id-after-write", "protocol_error"], ["interrupt-after-write", "api_interrupted"]]) {
        it(`keeps ${mode} unknown, with one applied write and explicit read recovery`, async function() {
            await fault(mode);
            await assert.rejects(client.run(command("freeze", {})), { code, outcome: "unknown" });
            assert.equal(peer.requests.filter(entry => entry.req === "modePlayback").length, 1);
            assert.equal((await status()).params.op, "Freeze");
            assert.equal(peer.requests.filter(entry => entry.req === "modePlayback").length, 1);
            assert.equal(client.busy, false);
            assert.equal(client.active.size, 0);
        });
    }
    it("rejects missing media and injected API errors without changing state", async function() {
        const before = await status();
        await assert.rejects(client.run(command("scene", { file: "Missing.scn" })), { code: "api_rejected", outcome: "rejected" });
        assert.deepEqual(await status(), before);
        await fault("reject-once");
        await assert.rejects(client.run(command("blank", {})), { code: "api_rejected", outcome: "rejected" });
        assert.deepEqual(await status(), before);
    });
    it("enforces dummy authentication and excludes credentials from the review endpoint", async function() {
        const wrong = new PixLiteClient({ host: "127.0.0.1", port: peer.port, secure: false, password: "wrong", timeoutMs: 500 });
        try { await assert.rejects(wrong.run(read("status")), { code: "http_error", outcome: "failed" }); }
        finally { wrong.close(); }
        await client.run(command("blank", {}));
        const review = await fetch(`http://127.0.0.1:${peer.port}/review/state`).then(response => response.json());
        assert.equal(review.simulation, true);
        assert.equal(review.state.params.op, "Blank");
        assert.ok(!JSON.stringify(review).includes(PASSWORD));
        assert.ok(!JSON.stringify(review).includes(client.auth));
    });
    it("wraps an infinite playlist forwards and stops Previous at its first item", async function() {
        await client.run(command("playlist", { file: "Evening.pl" }));
        await client.run(command("previous", {}));
        assert.equal((await status()).state.item, 1);
        await client.run(command("next", {}));
        assert.equal((await status()).state.item, 2);
        await client.run(command("pause", {}));
        await client.run(command("next", {}));
        const result = await status();
        assert.equal(result.state.item, 1);
        assert.equal(result.state.file, "Welcome.scn");
        assert.equal(result.state.paus, false);
    });
    it("rejects playlist navigation during scene playback without changing a pause", async function() {
        await client.run(command("scene", { file: "Welcome.scn" }));
        await client.run(command("pause", {}));
        const before = await status();
        for (const action of ["next", "previous"]) {
            await assert.rejects(client.run(command(action, {})), { code: "api_rejected", outcome: "rejected" });
            assert.deepEqual(await status(), before);
        }
    });
    it("accepts general playback controls during Blank and Freeze without inventing file-only pause feedback", async function() {
        for (const action of ["blank", "freeze"]) {
            await client.run(command(action, {}));
            for (const control of ["pause", "resume", "restart"]) {
                assert.equal((await client.run(command(control, {}))).pixlite.outcome, "acknowledged");
                assert.equal(Object.hasOwn((await status()).state, "paus"), false);
            }
        }
    });
    for (const count of [1, 2]) {
        it(`completes a synthetic playlist after ${count} finite count(s) and resumes the continuous mode`, async function() {
            await client.run(command("blank", {}));
            const ack = await client.run(command("playlist", { file: "Evening.pl", count }));
            assert.equal(Object.hasOwn(ack.payload.status.state, "item"), false);
            assert.equal((await status()).state.cont, false);
            for (let i = 0; i < count * 2; i++) await client.run(command("next", {}));
            const final = await status();
            assert.equal(final.params.op, "Blank");
            assert.equal(final.state.cont, true);
        });
    }
});
