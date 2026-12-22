"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const crypto = require("node:crypto");
const { requireFromRuntime } = require("./node-red-runtime");
const { cloneMessage } = requireFromRuntime("@node-red/util/lib/util");
const SOURCE_FILE = require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const PACKAGE_ROOT = path.resolve(path.dirname(SOURCE_FILE), "..");
const { PixLiteClient, redact, MAX_BYTES } = require(path.join(PACKAGE_ROOT, "lib/client"));
const controls = require(path.join(PACKAGE_ROOT, "lib/controls"));

const PASSWORD = "fixture-password-7mG";
const AUTH = crypto.createHash("sha256").update(PASSWORD).digest("base64url");

// Exercise the runtime input handler and credential filtering with controller
// operations replaced. cloneMessage is Node-RED's real routing clone.
function runtime({ action = "pause", usePayload = false, invalidConfig = false } = {}) {
    const constructors = {}, nodes = {}, operations = [], sent = [], completed = [];
    class Client {
        constructor(options) {
            if (options.host === "invalid") throw new controls.PixLiteError("invalid_config", "Invalid fixture configuration");
        }
        safe(value, state) { return redact(value, [AUTH, PASSWORD], state); }
        async run(control) {
            operations.push(control);
            return { payload: {}, pixlite: { outcome: "acknowledged" } };
        }
        close() {}
    }
    const RED = { nodes: {
        createNode(node, config) {
            node.id = config.id;
            node.credentials = { password: PASSWORD };
            node.events = {};
            node.on = (name, callback) => { node.events[name] = callback; };
            node.status = () => {};
            nodes[node.id] = node;
        },
        getNode: id => nodes[id],
        registerType: (name, constructor) => { constructors[name] = constructor; }
    } };
    const isolated = new Module(SOURCE_FILE, module);
    isolated.filename = SOURCE_FILE;
    isolated.paths = Module._nodeModulePaths(path.dirname(SOURCE_FILE));
    isolated.require = name => {
        if (name === "../lib/client") return { PixLiteClient: Client, redact };
        if (name === "../lib/controls") return controls;
        if (name === "../lib/monitoring") return require(path.join(PACKAGE_ROOT, "lib/monitoring"));
        // Registration is pure; concrete monitoring/transfer nodes have their
        // own loopback runtime tests rather than this command-only client stub.
        if (name === "../lib/monitor-nodes") return require(path.join(PACKAGE_ROOT, "lib/monitor-nodes"));
        if (name === "../lib/discovery-admin") return () => {};
        if (name === "../lib/options-admin") return () => {};
        assert.equal(name, "node:crypto", "Unexpected runtime dependency must not perform real I/O");
        return crypto;
    };
    isolated._compile(fs.readFileSync(SOURCE_FILE, "utf8"), SOURCE_FILE);
    isolated.exports(RED);
    new constructors["pixlite-controller"]({ id: "controller", host: invalidConfig ? "invalid" : "fixture" });
    const node = new constructors["pixlite-command"]({ id: "command", controller: "controller", action,
        usePayload, fadeMs: 0, count: 1, file: "Default.scn" });
    return { operations, sent, completed, async input(msg) {
        await node.events.input(msg, value => sent.push(value), error => completed.push(error));
    } };
}

function nestedJSON(depth) {
    const text = "{\"nested\":".repeat(depth) + JSON.stringify({ raw: PASSWORD, auth: AUTH }) + "}".repeat(depth);
    assert(Buffer.byteLength(text) < 100 * 1024);
    return JSON.parse(text);
}

function assertFiltered(value) {
    const pending = [value], seen = new WeakSet();
    while (pending.length) {
        const item = pending.pop();
        if (typeof item === "string" || Buffer.isBuffer(item)) {
            assert(!String(item).includes(PASSWORD));
            assert(!String(item).includes(AUTH));
        } else if (item && typeof item === "object" && !seen.has(item)) {
            seen.add(item);
            for (const key of Object.keys(item)) {
                assert(!key.includes(PASSWORD) && !key.includes(AUTH));
                pending.push(item[key]);
            }
        }
    }
}

async function rejectedBeforeOperation(test, msg, code = "invalid_input") {
    const req = msg.req, res = msg.res;
    await test.input(msg);
    assert.equal(test.operations.length, 0);
    assert.equal(test.sent.length, 0);
    assert.equal(test.completed.length, 1);
    assert.equal(test.completed[0].code, code);
    assert.equal(msg.req, req);
    assert.equal(msg.res, res);
    const cloned = cloneMessage(msg);
    assert.equal(cloned.req, req);
    assert.equal(cloned.res, res);
    const data = { ...cloned };
    delete data.req;
    delete data.res;
    assertFiltered(data);
}

describe("Runtime message safety before controller I/O", function() {
    for (const usePayload of [false, true]) {
        it(`rejects deeply nested valid JSON safely before an operation (overrides ${usePayload})`, async function() {
            const test = runtime({ usePayload });
            await rejectedBeforeOperation(test, { payload: nestedJSON(9000), req: {}, res: {} });
        });
    }

    it("rejects excessive ordinary properties before an operation and forwards cloneable Catch data", async function() {
        const test = runtime();
        const payload = Object.fromEntries(Array.from({ length: 12000 }, (_, index) => ["field" + index, PASSWORD]));
        await rejectedBeforeOperation(test, { payload, req: {}, res: {} });
    });

    it("counts inspected sensitive property names toward the input budget", async function() {
        const test = runtime();
        const payload = Object.fromEntries(Array.from({ length: 12000 }, (_, index) => [PASSWORD + index, "value"]));
        await rejectedBeforeOperation(test, { payload, req: {}, res: {} });
    });

    it("does not let many shallow aliases hide an over-deep forwarded graph", async function() {
        const test = runtime(), aliases = Array.from({ length: 2500 }, () => ({}));
        for (let index = 0; index < aliases.length - 1; index++) aliases[index].next = aliases[index + 1];
        await rejectedBeforeOperation(test, { payload: {}, aliases, req: {}, res: {} });
    });

    it("preserves normal cycles, aliases, buffers and live HTTP handles through actual Node-RED cloning", async function() {
        const test = runtime(), shared = { raw: PASSWORD, auth: AUTH, bytes: Buffer.from(PASSWORD + AUTH), at: new Date(0) };
        const metadata = { left: shared, right: shared };
        metadata.self = metadata;
        const req = {}, res = {}, msg = { payload: false, metadata, req, res };
        await test.input(msg);
        assert.equal(test.operations.length, 1);
        assert.equal(test.sent.length, 1);
        assert.deepEqual(test.completed, [undefined]);
        const cloned = cloneMessage(msg);
        assert.equal(cloned.req, req);
        assert.equal(cloned.res, res);
        assert.equal(cloned.metadata.left, cloned.metadata.right);
        assert.equal(cloned.metadata.self, cloned.metadata);
        assert(Buffer.isBuffer(cloned.metadata.left.bytes));
        assert.equal(cloned.metadata.left.at.getTime(), 0);
        assertFiltered(cloned.metadata);
    });

    it("inspects a filename containing the credential without changing the requested filename", async function() {
        const test = runtime({ action: "scene", usePayload: true });
        const file = PASSWORD + ".scn", msg = { payload: { file, count: 2, fadeMs: 300 } };
        await test.input(msg);
        assert.equal(test.operations.length, 1);
        assert.equal(test.operations[0].params.file, file);
        assert.equal(test.operations[0].params.cnt, 2);
        assert.equal(test.operations[0].params.fadeMs, 300);
        assert.deepEqual(test.completed, [undefined]);
        assertFiltered(test.sent[0]);
    });

    it("completes a throwing data-property failure once with safe Catch data and no operation", async function() {
        const test = runtime(), msg = { payload: {}, private: PASSWORD, req: {}, res: {} };
        Object.defineProperty(msg, "extra", { enumerable: true, configurable: true,
            get() { throw new Error(PASSWORD + AUTH); } });
        await rejectedBeforeOperation(test, msg, "internal_error");
        assert(!test.completed[0].message.includes(PASSWORD));
        assert(!test.completed[0].message.includes(AUTH));
    });

    it("handles deep input on an invalid configuration without recursive Catch failure", async function() {
        const test = runtime({ invalidConfig: true });
        await rejectedBeforeOperation(test, { payload: nestedJSON(9000), req: {}, res: {} }, "invalid_config");
    });

    function clientWithResult(result) {
        const calls = [];
        const client = new PixLiteClient({ secure: false, host: "127.0.0.1", port: 1, timeoutMs: 100, password: PASSWORD });
        client.exchange = async (route, body, write) => {
            calls.push({ route, body, write });
            if (route === "/ver") return { prodFamily: 0x50697833, prodName: "PixLite A4-S Mk3", fwVer: "3.15.0",
                apiVer: [{ maj: "v1", min: [0, 9] }], operUser: { en: true, authReqd: false } };
            return result;
        };
        return { client, calls };
    }

    it("rejects an over-budget media list below the byte limit instead of reporting a partial observation", async function() {
        const result = { files: Array.from({ length: 2600 }, (_, index) => ({ file: "Scene" + index + ".scn", attr: "v", size: 1024 })) };
        assert(Buffer.byteLength(JSON.stringify(result)) < MAX_BYTES);
        const { client, calls } = clientWithResult(result);
        try {
            await assert.rejects(client.run(controls.read("media")), error => error.code === "protocol_error" && error.outcome === "failed");
            assert.equal(calls.length, 2);
            assert.equal(calls.filter(call => call.write).length, 0);
            assert.equal(client.busy, false);
        } finally { client.close(); }
    });

    it("reports an over-deep acknowledged write result as unknown and never replays the write", async function() {
        const result = { status: { mode: "playback", params: { op: "File", file: "Fixture.scn", cnt: 1 },
            state: { cont: false, paus: false }, metadata: nestedJSON(70) } };
        assert(Buffer.byteLength(JSON.stringify(result)) < MAX_BYTES);
        const { client, calls } = clientWithResult(result);
        try {
            await assert.rejects(client.run(controls.command("scene", { file: "Fixture.scn", count: 1 })),
                error => error.code === "protocol_error" && error.outcome === "unknown");
            assert.equal(calls.length, 2);
            assert.equal(calls.filter(call => call.write).length, 1);
            assert.equal(client.busy, false);
        } finally { client.close(); }
    });
});
