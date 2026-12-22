"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { command, ACTIONS } = require(path.join(root, "lib/controls"));

describe("Editor setup validation", function() {
    let definitions;
    let fields;
    let stack;
    beforeEach(function() {
        definitions = {};
        fields = new Map();
        stack = [];
        const html = fs.readFileSync(process.env.PIXLITE_TEST_EDITOR || path.resolve(__dirname, "../nodes/pixlite.html"), "utf8");
        const script = html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1];
        vm.runInNewContext(script, {
            RED: { nodes: { registerType: (name, definition) => { definitions[name] = definition; } },
                editor: { getEditStack: () => [...stack] } },
            URL,
            $: selector => ({ length: fields.has(selector) ? 1 : 0,
                val: function(value) {
                    if (!arguments.length) return fields.get(selector)?.value;
                    fields.set(selector, { ...fields.get(selector), value }); return this;
                },
                prop: () => fields.get(selector)?.value,
                attr: () => fields.get(selector)?.type })
        });
    });
    function validate(type, property, value, node = {}) {
        return definitions[type].defaults[property].validate.call(node, value);
    }
    it("rejects fractional, blank and out-of-range numeric settings before runtime", function() {
        for (const [type, property, low, high] of [
            ["pixlite-controller", "port", 1, 65535], ["pixlite-controller", "timeoutMs", 50, 30000],
            ["pixlite-command", "count", 0, 65535], ["pixlite-command", "fadeMs", 0, 4294967295]
        ]) {
            const node = { action: "scene" };
            for (const value of [low, high, String(low), String(high)]) assert.equal(validate(type, property, value, node), true);
            for (const value of [low - 1, high + 1, 1.5, "", " ", "NaN", "Infinity", null, false]) {
                assert.equal(validate(type, property, value, node), false, `${property}: ${value}`);
            }
        }
        assert.equal(validate("pixlite-command", "count", "", { action: "pause" }), true);
    });
    it("keeps WebSocket off on import and requires an Advatek device to enable it", function() {
        assert.equal(definitions["pixlite-controller"].defaults.persistentWss.value, false);
        const device = { host: "192.0.2.1", secure: true, tlsProfile: "advatek" };
        for (const value of [undefined, false, true]) assert(validate("pixlite-controller", "persistentWss", value, device));
        for (const invalid of [{ secure: false }, { tlsProfile: "standard" }, { host: "controller.local" }]) {
            assert(!validate("pixlite-controller", "persistentWss", true, { ...device, ...invalid }));
        }
    });
    it("requires Advatek prerequisites only for that HTTPS profile", function() {
        const node = { secure: true, tlsProfile: "advatek" };
        for (const value of ["AA:BB:CC:DD:EE:FF", "aa-bb-cc-dd-ee-ff"]) assert.equal(validate("pixlite-controller", "expectedMac", value, node), true);
        for (const value of ["", "AA:BB-CC:DD:EE:FF", "not-a-mac"]) assert.equal(validate("pixlite-controller", "expectedMac", value, node), false);
        for (const value of ["C:\\Tools\\openssl.exe", "/usr/bin/openssl", "\\\\server\\share\\openssl.exe"]) assert.equal(validate("pixlite-controller", "opensslPath", value, node), true);
        for (const value of ["", "openssl", ".\\openssl.exe"]) assert.equal(validate("pixlite-controller", "opensslPath", value, node), false);
        for (const config of [{ secure: false, tlsProfile: "advatek" }, { secure: true, tlsProfile: "standard" }]) {
            assert.equal(validate("pixlite-controller", "expectedMac", "", config), true);
            assert.equal(validate("pixlite-controller", "opensslPath", "", config), true);
        }
    });
    it("uses current form values when a profile changes before save", function() {
        const node = { secure: false, tlsProfile: "standard" };
        stack.push(node);
        fields.set("#node-config-input-secure", { value: true, type: "checkbox" });
        fields.set("#node-config-input-tlsProfile", { value: "advatek" });
        assert.equal(validate("pixlite-controller", "expectedMac", "", node), false);
        assert.equal(validate("pixlite-controller", "opensslPath", "", node), false);
        fields.get("#node-config-input-secure").value = false;
        assert.equal(validate("pixlite-controller", "expectedMac", "", node), true);
    });
    it("rejects URLs and paths in host fields and unknown action values", function() {
        for (const host of ["127.0.0.1", "controller.local", "::1", "2001:db8::1", "::ffff:192.0.2.1", "controller.local.", "my_controller"]) assert.equal(validate("pixlite-controller", "host", host), true, host);
        for (const host of ["", "http://controller", "controller/path", "user@controller", " controller", "127.0.0.1:4443", "999.999.999.999", "192.168.1", "192.168.001.1", "12345", "controller..local", "-controller", "controller-", "a".repeat(64) + ".local", "1:2:3:4:5:6:7:8:9", "::ffff:192.0.2.999", "[::1]", "fe80::1%3", "fe80::1%eth0"]) assert.equal(validate("pixlite-controller", "host", host), false, host);
        for (const action of Object.keys(ACTIONS)) assert.equal(validate("pixlite-command", "action", action), true);
        for (const action of ["stop", "reset", "__proto__", ""]) assert.equal(validate("pixlite-command", "action", action), false);
        assert.equal(validate("pixlite-read", "action", "media"), true);
        assert.equal(validate("pixlite-read", "action", "statistics"), true);
        assert.equal(validate("pixlite-read", "action", "capabilities"), true);
        assert.equal(validate("pixlite-read", "action", "unknown"), false);
    });
    it("labels monitoring reads by their selected operation and preserves custom labels", function() {
        const label = node => definitions["pixlite-read"].label.call(node);
        assert.equal(label({ action: "statistics" }), "Read controller statistics");
        assert.equal(label({ action: "capabilities" }), "Read controller capabilities");
        assert.equal(label({ action: "status" }), "Read controller status");
        assert.equal(label({ action: "media" }), "Read scenes and playlists");
        assert.equal(label({ action: "statistics", name: "A4 monitoring" }), "A4 monitoring");
        assert.equal(label({ action: "__proto__" }), "PixLite read");
    });
    it("matches runtime filename boundaries and permits explicitly supplied payload filenames", function() {
        for (const [action, suffix] of [["scene", ".scn"], ["playlist", ".pl"]]) {
            for (const file of ["Welcome" + suffix, " "+suffix, "A".repeat(63 - suffix.length) + suffix,
                "A".repeat(64 - suffix.length) + suffix, "../bad" + suffix, "caf\u00e9" + suffix, "a?" + suffix, "", "missing-extension"]) {
                let accepted = true;
                try { command(action, { file, count: 0, fadeMs: 0 }); } catch { accepted = false; }
                assert.equal(validate("pixlite-command", "file", file, { action }), accepted, file);
            }
        }
        assert.equal(validate("pixlite-command", "file", "", { action: "scene", usePayload: true }), true);
        assert.equal(validate("pixlite-command", "file", "", { action: "pause" }), true);
    });
    it("validates an edited visible name instead of the previous hidden filename", function() {
        const node = { action: "scene", file: "Welcome.scn", _mediaEdit: { action: "scene", name: "Welcome" } };
        stack.push(node);
        fields.set("#pixlite-media-name", { value: "../invalid" });
        assert.equal(validate("pixlite-command", "file", node.file, node), false);
        fields.get("#pixlite-media-name").value = "A".repeat(59);
        assert.equal(validate("pixlite-command", "file", node.file, node), true);
        fields.get("#pixlite-media-name").value += "A";
        assert.equal(validate("pixlite-command", "file", node.file, node), false);
        fields.set("#node-input-action", { value: "playlist" });
        assert.equal(validate("pixlite-command", "file", node.file, node), true);
    });
    it("uses pasted full filenames exactly and preserves literal dotted basenames", function() {
        for (const [action, suffix, other] of [["scene", ".scn", ".pl"], ["playlist", ".pl", ".scn"]]) {
            const node = { action, file: "Old" + suffix, _mediaEdit: { action, name: "Old" } };
            stack.splice(0, stack.length, node);
            fields.set("#node-input-action", { value: action });
            for (const [name, expected] of [["Welcome", "Welcome" + suffix], ["Welcome" + suffix, "Welcome" + suffix], ["Archive" + suffix + suffix, "Archive" + suffix + suffix]]) {
                fields.set("#pixlite-media-name", { value: name });
                assert.equal(validate("pixlite-command", "file", node.file, node), true, name);
                definitions["pixlite-command"].oneditsave.call(node);
                assert.equal(fields.get("#node-input-file").value, expected);
                node._mediaEdit = { action, name: "Old" };
            }
            for (const name of ["   ", "Wrong" + other, "Wrong" + suffix.toUpperCase()]) {
                fields.set("#pixlite-media-name", { value: name });
                assert.equal(validate("pixlite-command", "file", node.file, node), false, name);
            }
            node.file = "Archive" + suffix + suffix;
            node._mediaEdit = { action, name: "Archive" + suffix };
            fields.set("#pixlite-media-name", { value: node._mediaEdit.name });
            fields.set("#node-input-file", { value: node.file });
            definitions["pixlite-command"].oneditsave.call(node);
            assert.equal(fields.get("#node-input-file").value, node.file);
        }
    });
    it("keeps custom names and avoids claiming a fixed file when messages can override it", function() {
        const label = node => definitions["pixlite-command"].label.call(node);
        assert.equal(label({ action: "scene", file: "Welcome.scn" }), "Play a Scene: Welcome");
        assert.equal(label({ action: "playlist", file: "Evening.pl" }), "Play a Playlist: Evening");
        assert.equal(label({ action: "scene", file: "Welcome.scn", usePayload: true }), "Play a Scene");
        assert.equal(label({ action: "pause", name: "My pause" }), "My pause");
        assert.equal(label({ action: "restart" }), "Restart current scene");
        assert.equal(label({ action: "unknown" }), "PixLite control");
        assert.equal(label({ action: "__proto__" }), "PixLite control");
        assert.equal(label({ action: "scene", file: 42 }), "Play a Scene");
    });
    it("keeps other shared-controller users independent of the open command form", function() {
        const scene = { id: "scene", action: "scene", file: "Welcome.scn" };
        const config = { id: "controller", secure: false, tlsProfile: "standard" };
        const pause = { id: "pause", action: "pause", file: "" };
        stack.push(scene, config);
        fields.set("#node-input-action", { value: "scene" });
        fields.set("#node-input-usePayload", { value: false, type: "checkbox" });
        assert.equal(validate("pixlite-command", "file", "", pause), true);
        assert.equal(validate("pixlite-command", "count", "", pause), true);

        stack.splice(0, stack.length, pause, config);
        fields.get("#node-input-action").value = "pause";
        fields.set("#pixlite-media-name", { value: "Valid" });
        const invalid = { ...scene, file: "../invalid.scn", _mediaEdit: { action: "scene", name: "Old" } };
        assert.equal(validate("pixlite-command", "file", invalid.file, invalid), false);
        fields.get("#node-input-usePayload").value = true;
        assert.equal(validate("pixlite-command", "file", "", { ...scene, usePayload: false }), false);
        assert.equal(validate("pixlite-command", "count", -1, scene), false);
    });
    it("uses object identity and retains parent values when a controller tray is nested", function() {
        const scene = { id: "scene", action: "scene", file: "Old.scn", _mediaEdit: { action: "scene", name: "Old" } };
        const config = { id: "controller", secure: false, tlsProfile: "standard" };
        stack.push(scene, config);
        fields.set("#node-input-action", { value: "scene" });
        fields.set("#pixlite-media-name", { value: "../invalid" });
        assert.equal(validate("pixlite-command", "file", scene.file, scene), false);
        assert.equal(validate("pixlite-command", "file", scene.file, { ...scene }), true);

        fields.set("#node-config-input-secure", { value: false, type: "checkbox" });
        fields.set("#node-config-input-tlsProfile", { value: "standard" });
        const otherConfig = { secure: true, tlsProfile: "advatek" };
        assert.equal(validate("pixlite-controller", "expectedMac", "", otherConfig), false);
        assert.equal(validate("pixlite-controller", "opensslPath", "", otherConfig), false);
        assert.equal(validate("pixlite-controller", "expectedMac", "", config), true);
    });
});
