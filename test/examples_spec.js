"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const helper = require("node-red-node-test-helper");
const pixlite = require(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite");
const { startMock, PASSWORD } = require("../scripts/mock-controller");
const { reviewFlows } = require("../scripts/review");
const { runtimePath, requireFromRuntime } = require("./node-red-runtime");
const inject = requireFromRuntime("@node-red/nodes/core/common/20-inject");
const switches = requireFromRuntime("@node-red/nodes/core/function/10-switch");
const comments = requireFromRuntime("@node-red/nodes/core/common/90-comment");
const directory = process.env.PIXLITE_TEST_EXAMPLES || path.resolve(__dirname, "../examples");
const loadFile = name => JSON.parse(fs.readFileSync(path.join(directory, name + ".json"), "utf8"));
helper.init(runtimePath);

function message(id) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Missing example output: " + id)), 2500);
        helper.getNode(id).once("input", msg => { clearTimeout(timer); resolve(msg); });
    });
}

describe("Optional ISAAC examples", function() {
    for (const [room, model] of [["lava", "A4-S"], ["aurora", "E16-S"]]) {
        it("confirms only observed playback in " + room, function() {
            const flow = loadFile("ISAAC/Attraction cues");
            const verify = flow.find(node => node.name === "Verify " + model);
            const scene = flow.find(node => node.name === "Play | " + model);
            const params = { op: "File", file: scene.file, cnt: 0 };
            function confirmed(state, action = "play", settings = params) {
                const msg = { cue: room + "." + action, pixlite: { model: "PixLite " + model + " Mk3" },
                    payload: { status: "Normal", mode: "playback", params: settings, state } };
                const result = vm.runInNewContext("(function() {" + verify.func + "\n})()", {
                    msg, node: { status() {} }
                }, { timeout: 1000 });
                return result.payload.confirmed;
            }
            assert.equal(confirmed({ paus: false, timS: 0 }), true);
            for (const state of [undefined, null, {}, { paus: true }, { paus: false, err: null },
                { paus: false, err: { code: 16 } }]) assert.equal(confirmed(state), false);
            assert.equal(confirmed({ paus: false }, "play", { ...params, file: "Other.scn" }), false);
            assert.equal(confirmed({ timS: 1 }, "blackout", { op: "Blank" }), true);
            assert.equal(confirmed({ err: false }, "blackout", { op: "Blank" }), false);
        });
    }

    for (const name of ["Monitoring", "Attraction cues"]) {
        it("imports " + name + " disabled with blank connections and local references", function() {
            const flow = loadFile("ISAAC/" + name);
            const nodes = new Map(flow.map(node => [node.id, node]));
            assert.equal(nodes.size, flow.length);
            const ofType = type => flow.filter(node => node.type === type);
            assert.equal(ofType("tab").length, 1);
            assert.equal(ofType("tab")[0].disabled, true);
            assert.match(ofType("tab")[0].info, /@isaac-platform\/isaac-node-red/);
            assert.equal(ofType("isaac-connection").length, 1);
            const connection = ofType("isaac-connection")[0];
            for (const key of ["ipAddress", "subsystemExternalId", "accessToken"]) assert.equal(connection[key], "");
            for (const node of flow) {
                assert(!Object.hasOwn(node, "credentials"));
                for (const id of [...(node.wires || []).flat(), ...(node.links || [])]) assert(nodes.has(id));
                if (node.controller) assert.equal(nodes.get(node.controller).type, "pixlite-controller");
                if (node.isaacConnection) assert.equal(node.isaacConnection, connection.id);
                if (node.type === "function") assert.deepEqual(node.libs || [], []);
            }
            const monitoring = name === "Monitoring";
            assert.equal(ofType("pixlite-controller").length, monitoring ? 1 : 2);
            for (const node of ofType("pixlite-controller")) {
                for (const key of ["host", "expectedMac", "opensslPath", "ca"]) assert.equal(node[key], "");
                assert.equal(node.secure, true);
                assert.equal(node.tlsProfile, "advatek");
                assert.equal(node.persistentWss, true);
                assert.equal(node.allowUpload, false);
            }
            assert.equal(ofType(monitoring ? "isaac variable" : "isaac schedule")[0].isaacConnection, connection.id);
            assert.equal(ofType("pixlite-transfer").length, 0);
            if (monitoring) {
                assert.equal(ofType("pixlite-command").length, 0);
                assert.equal(ofType("pixlite-statistics")[0].polling, "manual");
                assert.equal(ofType("inject")[0].repeat, "20");
            } else {
                for (const controller of ofType("pixlite-controller")) {
                    const commands = ofType("pixlite-command").filter(node => node.controller === controller.id);
                    assert.deepEqual(commands.map(node => node.action).sort(), ["blank", "live", "scene"]);
                    for (const command of commands) {
                        const read = nodes.get(command.wires[0][0]);
                        assert.equal(read.type, "pixlite-read");
                        assert.equal(read.controller, controller.id);
                        assert.equal(read.action, "status");
                    }
                }
            }
        });
    }
});

describe("Packaged customer examples in Node-RED", function() {
    let peers;
    beforeEach(async function() {
        peers = [];
        for (let index = 0; index < 2; index++) peers.push(await startMock(0, {
            password: PASSWORD, mac: "AA:BB:CC:DD:EE:0" + (index + 1),
            model: index === 0 ? "PixLite A4-S Mk3" : "PixLite E16-S Mk3"
        }));
        await helper.startServer();
    });
    afterEach(async function() {
        await helper.unload();
        await helper.stopServer();
        await Promise.all(peers.map(peer => peer.close()));
    });
    async function load(name, { manualSchedule = false } = {}) {
        const flows = loadFile(name);
        const credentials = {};
        for (const node of flows) {
            if (node.type === "pixlite-controller") {
                const index = node.id.endsWith("-e16") ? 1 : 0;
                Object.assign(node, { host: "127.0.0.1", port: peers[index].port,
                    secure: false, tlsProfile: "standard", expectedMac: "AA:BB:CC:DD:EE:0" + (index + 1) });
                credentials[node.id] = { password: PASSWORD };
            }
            if (node.type === "debug") node.type = "helper";
            // Exercise the actual Inject-to-command route manually; no clock is advanced.
            if (manualSchedule && node.type === "inject") node.crontab = "";
        }
        await helper.load([pixlite, inject, switches, comments], flows, credentials);
    }
    const writes = peer => peer.requests.filter(entry => ["modePlayback", "modeLive", "playbackCtrl"].includes(entry.req));

    it("ships unconfigured HTTPS examples without simulated devices or credentials", function() {
        const names = fs.readdirSync(directory).filter(file => file.endsWith(".json"));
        assert.equal(names.length, 7);
        for (const name of names) {
            const flow = JSON.parse(fs.readFileSync(path.join(directory, name), "utf8"));
            const ids = new Set(flow.map(node => node.id));
            assert.equal(ids.size, flow.length);
            assert(!flow.some(node => node.type.startsWith("isaac")));
            assert(flow.some(node => node.type === "comment" && node.info));
            assert(!/127\.0\.0\.1|60201|60202|AA:BB:CC:DD:EE|mock-only-password|SIMULATION|\(mock\)/i.test(JSON.stringify(flow)));
            for (const node of flow) {
                assert(!Object.hasOwn(node, "credentials"));
                for (const output of node.wires || []) for (const id of output) assert(ids.has(id));
                if (node.type === "pixlite-controller") {
                    assert.equal(node.host, ""); assert.equal(node.secure, true);
                    assert.equal(node.tlsProfile, "advatek"); assert.equal(node.port, 4443);
                    assert.equal(node.expectedMac, ""); assert.equal(node.opensslPath, "");
                }
                if (node.type === "inject") { assert.equal(node.once, false); assert.equal(node.repeat, ""); }
                if (node.type === "catch") assert.equal(node.wires.length, 1);
            }
        }
        const schedule = loadFile("03 Weekday schedule");
        assert.equal(schedule.find(node => node.type === "tab").disabled, false);
        assert.deepEqual(schedule.filter(node => node.type === "inject").map(node => node.crontab), ["00 18 * * 1,2,3,4,5", "00 23 * * 1,2,3,4,5"]);
    });

    it("rejects an unconfigured example input without contacting either controller", async function() {
        const flow = loadFile("01 Manual controls");
        for (const node of flow) if (node.type === "debug") node.type = "helper";
        await helper.load([pixlite, inject, switches, comments], flow);
        assert.equal(peers[0].requests.length, 0);
        assert.equal(peers[1].requests.length, 0);
        const caught = message("pixlite-manual-errors");
        helper.getNode("pixlite-manual-trigger-scene").receive({});
        assert.equal((await caught).pixlite.code, "invalid_config");
        assert.equal(peers[0].requests.length, 0);
        assert.equal(peers[1].requests.length, 0);
    });

    it("runs all ten manual controls and a media read with no startup traffic", async function() {
        await load("01 Manual controls");
        assert.equal(peers[0].requests.length, 0);
        for (const action of ["scene", "playlist", "pause", "resume", "restart", "previous", "next", "live", "blank", "freeze"]) {
            const received = message("pixlite-manual-feedback");
            helper.getNode("pixlite-manual-trigger-" + action).receive({});
            const msg = await received;
            assert.equal(msg.pixlite.outcome, "observed");
            assert.equal(msg.pixlite.model, "PixLite A4-S Mk3");
        }
        assert.equal(writes(peers[0]).length, 10);
        assert.equal(peers[1].requests.length, 0);
        const media = message("pixlite-manual-media-output");
        helper.getNode("pixlite-manual-trigger-media").receive({});
        assert.deepEqual((await media).payload.map(file => file.file), ["Welcome.scn", "Evening.scn", "Evening.pl"]);
    });

    it("routes an unknown write to Catch without replaying it", async function() {
        await load("01 Manual controls");
        const armed = await fetch("http://127.0.0.1:" + peers[0].port + "/review/fault", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "disconnect-after-write" })
        });
        assert(armed.ok);
        const caught = message("pixlite-manual-errors");
        helper.getNode("pixlite-manual-trigger-scene").receive({});
        assert.equal((await caught).pixlite.outcome, "unknown");
        assert.equal(writes(peers[0]).length, 1);
        assert.equal(peers[0].snapshot().params.file, "Welcome.scn");
    });

    it("accepts repeated boolean sensor inputs and ignores a string without issuing requests", async function() {
        await load("02 Sensor input");
        helper.getNode("pixlite-sensor-boolean").receive({ payload: "true" });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(peers[0].requests.length, 0);
        let observed = message("pixlite-sensor-feedback");
        helper.getNode("pixlite-sensor-occupied").receive({});
        assert.equal((await observed).payload.params.file, "Welcome.scn");
        observed = message("pixlite-sensor-feedback");
        helper.getNode("pixlite-sensor-occupied").receive({});
        assert.equal((await observed).payload.params.file, "Welcome.scn");
        observed = message("pixlite-sensor-feedback");
        helper.getNode("pixlite-sensor-vacant").receive({});
        assert.equal((await observed).payload.state.paus, true);
        assert.equal(writes(peers[0]).length, 3);
    });

    it("loads the enabled schedule without issuing startup requests", async function() {
        await load("03 Weekday schedule");
        assert(helper.getNode("pixlite-schedule-playlist"));
        assert(helper.getNode("pixlite-schedule-live"));
        assert.equal(peers[0].requests.length, 0);
    });

    it("runs the schedule's opening and closing routes through manual Inject inputs", async function() {
        await load("03 Weekday schedule", { manualSchedule: true });
        let observed = message("pixlite-schedule-feedback");
        helper.getNode("pixlite-schedule-opening").receive({});
        assert.equal((await observed).payload.params.file, "Evening.pl");
        observed = message("pixlite-schedule-feedback");
        helper.getNode("pixlite-schedule-closing").receive({});
        assert.equal((await observed).payload.mode, "live");
        assert.equal(writes(peers[0]).length, 2);
    });

    it("keeps simultaneous example commands and status on their respective mocks", async function() {
        await load("04 Two controllers");
        const messages = [message("pixlite-multi-a4-output"), message("pixlite-multi-e16-output")];
        helper.getNode("pixlite-multi-run-both").receive({});
        const [a, e] = await Promise.all(messages);
        assert.equal(a.payload.params.file, "Welcome.scn");
        assert.equal(e.payload.params.file, "Evening.pl");
        assert.equal(a.pixlite.model, "PixLite A4-S Mk3");
        assert.equal(e.pixlite.model, "PixLite E16-S Mk3");
        assert.equal(writes(peers[0]).length, 1); assert.equal(writes(peers[1]).length, 1);
    });

    it("keeps the E16 example working when the A4 command is rejected", async function() {
        await load("04 Two controllers");
        await fetch("http://127.0.0.1:" + peers[0].port + "/review/fault", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "reject-once" })
        });
        const outcomes = [message("pixlite-multi-errors"), message("pixlite-multi-e16-output")];
        helper.getNode("pixlite-multi-run-both").receive({});
        const [error, peer] = await Promise.all(outcomes);
        assert.equal(error.pixlite.outcome, "rejected");
        assert.equal(peer.payload.params.file, "Evening.pl");
        assert.equal(peers[0].snapshot().mode, "live");
    });

    it("combines the review with shared mock configurations and the enabled schedule", async function() {
        const nodes = await reviewFlows();
        assert.equal(nodes.filter(node => node.type === "pixlite-controller").length, 3);
        const schedule = nodes.find(node => node.type === "tab" && node.id === "pixlite-schedule");
        assert.equal(schedule.disabled, false);
        const ids = new Set(nodes.map(node => node.id));
        for (const node of nodes.filter(node => node.controller)) assert(ids.has(node.controller));
    });
});
