"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const NODE_FILE = require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const PACKAGE_ROOT = path.resolve(path.dirname(NODE_FILE), "..");
const SOURCE_FILE = path.join(PACKAGE_ROOT, "lib/client.js");
const SOURCE = fs.readFileSync(SOURCE_FILE, "utf8");
const controls = require(path.join(PACKAGE_ROOT, "lib/controls"));

// Only the selected installation's exchange implementation runs here. Timers,
// HTTP, TLS verification and the monotonic clock are replaced; no socket or
// verification subprocess can be created by this isolated module instance.
function transport({ advatek = false, write = true, requestCost = 0, parseCost = 0, encodeCost = 0 } = {}) {
    let clock = 0, verify;
    const timers = new Set(), caller = new AbortController();
    const state = { requests: [], sockets: [], attachments: 0, wireRequests: 0, timerDelays: [] };
    const http = {
        Agent: class { destroy() {} },
        request(options, callback) {
            const req = new EventEmitter();
            req.destroyed = false;
            req.destroy = () => { if (!req.destroyed) { req.destroyed = true; req.emit("close"); } };
            req.end = body => {
                req.ended = true;
                req.body = body;
                if (!options.agent || req.socketAttached) state.wireRequests++;
            };
            state.requests.push(req);
            state.request = req;
            state.headers = () => {
                const response = new EventEmitter();
                response.statusCode = 200;
                response.headers = { "content-type": "application/json" };
                response.resume = () => {};
                response.destroy = () => { response.destroyed = true; };
                state.response = response;
                callback(response);
                return response;
            };
            if (options.agent) options.agent.createConnection({}, (error, socket) => {
                if (error) req.emit("error", error);
                else {
                    state.attachments++;
                    req.socketAttached = true;
                    req.socket = socket;
                    if (req.ended) state.wireRequests++;
                }
            });
            clock += requestCost;
            return req;
        }
    };
    const fakeRequire = name => {
        if (name === "node:http" || name === "node:https") return http;
        if (name === "node:crypto") return crypto;
        if (name === "node:net") return { isIP: require("node:net").isIP };
        if (name === "node:perf_hooks") return { performance: { now: () => clock } };
        if (name === "./controls") return controls;
        if (name === "./advatek-tls") return {
            createAdvatekProfile: () => ({}),
            connectVerifiedTLS(options) {
                state.verifierSignal = options.signal;
                return new Promise(resolve => { verify = resolve; });
            }
        };
        throw new Error("Unexpected dependency must not perform real I/O: " + name);
    };
    const isolated = { exports: {} };
    vm.runInNewContext(SOURCE, {
        require: fakeRequire, module: isolated, exports: isolated.exports, Buffer, AbortController,
        JSON: {
            parse(text) { const result = JSON.parse(text); clock += parseCost; return result; },
            stringify(value) { const result = JSON.stringify(value); clock += encodeCost; return result; }
        },
        setTimeout(callback, delay) {
            // Withhold callback execution so expiry depends on the clock check.
            const timer = { callback, delay };
            timers.add(timer);
            state.timerDelays.push(delay);
            return timer;
        },
        clearTimeout(timer) { timers.delete(timer); }
    }, { filename: SOURCE_FILE });
    const client = new isolated.exports.PixLiteClient({ host: "127.0.0.1", port: 4443, secure: advatek,
        tlsProfile: advatek ? "advatek" : "standard", expectedMac: advatek ? "00:11:22:33:44:55" : "",
        opensslPath: SOURCE_FILE, timeoutMs: 50, password: "synthetic-password" });
    const body = { req: "playbackCtrl", id: 1, params: { op: "Paus" } };
    state.pending = client.exchange("/v1.9/?user=oper&auth=synthetic", body, write, caller.signal);
    state.set = value => { clock = value; };
    state.now = () => clock;
    state.cancel = () => caller.abort();
    state.client = client;
    state.timers = timers;
    state.reply = (value = { resp: "playbackCtrl", id: 1 }) => {
        state.headers();
        state.response.emit("data", Buffer.from(JSON.stringify(value)));
        state.response.emit("end");
    };
    state.verifyAt = async value => {
        clock = value;
        const socket = { destroyed: false, destroy() { this.destroyed = true; } };
        state.sockets.push(socket);
        verify(socket);
        await Promise.resolve();
        return socket;
    };
    return state;
}

async function timedOut(state, outcome = "unknown") {
    await assert.rejects(state.pending, error => error.code === "timeout" && error.outcome === outcome);
    assert(state.request.destroyed);
    assert.equal(state.timers.size, 0);
    assert.equal(state.client.transports.size, 0);
    assert.equal(state.client.active.size, 0);
    assert.equal(state.requests.length, 1);
    state.client.close();
}

describe("Absolute HTTP request deadline", function() {
    it("accepts a complete valid response below the configured deadline", async function() {
        const state = transport();
        state.set(49);
        state.reply();
        assert.equal(Object.keys(await state.pending).length, 0);
        assert.equal(state.wireRequests, 1);
        assert.equal(state.timers.size, 0);
        state.client.close();
    });

    it("rejects expired response headers with the timer callback withheld", async function() {
        const state = transport();
        state.set(50);
        state.reply();
        await timedOut(state);
        assert(state.response.destroyed);
    });

    for (const stage of ["data", "end"]) {
        it(`rejects expiry at response ${stage} with the timer callback withheld`, async function() {
            const state = transport();
            state.set(10);
            state.headers();
            if (stage === "data") state.set(50);
            state.response.emit("data", Buffer.from('{"resp":"playbackCtrl","id":1}'));
            state.set(50);
            state.response.emit("end");
            await timedOut(state);
        });
    }

    it("rechecks elapsed time after synchronous JSON response parsing", async function() {
        const state = transport({ parseCost: 2 });
        state.set(49);
        state.reply();
        await timedOut(state);
    });

    it("does not turn a late API rejection into a definite write rejection", async function() {
        const state = transport({ parseCost: 2 });
        state.set(49);
        state.reply({ resp: "playbackCtrl", id: 1, err: { code: 1 } });
        await timedOut(state);
    });

    it("includes synchronous request creation in the deadline and sends no expired body", async function() {
        const state = transport({ requestCost: 51 });
        await timedOut(state);
        assert.equal(state.request.ended, undefined);
        assert.equal(state.wireRequests, 0);
        assert.equal(state.timerDelays[0], 1);
    });

    it("does not send a body whose serialization consumed the remaining budget", async function() {
        const state = transport({ encodeCost: 50 });
        await timedOut(state);
        assert.equal(state.request.ended, undefined);
        assert.equal(state.wireRequests, 0);
    });

    it("destroys a late verified private socket before HTTP can attach", async function() {
        const state = transport({ advatek: true });
        const socket = await state.verifyAt(50);
        await timedOut(state, "failed");
        assert(socket.destroyed);
        assert(state.verifierSignal.aborted);
        assert.equal(state.attachments, 0);
        assert.equal(state.wireRequests, 0);
    });

    it("retains unknown write outcome after an on-time verified socket was released", async function() {
        const state = transport({ advatek: true });
        await state.verifyAt(20);
        assert.equal(state.attachments, 1);
        state.set(50);
        state.reply();
        await timedOut(state);
        assert.equal(state.wireRequests, 1);
    });

    it("classifies an expired read as failed without retrying it", async function() {
        const state = transport({ write: false });
        state.set(51);
        state.reply();
        await timedOut(state, "failed");
    });

    it("keeps cancellation settled when a valid response arrives later", async function() {
        const state = transport();
        state.set(20);
        state.cancel();
        state.set(30);
        state.reply();
        await assert.rejects(state.pending, error => error.code === "cancelled" && error.outcome === "unknown");
        assert.equal(state.requests.length, 1);
        assert.equal(state.timers.size, 0);
        state.client.close();
    });
});
