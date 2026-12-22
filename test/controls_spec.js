"use strict";

const assert = require("node:assert/strict");
const root = require("node:path").resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { command, read } = require(root + "/lib/controls");

describe("Control contract", function() {
    const cases = [
        ["scene", { file: "Welcome.scn", count: 2, fadeMs: 500 }, "modePlayback", { op: "File", file: "Welcome.scn", cnt: 2, fadeMs: 500 }],
        ["playlist", { file: "Evening.pl" }, "modePlayback", { op: "File", file: "Evening.pl", cnt: 0, fadeMs: 0 }],
        ["resume", {}, "playbackCtrl", { op: "Play", fadeMs: 0 }],
        ["pause", {}, "playbackCtrl", { op: "Paus", fadeMs: 0 }],
        ["restart", {}, "playbackCtrl", { op: "Rst", fadeMs: 0 }],
        ["previous", {}, "playbackCtrl", { op: "Prv", fadeMs: 0 }],
        ["next", {}, "playbackCtrl", { op: "Nxt", fadeMs: 0 }],
        ["live", {}, "modeLive", { fadeMs: 0 }],
        ["blank", {}, "modePlayback", { op: "Blank", durMs: 0, fadeMs: 0 }],
        ["freeze", {}, "modePlayback", { op: "Freeze", durMs: 0, fadeMs: 0 }]
    ];
    for (const [action, values, req, params] of cases) {
        it(`maps ${action} with exact ordered parameters`, function() {
            const result = command(action, values);
            assert.equal(result.req, req);
            assert.equal(JSON.stringify(result.params), JSON.stringify(params));
        });
    }
    it("maps bounded status and media reads", function() {
        assert.deepEqual(read("status").params, { path: [""] });
        assert.deepEqual(read("media").params, { pattern: ["*.scn", "*.pl"] });
        assert.throws(() => read("config"));
    });
    it("maps statistics and device capabilities to read-only requests", function() {
        assert.deepEqual(read("statistics"), { req: "statisticRead", params: { path: [""] }, write: false, action: "statistics" });
        assert.deepEqual(read("capabilities"), { req: "constantRead", params: { path: ["dev"] }, write: false, action: "capabilities" });
    });
    for (const file of ["../bad.scn", "x\\bad.scn", "wrong.pl", "é.scn", 'bad".scn', "x".repeat(60) + ".scn", ".scn"]) {
        it(`rejects invalid file ${JSON.stringify(file)}`, function() { assert.throws(() => command("scene", { file })); });
    }
    for (const fadeMs of [-1, 0.5, "500", Infinity, 4294967296, null]) {
        it(`rejects invalid fade ${fadeMs}`, function() { assert.throws(() => command("pause", { fadeMs })); });
    }
    it("accepts numeric boundaries and rejects unknown or inherited actions", function() {
        assert.equal(command("scene", { file: "x.scn", count: 65535, fadeMs: 4294967295 }).params.cnt, 65535);
        assert.throws(() => command("scene", { file: "x.scn", count: 65536 }));
        for (const action of ["stop", "configChange", "toString", "__proto__"]) assert.throws(() => command(action, {}));
        assert.throws(() => command("pause", { host: "127.0.0.2" }));
        assert.throws(() => command("pause", JSON.parse('{"__proto__":{"fadeMs":1}}')));
    });
});
