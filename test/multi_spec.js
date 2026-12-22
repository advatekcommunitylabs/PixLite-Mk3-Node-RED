"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const helper = require("node-red-node-test-helper");
const pixlite = require(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const { mock } = require("./mock");
helper.init(process.env.PIXLITE_TEST_NODE_RED || require.resolve("node-red"));

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function message(id) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Expected multi-instance outcome did not arrive")), 2000);
        helper.getNode(id).once("input", msg => { clearTimeout(timer); resolve(msg); });
    });
}

describe("Two configurations in the actual Node-RED runtime", function() {
    let peers;
    beforeEach(async function() {
        peers = await Promise.all([mock(), mock()]);
        for (const [index, peer] of peers.entries()) {
            peer.password = `multi-fixture-password-${index}`;
            peer.auth = createHash("sha256").update(peer.password).digest("base64url");
            peer.mac = `AA:BB:CC:DD:EE:0${index + 1}`;
            peer.version.prodName = index === 0 ? "PixLite A4-S Mk3" : "PixLite E16-S Mk3";
            peer.status.params.file = `${index}.scn`;
            peer.accepted = deferred();
            peer.release = deferred();
            peer.handle = async (entry, request, response, json) => {
                const reply = (result, error) => json({ resp: entry.body.req, id: entry.body.id + (peer.wrongId && entry.body.req === "modePlayback" ? 1 : 0),
                    ...(error ? { err: { code: 4 } } : { result }) });
                if (new URL(entry.url, "http://127.0.0.1").searchParams.get("auth") !== peer.auth) return reply(null, true);
                if (entry.body.req === "constantRead") return reply({ constant: { dev: { macAddr: peer.mac } } });
                if (entry.body.req === "statusRead") return reply({ status: peer.status });
                if (entry.body.req === "modePlayback") {
                    peer.status = { mode: "playback", params: entry.body.params, state: { paus: false, timS: 0 } };
                    if (peer.hold) { peer.accepted.resolve(); await peer.release.promise; }
                    return reply({ status: peer.status });
                }
                throw new Error("Unexpected fixture operation");
            };
        }
        await helper.startServer();
    });
    afterEach(async function() {
        peers.forEach(peer => peer.release.resolve());
        await helper.unload(); await helper.stopServer();
        await Promise.all(peers.map(peer => peer.close()));
    });

    async function load(overrides = {}) {
        const flows = [{ id: "multi-tab", type: "tab", label: "Two isolated mock controllers" }];
        const credentials = {};
        for (const [index, peer] of peers.entries()) {
            const id = String(index);
            flows.push({ id: `config-${id}`, type: "pixlite-controller", host: "127.0.0.1", port: peer.port, secure: false,
                timeoutMs: 250, expectedMac: peer.mac, ...(overrides[id] || {}) },
            { id: `command-${id}`, type: "pixlite-command", z: "multi-tab", controller: `config-${id}`, action: "scene", file: `${id}.scn`, count: 0, fadeMs: 0, wires: [[`out-${id}`]], x: 200, y: 100 },
            { id: `read-${id}`, type: "pixlite-read", z: "multi-tab", controller: `config-${id}`, action: "status", wires: [[`out-${id}`]], x: 200, y: 150 },
            { id: `out-${id}`, type: "helper", z: "multi-tab", x: 500, y: 100 });
            credentials[`config-${id}`] = { password: peer.password };
        }
        // node-red-node-test-helper 0.3.6 registers a core type per instance; share one Catch node.
        flows.push({ id: "multi-catch", type: "catch", z: "multi-tab", scope: ["command-0", "read-0", "command-1", "read-1"], uncaught: false, wires: [["errors"]], x: 400, y: 200 },
            { id: "errors", type: "helper", z: "multi-tab", x: 600, y: 200 });
        await helper.load(pixlite, flows, credentials);
    }

    const writes = peer => peer.requests.filter(entry => entry.body?.req === "modePlayback");
    const trigger = (index, kind = "command") => helper.getNode(`${kind}-${index}`).receive({ topic: `device-${index}` });

    it("keeps concurrent commands, credentials, identities, IDs and readbacks on their respective peers", async function() {
        await load();
        const results = [message("out-0"), message("out-1")];
        trigger(0); trigger(1);
        const messages = await Promise.all(results);
        for (const [index, msg] of messages.entries()) {
            assert.equal(msg.topic, `device-${index}`); assert.equal(msg.pixlite.model, peers[index].version.prodName);
            assert.equal(msg.pixlite.requestId, 2); assert.equal(msg.payload.status.params.file, `${index}.scn`);
            assert.equal(writes(peers[index]).length, 1);
            assert(peers[index].requests.filter(entry => entry.body).every(entry => new URL(entry.url, "http://127.0.0.1").searchParams.get("auth") === peers[index].auth));
        }
        const observed = [message("out-0"), message("out-1")]; trigger(0, "read"); trigger(1, "read");
        for (const [index, msg] of (await Promise.all(observed)).entries()) assert.equal(msg.payload.params.file, `${index}.scn`);
    });

    it("rejects a busy input on one configuration while the other completes before it is released", async function() {
        await load(); peers[0].hold = true;
        const held = message("out-0"); trigger(0); await peers[0].accepted.promise;
        const busy = message("errors"), independent = message("out-1"); trigger(0); trigger(1);
        const [error, other] = await Promise.all([busy, independent]);
        assert.equal(error.pixlite.code, "busy"); assert.equal(other.pixlite.outcome, "acknowledged");
        assert.equal(helper.getNode("config-0").client.busy, true); assert.equal(helper.getNode("config-1").client.busy, false);
        assert.equal(writes(peers[0]).length, 1); peers[0].release.resolve(); await held;
    });

    it("does not let a MAC mismatch on one configuration prevent its peer's command", async function() {
        await load({ "0": { expectedMac: peers[1].mac } });
        const rejected = message("errors"), accepted = message("out-1"); trigger(0); trigger(1);
        assert.equal((await rejected).pixlite.code, "identity_mismatch"); assert.equal((await accepted).pixlite.outcome, "acknowledged");
        assert.equal(writes(peers[0]).length, 0); assert.equal(writes(peers[1]).length, 1);
    });

    it("keeps a miscorrelated applied write unknown without a retry or a success on the wrong instance", async function() {
        await load(); peers[0].wrongId = true;
        const failed = message("errors"), accepted = message("out-1"); trigger(0); trigger(1);
        assert.equal((await failed).pixlite.outcome, "unknown"); assert.equal((await accepted).pixlite.outcome, "acknowledged");
        assert.equal(writes(peers[0]).length, 1); assert.equal(writes(peers[1]).length, 1);
        const read = message("out-0"); trigger(0, "read"); assert.equal((await read).payload.params.file, "0.scn");
        assert.equal(writes(peers[0]).length, 1); assert.equal(peers[1].status.params.file, "1.scn");
    });

    it("times out one dispatched write without blocking its peer or leaking either credential", async function() {
        await load({ "0": { timeoutMs: 100 } }); peers[0].hold = true;
        const failed = message("errors"); trigger(0); await peers[0].accepted.promise;
        const accepted = message("out-1"); trigger(1); assert.equal((await accepted).pixlite.outcome, "acknowledged");
        const error = await failed; assert.equal(error.pixlite.code, "timeout"); assert.equal(error.pixlite.outcome, "unknown");
        assert(peers.every(peer => !JSON.stringify(error).includes(peer.password) && !JSON.stringify(error).includes(peer.auth)));
        assert.equal(writes(peers[0]).length, 1); assert.equal(writes(peers[1]).length, 1);
    });

    it("closing one controller client does not close or send work through its peer", async function() {
        await load(); helper.getNode("config-0").client.close();
        const failed = message("errors"), accepted = message("out-1"); trigger(0); trigger(1);
        assert.equal((await failed).pixlite.code, "closed"); assert.equal((await accepted).pixlite.outcome, "acknowledged");
        assert.equal(peers[0].requests.length, 0); assert.equal(helper.getNode("config-1").client.closed, false);
    });
});
