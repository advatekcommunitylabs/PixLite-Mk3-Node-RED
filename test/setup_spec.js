"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Run the shipped editor callbacks with deterministic DOM/AJAX doubles. No
// transport is available: setup may list interfaces, but only a click may scan.
function editor(options = {}) {
    const fields = new Map(), definitions = {}, requests = [], registry = new Map(), stack = [];
    const links = [], events = {};
    class Field {
        constructor() { this.value = ""; this.props = {}; this.events = new Map(); this.children = []; this.length = 1; this.content = ""; }
        val(value) { if (!arguments.length) return this.value; this.value = String(value); return this; }
        prop(name, value) { if (arguments.length === 1) return this.props[name]; this.props[name] = value; return this; }
        on(names, fn) { for (const name of names.split(" ")) this.events.set(name, [...(this.events.get(name) || []), fn]); return this; }
        trigger(name) { for (const fn of this.events.get(name) || []) fn.call(this, { preventDefault() {} }); return this; }
        toggle(value) { this.visible = value; return this; }
        text(value) { this.content = String(value); return this; }
        empty() { this.children = []; this.value = null; return this; }
        appendTo(parent) { parent.children.push(this); if (parent.children.length === 1) parent.value = this.value; return this; }
        attr() { return this; }
        toggleClass() { return this; }
    }
    function $(selector) {
        if (selector instanceof Field) return selector;
        if (selector === "<option>") return new Field();
        if (!fields.has(selector)) fields.set(selector, new Field());
        return fields.get(selector);
    }
    function request(settings) {
        const callbacks = { done: [], fail: [], always: [] };
        const deferred = { settings, aborted: false,
            resolve(value) { callbacks.done.forEach(fn => fn(value)); callbacks.always.forEach(fn => fn()); },
            reject(status) { callbacks.fail.forEach(fn => fn({ status }, "error")); callbacks.always.forEach(fn => fn()); },
            abort() { this.aborted = true; callbacks.fail.forEach(fn => fn({}, "abort")); callbacks.always.forEach(fn => fn()); }
        };
        for (const method of ["done", "fail", "always"]) deferred[method] = fn => { callbacks[method].push(fn); return deferred; };
        requests.push(deferred); return deferred;
    }
    $.getJSON = url => request({ url, method: "GET" });
    $.ajax = request;
    const html = fs.readFileSync(process.env.PIXLITE_TEST_EDITOR || path.resolve(__dirname, "../nodes/pixlite.html"), "utf8");
    vm.runInNewContext(html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1], {
        URL,
        RED: { events: { on: (name, callback) => { events[name] = callback; } },
            nodes: { registerType: (name, definition) => { definitions[name] = definition; }, node: id => registry.get(id),
                eachLink: callback => links.forEach(callback) },
            editor: { getEditStack: () => [...stack] } }, $
    });
    if (options.blank) return { $, definitions, requests, registry, stack, links, events };
    const definition = definitions["pixlite-controller"];
    const node = { id: "fixture-controller", ...Object.fromEntries(Object.entries(definition.defaults).map(([key, spec]) => [key, spec.value])), ...options.node };
    for (const [key, value] of Object.entries(node)) {
        const input = $("#node-config-input-" + key); input.val(value);
        if (key === "secure") input.prop("checked", value);
    }
    if (!options.newNode) registry.set(node.id, node);
    stack.push(node); definition.oneditprepare.call(node);
    return { $, node, requests, stack, definition, html,
        interfaces(entries = [{ name: "mock", address: "192.0.2.1", netmask: "255.255.255.0" }]) { requests[0].resolve(entries); },
        host(value) { $("#node-config-input-host").val(value).trigger("input"); },
        identify() { $("#pixlite-identify").trigger("click"); return requests.at(-1); },
        scan() { $("#pixlite-discover").trigger("click"); return requests.at(-1); },
        mac() { return $("#node-config-input-expectedMac").val(); }
    };
}
const device = (overrides = {}) => ({ ipAddr: "192.0.2.84", macAddr: "AABBCCDDEE01", prodName: "PixLite A4-S Mk3", nickname: "Mock A4", sameSubnet: true, selectable: true, ...overrides });
const complete = devices => ({ reason: "quiet", devices });

describe("Automatic device setup in the editor", function() {
    it("offers no editable MAC field and does not scan on opening", function() {
        const e = editor({ newNode: true }); e.interfaces();
        assert.match(e.html, /id="node-config-input-expectedMac" type="hidden"/);
        assert(!/id="node-config-input-expectedMac" type="text"/.test(e.html));
        assert.equal(e.requests.length, 1); assert.equal(e.requests[0].settings.method, "GET");
        assert.equal(e.mac(), "");
    });
    it("gives only genuinely new configurations Advatek HTTPS defaults", function() {
        const fresh = editor({ newNode: true });
        assert.equal(fresh.$("#node-config-input-tlsProfile").val(), "advatek");
        assert.equal(fresh.$("#node-config-input-secure").prop("checked"), true);
        assert.equal(fresh.$("#node-config-input-port").val(), "4443");
        assert.equal(fresh.$("#node-config-input-timeoutMs").val(), "7000");
        const imported = editor({ node: { secure: false, port: 60201, timeoutMs: 3000 } });
        assert.equal(imported.$("#node-config-input-tlsProfile").val(), "standard");
        assert.equal(imported.$("#node-config-input-secure").prop("checked"), false);
        assert.equal(imported.$("#node-config-input-port").val(), "60201");
        assert.equal(imported.$("#node-config-input-timeoutMs").val(), "3000");
    });
    it("shows the separate upload credential only for HTTPS configurations that allow uploads", function() {
        const e = editor({ newNode: true });
        assert.equal(e.definition.defaults.allowUpload.value, false);
        assert.equal(e.definition.credentials.uploadPassword.type, "password");
        assert.equal(e.$(".pixlite-upload-password").visible, false);
        e.$("#node-config-input-allowUpload").prop("checked", true).trigger("change");
        assert.equal(e.$(".pixlite-upload-password").visible, true);
        e.$("#node-config-input-secure").prop("checked", false).trigger("change");
        assert.equal(e.$(".pixlite-upload-password").visible, false);
        assert.equal(e.requests.length, 1);
    });
    it("identifies an IP with one explicit scan and applies defaults without changing credentials or CA", function() {
        const e = editor({ node: { host: "192.0.2.84", secure: false, port: 80, ca: "existing-ca", timeoutMs: 3000 } }); e.interfaces();
        e.$("#node-config-input-password").val("fixture-password");
        const r = e.identify();
        assert.equal(e.requests.length, 2); assert.equal(r.settings.method, "POST");
        assert.deepEqual(JSON.parse(r.settings.data), { address: "192.0.2.1" });
        r.resolve(complete([device()]));
        assert.equal(e.mac(), "AA:BB:CC:DD:EE:01");
        assert.equal(e.$("#node-config-input-tlsProfile").val(), "advatek");
        assert.equal(e.$("#node-config-input-secure").prop("checked"), true);
        assert.equal(e.$("#node-config-input-port").val(), "4443");
        assert.equal(e.$("#node-config-input-timeoutMs").val(), "7000");
        assert.equal(e.$("#node-config-input-password").val(), "fixture-password");
        assert.equal(e.$("#node-config-input-ca").val(), "existing-ca");
        assert.equal(e.node.expectedMac, "");
        assert.equal(e.$("#pixlite-use-device").prop("disabled"), true);
        assert.match(e.$("#pixlite-identity").content, /Verified on the first request/);
    });
    it("applies the same defaults when selecting a discovered device", function() {
        const e = editor({ node: { timeoutMs: 15000 } }); e.interfaces();
        e.scan().resolve(complete([device()]));
        e.$("#pixlite-devices").val(0).trigger("change"); e.$("#pixlite-use-device").trigger("click");
        assert.equal(e.$("#node-config-input-host").val(), "192.0.2.84");
        assert.equal(e.mac(), "AA:BB:CC:DD:EE:01");
        assert.equal(e.$("#node-config-input-tlsProfile").val(), "advatek");
        assert.equal(e.$("#node-config-input-timeoutMs").val(), "15000");
    });
    it("preserves unusual imported ports until the user changes HTTPS", function() {
        for (const [secure, port] of [[true, 80], [false, 4443]]) {
            const e = editor({ node: { secure, port } });
            assert.equal(e.$("#node-config-input-port").val(), String(port));
            // Node-RED triggers every field's change after oneditprepare.
            e.$("#node-config-input-secure").trigger("change");
            e.$("#node-config-input-tlsProfile").trigger("change");
            assert.equal(e.$("#node-config-input-port").val(), String(port));
            e.$("#node-config-input-secure").prop("checked", !secure).trigger("change");
            e.$("#node-config-input-secure").prop("checked", secure).trigger("change");
            assert.equal(e.$("#node-config-input-port").val(), secure ? "4443" : "80");
        }
    });
    it("cannot scan or apply retained devices from a closed editor", function() {
        const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces();
        e.scan().resolve(complete([device()]));
        e.$("#pixlite-devices").val(0).trigger("change");
        e.definition.oneditcancel.call(e.node);
        e.$("#pixlite-use-device").trigger("click"); e.identify(); e.scan();
        assert.equal(e.mac(), ""); assert.equal(e.requests.length, 2);
    });
    for (const reason of ["deadline", "cycle_limit", "device_limit", "packet_limit", "cancelled"]) {
        it("refuses partial " + reason + " scans in both setup paths", function() {
            for (const identify of [true, false]) {
                const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces();
                const r = identify ? e.identify() : e.scan(); r.resolve({ reason, devices: [device()] });
                if (!identify) { e.$("#pixlite-devices").val(0).trigger("change"); e.$("#pixlite-use-device").trigger("click"); }
                assert.equal(e.mac(), "");
                if (!identify) {
                    assert.match(e.$("#pixlite-devices").children[1].content, /scan incomplete, try again/);
                    assert.doesNotMatch(e.$("#pixlite-devices").children[1].content, /unsupported/);
                    assert.equal(e.$("#pixlite-use-device").prop("disabled"), true);
                }
            }
        });
    }
    for (const [name, devices] of [
        ["missing", []], ["different address", [device({ ipAddr: "192.0.2.85" })]],
        ["conflict", [device({ selectable: false, conflict: true })]],
        ["duplicate IP", [device(), device({ macAddr: "AABBCCDDEE02" })]],
        ["unsupported", [device({ selectable: false })]],
        ["different subnet", [device({ sameSubnet: false })]],
        ["malformed MAC", [device({ macAddr: "invalid" })]]
    ]) it("does not bind " + name + " IP lookup results", function() {
        const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces(); e.identify().resolve(complete(devices)); assert.equal(e.mac(), "");
    });
    it("invalidates a stored identity on host edits without mutating saved node data", function() {
        const e = editor({ node: { host: "192.0.2.84", expectedMac: "AA:BB:CC:DD:EE:01" } }); e.interfaces();
        e.host("192.0.2.85"); assert.equal(e.mac(), ""); assert.equal(e.node.expectedMac, "AA:BB:CC:DD:EE:01");
        e.host("192.0.2.84"); assert.equal(e.mac(), "");
    });
    it("ignores a late lookup reply after the IP changes", function() {
        const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces(); const r = e.identify();
        e.host("192.0.2.85"); assert(r.aborted); r.resolve(complete([device()]));
        assert.equal(e.mac(), ""); assert.equal(e.$("#node-config-input-host").val(), "192.0.2.85");
        assert.match(e.$("#pixlite-discovery-status").content, /cancelled because the address changed/);
        assert.equal(e.$("#pixlite-identify").prop("disabled"), false);
    });
    it("ignores late replies and releases controls after changing interface", function() {
        const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces(); const r = e.identify();
        e.$("#pixlite-interface").val("192.0.2.2").trigger("change"); r.resolve(complete([device()]));
        assert(r.aborted); assert.equal(e.mac(), ""); assert.equal(e.$("#pixlite-identify").prop("disabled"), false);
        assert.match(e.$("#pixlite-discovery-status").content, /cancelled because the interface changed/);
    });
    it("aborts and ignores completion on save or cancel", function() {
        for (const callback of ["oneditsave", "oneditcancel"]) {
            const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces(); const r = e.identify();
            e.definition[callback].call(e.node); r.resolve(complete([device()]));
            assert(r.aborted); assert.equal(e.mac(), ""); assert.equal(e.node._stopDiscovery, undefined);
        }
    });
    it("ignores a response for another editor object with the same ID", function() {
        const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces(); const r = e.identify();
        e.stack.splice(0, 1, { ...e.node }); r.resolve(complete([device()])); assert.equal(e.mac(), "");
    });
    it("keeps a lookup disabled for invalid IPv4 or hostnames", function() {
        const e = editor(); e.interfaces();
        for (const host of ["controller.local", "http://192.0.2.84", "192.000.2.84", "256.0.0.1", "::1", ""]) {
            e.host(host); e.identify(); assert.equal(e.requests.length, 1, host);
        }
    });
    it("suggests the unique most-specific subnet and leaves equal-prefix ambiguity to the user", function() {
        const e = editor({ node: { host: "192.0.2.84" } });
        const entries = [{ name: "wide", address: "192.0.0.1", netmask: "255.255.0.0" }, { name: "specific", address: "192.0.2.1", netmask: "255.255.255.0" }];
        e.interfaces(entries); assert.equal(e.$("#pixlite-interface").val(), "192.0.2.1");
        const ambiguous = editor({ node: { host: "192.0.2.84" } }); ambiguous.interfaces([...entries, { ...entries[1], address: "192.0.2.2" }]);
        assert.equal(ambiguous.$("#pixlite-interface").val(), ""); assert.equal(ambiguous.$("#pixlite-identify").prop("disabled"), true);
    });
    it("keeps a deliberate interface selection and rejects malformed or default masks", function() {
        const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces([{ name: "bad", address: "192.0.2.1", netmask: "255.0.255.0" }, { name: "default", address: "192.0.2.2", netmask: "0.0.0.0" }]);
        assert.equal(e.$("#pixlite-interface").val(), "");
        e.$("#pixlite-interface").val("192.0.2.1").trigger("change"); e.host("192.0.2.85"); assert.equal(e.$("#pixlite-interface").val(), "192.0.2.1");
    });
    it("does not start an overlapping scan and recovers from discovery errors", function() {
        const e = editor({ node: { host: "192.0.2.84" } }); e.interfaces(); const r = e.identify(); e.scan(); assert.equal(e.requests.length, 2);
        r.reject(409); assert.equal(e.$("#pixlite-identify").prop("disabled"), false); assert.match(e.$("#pixlite-discovery-status").content, /Another scan/);
        e.identify(); assert.equal(e.requests.length, 3);
    });
});

describe("Device choices in the existing block settings", function() {
    function open(e, node) {
        for (const [key, spec] of Object.entries(e.definitions[node.type].defaults)) {
            e.$("#node-input-" + key).val(node[key] ?? spec.value);
        }
        e.stack.push(node);
        e.definitions[node.type].oneditprepare.call(node);
    }
    const detected = { model: "PixLite A4-S Mk3", observedAt: "2026-12-12T13:00:00Z",
        readings: { temperature: {}, outputCurrent: { indices: [1, 3] }, signalTimedOut: { protocols: ["sACN"] } },
        universes: { sACN: [42, 99], artNet: [] } };
    function click(e) {
        e.$("#pixlite-refresh-options").trigger("click");
        return e.requests.at(-1);
    }
    it("uses the directly wired collector, preserves existing selections and applies a choice only on selection", () => {
        const e = editor({ blank: true }), node = { type: "pixlite-value", metric: "outputCurrent", index: 2 };
        e.registry.set("controller", { id: "controller", type: "pixlite-controller", name: "Rack A" });
        e.links.push({ target: node, sourcePort: 0, source: { type: "pixlite-statistics", controller: "controller" } });
        open(e, node);
        assert.equal(e.requests.length, 0);
        assert.equal(e.$("#pixlite-options-source").content, "Options from Rack A");
        const request = click(e);
        assert.deepEqual(JSON.parse(request.settings.data), { controllerId: "controller", kind: "readings" });
        request.resolve(detected);
        assert.equal(e.$("#node-input-index").val(), "2");
        assert.deepEqual(e.$("#pixlite-detected-index").children.map(item => item.value), ["", "1", "3"]);
        e.$("#pixlite-detected-index").val(3).trigger("change");
        assert.equal(e.$("#node-input-index").val(), "3");
        e.$("#node-input-metric").val("signalTimedOut").trigger("change");
        assert.deepEqual(e.$("#pixlite-detected-universe").children.map(item => item.value), ["", "42", "99"]);
        e.$("#pixlite-detected-universe").val(99).trigger("change");
        assert.equal(e.$("#node-input-universe").val(), "99");
    });
    it("requires an explicit source for ambiguous wiring and ignores late results after a device change", () => {
        const e = editor({ blank: true }), node = { type: "pixlite-value", metric: "temperature" };
        for (const id of ["one", "two"]) {
            e.registry.set(id, { id, type: "pixlite-controller", name: id });
            e.links.push({ target: node, sourcePort: 0, source: { type: "pixlite-statistics", controller: id } });
        }
        open(e, node); click(e);
        assert.equal(e.requests.length, 0);
        e.$("#node-input-optionsController").val("one").trigger("change");
        const old = click(e);
        e.$("#node-input-optionsController").val("two").trigger("change");
        assert(old.aborted);
        old.resolve(detected);
        assert.equal(e.$(".pixlite-show-all-readings").visible, false);
        click(e).resolve(detected);
        assert.equal(e.$(".pixlite-show-all-readings").visible, true);
        click(e).reject(502);
        assert.match(e.$("#pixlite-options-status").content, /Last checked/);
        assert.equal(e.$("#node-input-metric").val(), "temperature");
    });
    it("shows transfer names without extensions and assigns the exact filename only after a choice", () => {
        const e = editor({ blank: true }), node = { type: "pixlite-transfer", action: "download", controller: "one", file: "Saved.scn" };
        e.registry.set("one", { id: "one", type: "pixlite-controller" });
        open(e, node);
        click(e).resolve({ ...detected, files: ["Show.pl", "Cue.scn"], storage: { state: "ready", freeBytes: 1048576 } });
        assert.equal(e.$("#node-input-file").val(), "Saved.scn");
        assert.deepEqual(e.$("#pixlite-detected-media").children.slice(1).map(item => item.content), ["Show (Playlist)", "Cue (Scene)"]);
        assert.match(e.$("#pixlite-storage-detail").content, /1 MiB/);
        click(e).resolve({ ...detected, files: ["Show.pl", "Cue.scn"], storage: { state: "ready", freeBytes: 200 } });
        assert.match(e.$("#pixlite-storage-detail").content, /200 bytes/);
        e.$("#pixlite-detected-media").val("Cue.scn").trigger("change");
        assert.equal(e.$("#node-input-file").val(), "Cue.scn");
        const pending = click(e);
        e.definitions[node.type].oneditcancel.call(node);
        assert(pending.aborted);
    });
});
