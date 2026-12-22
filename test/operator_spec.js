"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const tls = require("node:tls");
const { performance } = require("node:perf_hooks");
const { command, read } = require("../lib/controls");
const { controller, clientModule, waitFor } = require("./operator-fixture");

describe("Persistent Operator connection", function() {
    this.timeout(9000);
    let bench, client, operator, verified, Client, certificates;

    beforeEach(async function() {
        certificates = { key: fs.readFileSync(".local/tls/key.pem"), cert: fs.readFileSync(".local/tls/cert.pem") };
        bench = await controller(certificates);
        verified = 0;
        // Use a local CA and real TLS sockets for transport faults. The certificate
        // profile suite separately exercises the same upgrade with the Mk3 verifier.
        Client = clientModule({
            createAdvatekProfile: () => ({}),
            connectVerifiedTLS: ({ host, port, signal }) => new Promise((resolve, reject) => {
                const socket = tls.connect({ host, port, signal, ca: certificates.cert }, () => {
                    verified++;
                    resolve(socket);
                });
                socket.once("error", reject);
            })
        }).PixLiteClient;
        client = new Client(bench.options);
        operator = client.operator;
    });
    afterEach(async function() {
        await client.close();
        await bench.close();
        assert.equal(client.transports.size, 0);
        assert.equal(client.active.size, 0);
        assert.equal(operator.task, undefined);
    });
    async function start() {
        operator.start();
        await waitFor(() => operator.state === "ready");
    }
    const pause = () => command("pause", {});
    const actions = () => bench.requests.map(r => r.req);

    it("reports unresolved verifier cleanup during shutdown and prevents reopening", async function() {
        let fail;
        const Broken = clientModule({
            createAdvatekProfile: () => ({}),
            connectVerifiedTLS: () => new Promise((resolve, reject) => { fail = reject; })
        }).PixLiteClient;
        const broken = new Broken(bench.options);
        broken.operator.start();
        await waitFor(() => fail);
        const closing = broken.close();
        fail(Object.assign(new Error("private verifier details"), { cleanupIncomplete: true }));
        await assert.rejects(closing, { code: "cleanup_incomplete", message: "WebSocket cleanup did not complete" });
        assert(broken.cleanupIncomplete);
        assert.equal(broken.operator.task, undefined);
        assert.equal(broken.operator.timer, undefined);
        assert.equal(bench.paths.length, 0);
    });

    it("requires an explicit secure device profile", function() {
        for (const override of [{ secure: false }, { tlsProfile: "standard" }, { persistentWss: "true" }, { host: "invalid.test" }]) {
            assert.throws(() => new Client({ ...bench.options, ...override }), { code: "invalid_config" });
        }
        assert.equal(new Client({ ...bench.options, persistentWss: false }).operator, undefined);
    });

    it("rejects cold cues, then uses a single authenticated socket for cues and monitoring", async function() {
        operator.start();
        await assert.rejects(client.run(pause()), { code: "not_ready", outcome: "rejected" });
        await start();
        assert.deepEqual(actions(), ["constantRead"]);
        assert.deepEqual(bench.upgrades, [{ path: "/v1.10?user=oper&auth=" + client.auth, extensions: undefined, protocol: undefined }]);
        const initial = verified;
        const result = await client.run(pause());
        assert.equal(result.pixlite.outcome, "acknowledged");
        assert.equal(result.pixlite.api, "v1.10");
        const cycle = await client.run({ action: "snapshot", req: "statisticRead", params: { path: [""] }, write: false });
        assert.equal(cycle.payload.kind, "pixlite-snapshot");
        assert.deepEqual(actions(), ["constantRead", "playbackCtrl", "constantRead", "configRead", "statusRead", "statisticRead"]);
        assert.equal(verified, initial);
        assert.deepEqual(bench.paths, ["/ver"]);
        assert.equal(new Set(bench.requests.map(r => r.id)).size, 6);
    });

    it("allows independent devices and keeps a busy cue out of a pending poll", async function() {
        const second = await controller(certificates);
        second.mac = "00:11:22:AA:BB:CC";
        const other = new Client({ ...second.options, expectedMac: second.mac });
        try {
            other.operator.start();
            await start();
            await waitFor(() => other.operator.state === "ready");
            let release;
            bench.handle = (body, socket, reply) => {
                release = () => reply({ result: { status: { mode: "live" } } });
                return true;
            };
            const poll = client.run(read("status"));
            await waitFor(() => release);
            await assert.rejects(client.run(pause()), { code: "busy", outcome: "rejected" });
            assert.equal((await other.run(pause())).pixlite.outcome, "acknowledged");
            release();
            await poll;
            assert.deepEqual(actions(), ["constantRead", "statusRead"]);
        } finally { await other.close(); await second.close(); }
    });

    const snapshot = () => ({ action: "snapshot", req: "statisticRead", params: { path: [""] }, write: false });

    async function holdRead(req = "constantRead", run = () => client.run(snapshot())) {
        await start();
        let reply;
        bench.handle = (body, socket, respond) => {
            if (body.req !== req) return;
            reply = respond;
            return true;
        };
        const result = run();
        await waitFor(() => reply);
        return { result, release: (extra = { result: { constant: { dev: {} } } }) => reply(extra) };
    }

    it("finishes the shared poll before one scene cue and rejects competing inputs", async function() {
        const poll = await holdRead();
        const cue = client.run(command("scene", { file: "Evening.scn" }));
        await assert.rejects(client.run(pause()), { code: "busy", outcome: "rejected" });
        await assert.rejects(client.run(snapshot()), { code: "busy" });
        assert.deepEqual(actions(), ["constantRead", "constantRead"]);
        poll.release();
        const [sample, output] = await Promise.all([poll.result, cue]);
        assert.equal(sample.payload.kind, "pixlite-snapshot");
        assert.equal(sample.pixlite.requestId, sample.payload.cycleId);
        assert.equal(output.pixlite.outcome, "acknowledged");
        assert.deepEqual(actions(), ["constantRead", "constantRead", "configRead", "statusRead", "statisticRead", "modePlayback"]);
        assert.equal(bench.upgrades.length, 1);
        assert.equal(client.busy, false);
    });

    it("holds the write lock until the cue is acknowledged after the final monitoring read", async function() {
        const poll = await holdRead("statisticRead");
        let acknowledge;
        bench.handle = (body, socket, reply) => {
            acknowledge = () => reply({});
            return true;
        };
        const cue = client.run(pause());
        poll.release({ result: { statistic: { dev: {} } } });
        await poll.result;
        await waitFor(() => acknowledge);
        await assert.rejects(client.run(pause()), { code: "busy", outcome: "rejected" });
        await assert.rejects(client.run(snapshot()), { code: "busy" });
        acknowledge();
        assert.equal((await cue).pixlite.outcome, "acknowledged");
        assert.equal(actions().filter(req => req === "playbackCtrl").length, 1);
    });

    it("handles one fresh cue during an idle status check", async function() {
        const idle = await holdRead("statusRead", () => {
            operator.connection.lastReply -= 20000;
            return operator.connection.checkIdle();
        });
        const cue = client.run(pause());
        idle.release({ result: { status: { mode: "live" } } });
        await idle.result;
        assert.equal((await cue).pixlite.outcome, "acknowledged");
        assert.deepEqual(actions(), ["constantRead", "statusRead", "playbackCtrl"]);
    });

    for (const reason of ["busy", "stale_command", "cancelled"]) {
        it("does not dispatch after " + reason + " while monitoring finishes", async function() {
            const poll = await holdRead();
            const controller = new AbortController();
            const input = pause();
            if (reason === "stale_command") input.expiresAt = Date.now() + 25;
            const rejected = assert.rejects(client.run(input, controller.signal), { code: reason, outcome: "rejected" });
            if (reason === "cancelled") controller.abort();
            await rejected;
            assert.equal(client.acquiringCue, false);
            poll.release();
            await poll.result;
            await client.run(read("status"));
            assert(!actions().includes("playbackCtrl"));
        });
    }

    it("checks the monotonic handoff deadline again immediately before sending", async function() {
        const poll = await holdRead();
        const input = pause();
        input.params.toJSON = () => {
            const end = performance.now() + 110;
            while (performance.now() < end) { /* Simulate a blocked event loop. */ }
            return {};
        };
        const rejected = assert.rejects(client.run(input), { code: "busy", outcome: "rejected" });
        poll.release();
        await Promise.all([poll.result, rejected]);
        assert.equal(operator.connection.pending, undefined);
        assert(!actions().includes("playbackCtrl"));
    });

    for (const reason of ["malformed", "disconnect", "shutdown"]) {
        it("cancels cue admission on poll " + reason + " without any write", async function() {
            const poll = await holdRead();
            const readFailed = assert.rejects(poll.result);
            const cueFailed = assert.rejects(client.run(pause()), { code: "cancelled", outcome: "rejected" });
            if (reason === "shutdown") await client.close();
            else if (reason === "disconnect") bench.socket.terminate();
            else poll.release({ result: {} });
            await Promise.all([readFailed, cueFailed]);
            assert.deepEqual(actions(), ["constantRead", "constantRead"]);
            assert.equal(client.acquiringCue, false);
        });
    }

    it("keeps a lost write acknowledgement unknown after a poll and never replays it", async function() {
        const poll = await holdRead();
        bench.handle = (body, socket) => {
            if (body.req === "playbackCtrl") { socket.terminate(); return true; }
        };
        const unknown = assert.rejects(client.run(pause()), { outcome: "unknown" });
        poll.release();
        await Promise.all([poll.result, unknown]);
        await waitFor(() => bench.upgrades.length === 2 && operator.connection?.ready);
        assert.equal(actions().filter(req => req === "playbackCtrl").length, 1);
    });

    // Hold the local write callback while the loopback server replies normally.
    function holdSend(req) {
        const socket = operator.connection.socket;
        const send = socket.send;
        let callback;
        const response = new Promise(resolve => {
            socket.send = function(data, options, done) {
                if (JSON.parse(data).req !== req) return send.call(this, data, options, done);
                socket.send = send;
                Object.defineProperty(socket, "bufferedAmount", { configurable: true, value: 1 });
                socket.once("message", resolve);
                return send.call(this, data, options, error => {
                    callback = failure => {
                        delete socket.bufferedAmount;
                        done(failure || error);
                    };
                });
            };
        });
        return {
            async received() { await response; await waitFor(() => callback); await new Promise(resolve => setImmediate(resolve)); },
            release(error) { callback(error); }
        };
    }

    for (const req of ["constantRead", "configRead", "statusRead", "statisticRead"]) {
        it("waits for local send completion when the reply arrives first on " + req, async function() {
            await start();
            const held = holdSend(req);
            const poll = client.run(snapshot());
            const cue = client.run(pause());
            const result = Promise.allSettled([poll, cue]);
            await held.received();
            held.release();
            const [sample, output] = await result;
            assert.equal(sample.reason, undefined);
            assert.equal(sample.value.payload.kind, "pixlite-snapshot");
            assert.equal(output.reason, undefined);
            assert.equal(output.value.pixlite.outcome, "acknowledged");
            assert.deepEqual(actions(), ["constantRead", "constantRead", "configRead", "statusRead", "statisticRead", "playbackCtrl"]);
        });
    }

    for (const cause of ["error", "timeout", "cancelled", "duplicate"]) {
        it("blocks cue dispatch on " + cause + " after an early read reply", async function() {
            await start();
            const held = holdSend("constantRead");
            const abort = new AbortController();
            if (cause === "timeout") client.options.timeoutMs = 120;
            const poll = client.run(snapshot(), abort.signal);
            const cue = client.run(pause());
            const result = Promise.allSettled([poll, cue]);
            await held.received();
            if (cause === "error") held.release(new Error("local send failure"));
            if (cause === "cancelled") abort.abort();
            if (cause === "duplicate") bench.socket.send(JSON.stringify({
                resp: "constantRead", id: bench.requests.at(-1).id, result: { constant: { dev: {} } }
            }));
            const [sample, output] = await result;
            if (cause !== "error") held.release();
            assert.equal(sample.reason.code, { error: "transport_error", timeout: "timeout",
                cancelled: "cancelled", duplicate: "protocol_error" }[cause]);
            assert.equal(output.reason.outcome, "rejected");
            assert.deepEqual(actions(), ["constantRead", "constantRead"]);
        });
    }

    it("keeps an acknowledged write final when its local callback arrives late", async function() {
        await start();
        const held = holdSend("playbackCtrl");
        const cue = client.run(pause());
        await held.received();
        assert.equal((await cue).pixlite.outcome, "acknowledged");
        await assert.rejects(client.run(pause()), { code: "busy", outcome: "rejected" });
        held.release();
        await client.run(read("status"));
        assert.deepEqual(actions(), ["constantRead", "playbackCtrl", "statusRead"]);
    });

    it("rejects a cue after 100 ms even when the controller has already replied to a read", async function() {
        await start();
        const held = holdSend("constantRead");
        const poll = client.run(snapshot());
        const rejected = assert.rejects(client.run(pause()), { code: "busy", outcome: "rejected" });
        await held.received();
        await rejected;
        held.release();
        assert.equal((await poll).payload.kind, "pixlite-snapshot");
        assert.deepEqual(actions(), ["constantRead", "constantRead", "configRead", "statusRead", "statisticRead"]);
    });

    it("negotiates v1.9 and separates notifications from matching replies", async function() {
        bench.version.apiVer[0].min = [0, 9];
        await start();
        assert(bench.upgrades[0].path.startsWith("/v1.9?user=oper&"));
        bench.handle = (body, socket) => { socket.send(JSON.stringify({ notify: "configChange", params: {} })); };
        assert.equal((await client.run(read("status"))).pixlite.api, "v1.9");
    });

    it("retains error classification without disclosing a controller message", async function() {
        await start();
        bench.handle = (body, socket, reply) => {
            reply({ err: { code: 10, msg: client.auth } });
            return true;
        };
        await assert.rejects(client.run(pause()), error => error.code === "api_rejected" && error.apiCode === 10 &&
            error.outcome === "rejected" && !error.message.includes(client.auth));
        assert(operator.connection.ready);
    });

    for (const [name, send] of [
        ["wrong ID", (socket, reply) => reply({ id: 42 })],
        ["wrong operation", (socket, reply) => reply({ resp: "statusRead" })],
        ["binary", socket => socket.send(Buffer.from("{}"))],
        ["contradictory response", (socket, reply) => reply({ result: {}, err: { code: 10 } })],
        ["malformed JSON", socket => socket.send("{")]
    ]) it("fails closed on " + name, async function() {
        await start();
        bench.handle = (body, socket, reply) => { send(socket, reply); return true; };
        await assert.rejects(client.run(pause()), { code: "protocol_error", outcome: "unknown" });
        assert.deepEqual(actions(), ["constantRead", "playbackCtrl"]);
        assert(!operator.connection?.ready);
    });

    it("rechecks trust, role and MAC on reconnect without replay or HTTP fallback", async function() {
        await start();
        const before = verified;
        bench.handle = (body, socket) => {
            if (body.req === "playbackCtrl") { socket.terminate(); return true; }
        };
        await assert.rejects(client.run(pause()), { outcome: "unknown" });
        await assert.rejects(client.run(pause()), { code: "not_ready" });
        await waitFor(() => bench.upgrades.length === 2 && operator.connection?.ready);
        assert(verified > before);
        assert.deepEqual(bench.paths, ["/ver", "/ver"]);
        assert.deepEqual(actions(), ["constantRead", "playbackCtrl", "constantRead"]);
        assert.equal((await client.run(read("status"))).payload.mode, "live");
    });

    for (const reason of ["operator_disabled", "identity_mismatch"]) it("blocks reconnect on " + reason, async function() {
        await start();
        if (reason === "operator_disabled") bench.version.operUser.en = false;
        else bench.mac = "11:22:33:44:55:66";
        bench.socket.terminate();
        await waitFor(() => operator.blocked);
        assert.equal(operator.state, reason);
        assert.equal(bench.upgrades.length, reason === "operator_disabled" ? 1 : 2);
        await assert.rejects(client.run(pause()), { code: reason, outcome: "rejected" });
        assert(!actions().includes("playbackCtrl"));
    });

    it("does not consider HTTP 101 sufficient for authentication", async function() {
        bench.handle = (body, socket) => { socket.close(4001); return true; };
        operator.start();
        await waitFor(() => operator.blocked);
        assert.equal(operator.state, "authentication_failed");
        assert.equal(operator.timer, undefined);
        await assert.rejects(client.run(pause()), { code: "authentication_failed", outcome: "rejected" });
    });

    it("does not compete for an evicted controller slot", async function() {
        await start();
        bench.socket.send(JSON.stringify({ notify: "disconnect", params: { reason: { code: 0 } } }));
        await waitFor(() => operator.blocked);
        assert.equal(operator.state, "connection_limit");
        await assert.rejects(client.run(pause()), { code: "connection_limit", outcome: "rejected" });
        assert.equal(operator.timer, undefined);
    });

    it("checks idle sessions with one status read, defers to active operations and stops after unload", async function() {
        await start();
        const connection = operator.connection;
        await connection.checkIdle();
        connection.lastReply -= 20000;
        client.busy = true;
        await connection.checkIdle();
        client.busy = false;
        assert.deepEqual(actions(), ["constantRead"]);
        await Promise.all([connection.checkIdle(), connection.checkIdle()]);
        assert.deepEqual(bench.requests.at(-1).params, { path: ["mode"] });
        await client.close();
        await connection.checkIdle();
        assert.deepEqual(actions(), ["constantRead", "statusRead"]);
    });

    it("cancels reconnect before a replacement socket can start", async function() {
        await start();
        bench.socket.terminate();
        await waitFor(() => operator.timer);
        await client.close();
        operator.start();
        assert.equal(operator.timer, undefined);
        assert.equal(bench.upgrades.length, 1);
        assert.equal(operator.connection, undefined);
    });

    it("drops stale sessions without sending a cue", async function() {
        await start();
        operator.connection.lastReply -= 60000;
        await assert.rejects(client.run(pause()), { code: "not_ready", outcome: "rejected" });
        assert.deepEqual(actions(), ["constantRead"]);
    });

    for (const cause of ["timeout", "cancelled", "closed"]) it("preserves uncertainty for a dispatched write when " + cause, async function() {
        await start();
        client.options.timeoutMs = cause === "timeout" ? 120 : 2000;
        bench.handle = () => true;
        const abort = new AbortController();
        const done = assert.rejects(client.run(pause(), abort.signal), { outcome: "unknown", code: cause === "timeout" ? cause : "cancelled" });
        await waitFor(() => bench.requests.length === 2);
        if (cause === "cancelled") abort.abort();
        if (cause === "closed") await client.close();
        await done;
        assert.deepEqual(actions(), ["constantRead", "playbackCtrl"]);
    });
});
