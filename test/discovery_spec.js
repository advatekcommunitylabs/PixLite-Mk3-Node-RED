"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const dgram = require("node:dgram");
const root = require("node:path").resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { interfaces, sameSubnet, request, response, discover } = require(root + "/lib/discovery");
const registerAdmin = require(root + "/lib/discovery-admin");
const local = { name: "fixture", address: "127.0.0.1", netmask: "255.0.0.0" };
function fields(overrides = {}) {
    return { prodFamily: 0x50697833, oem: 0, macAddr: "AABBCCDDEE01", ipMode: "Static", ipAddr: "127.0.0.2",
        netmask: "255.0.0.0", gateway: "0.0.0.0", prodName: "PixLite A4-S Mk3", prodFamilyName: "PixLite Mk3",
        fwCheckBit: 0, inEmergRecovery: false, hasWebIf: true, authReqd: false,
        apiVer: [{ maj: "v1", min: [0, 9] }], fwVer: "fixture", nickname: "Mock A4", ...overrides };
}
function packet(value = fields()) {
    return Buffer.concat([Buffer.from("4469736350726f7421020101", "hex"), Buffer.from(JSON.stringify(value))]);
}
function transport(onSend = () => {}) {
    const sockets = [], sent = [];
    class Socket extends EventEmitter {
        bind(options, callback) { this.binding = options; setImmediate(callback); }
        address() { return { port: 53211 }; }
        addMembership(group, address) { this.membership = [group, address]; }
        setMulticastInterface(address) { this.multicastInterface = address; }
        setMulticastTTL(ttl) { this.ttl = ttl; }
        setBroadcast(value) { this.broadcast = value; }
        send(bytes, port, address, callback) {
            sent.push({ bytes, port, address }); callback();
            onSend({ bytes, port, address, sockets, sent });
        }
        close(callback) { this.closed = true; setImmediate(callback); }
    }
    return { sockets, sent, options: { getInterfaces: () => [local], cycleMs: 5, deadlineMs: 500,
        createSocket: () => { const socket = new Socket(); sockets.push(socket); return socket; } } };
}
function reply(socket, overrides) {
    const value = fields(overrides);
    socket.emit("message", packet(value), { address: value.ipAddr, port: 49151 });
}

describe("ADAR discovery codec", function() {
    it("encodes only the exact discovery opcode, version, filters and full inclusive MAC range", function() {
        assert.equal(request().toString("hex"), "4469736350726f741201010150697833ffffffff000000000000ffffffffffff0000");
        const bytes = request(["aabbccddee01"]);
        assert.equal(bytes.length, 40); assert.equal(bytes.readUInt16BE(32), 1);
        assert.equal(bytes.subarray(34).toString("hex"), "aabbccddee01");
    });
    it("never silently truncates the exclusion list or encodes invalid MACs", function() {
        assert.equal(request(Array(50).fill("AABBCCDDEE01")).length, 334);
        for (const value of [Array(51).fill("AABBCCDDEE01"), ["AA:BB:CC:DD:EE:01"], [12], null]) assert.throws(() => request(value));
    });
    it("recognises Mk3 family models without a fixed port-count model list", function() {
        // X32-S is a fictional future-model fixture, not a product claim.
        for (const model of ["PixLite A4-S Mk3", "PixLite E4-S Mk3", "PixLite E16-S Mk3", "PixLite T8-S Mk3", "PixLite T16X-S Mk3", "PixLite X32-S Mk3"]) {
            const device = response(packet(fields({ prodName: model, unrelatedSecret: "never copy" })));
            assert.equal(device.prodName, model); assert.equal(device.apiCompatible, true);
            assert.equal(device.modelSupported, true); assert.equal(device.unrelatedSecret, undefined);
        }
    });
    it("recognises recovery without requiring absent normal-mode fields, but cannot select it", function() {
        const value = fields({ inEmergRecovery: true }); delete value.apiVer; delete value.fwVer; delete value.nickname;
        const device = response(packet(value));
        assert.equal(device.inEmergRecovery, true); assert.equal(device.apiCompatible, false);
    });
    it("recognises a normal application that reports status without a recovery flag", function() {
        const value = fields({ status: "Normal", inEmergRecovery: undefined, fwVer: "4.0.0", apiVer: [{ maj: "v1", min: [0, 10] }] });
        const device = response(packet(value));
        assert.equal(device.inEmergRecovery, false);
        assert.equal(device.apiCompatible, true);
        assert.equal(response(packet({ ...value, apiVer: [{ maj: "v1", min: [10, 10] }] })).apiCompatible, false);
        assert.equal(response(packet({ ...value, apiVer: undefined })), null);
    });
    it("keeps ambiguous status and malformed or active recovery flags from normal selection", function() {
        for (const status of [undefined, "Testing", "Error", "Recovery", "normal", null]) {
            assert.equal(response(packet(fields({ status, inEmergRecovery: undefined }))), null);
        }
        for (const inEmergRecovery of [null, 0, "false"]) {
            assert.equal(response(packet(fields({ status: "Normal", inEmergRecovery }))), null);
        }
        const recovery = response(packet(fields({ status: "Normal", inEmergRecovery: true, apiVer: undefined })));
        assert.equal(recovery.inEmergRecovery, true);
        assert.equal(recovery.apiCompatible, false);
    });
    it("does not confuse management authentication with operator capability", function() {
        assert.equal(response(packet(fields({ authReqd: true }))).apiCompatible, true);
    });
    it("marks other product names and unsupported API ranges unselectable", function() {
        assert.equal(response(packet(fields({ prodName: "Future Mk3" }))).modelSupported, false);
        assert.equal(response(packet(fields({ prodName: "PixLite " + "X".repeat(60) + " Mk3" }))).modelSupported, false);
        assert.equal(response(packet(fields({ apiVer: [{ maj: "v1", min: [0, 8] }] }))).apiCompatible, false);
    });
    it("rejects truncated, wrong-magic, wrong-version, wrong-opcode, invalid UTF8 and oversized frames", function() {
        const original = packet();
        for (const offset of [0, 8, 10]) {
            const invalid = Buffer.from(original); invalid[offset] ^= 255;
            assert.equal(response(invalid), null);
        }
        for (const invalid of [Buffer.alloc(11), Buffer.concat([original.subarray(0, 12), Buffer.from([0xff])]), Buffer.alloc(8193), original.subarray(0, -1)]) assert.equal(response(invalid), null);
    });
    it("rejects malformed discovery fields without throwing or retaining raw text", function() {
        for (const override of [{ prodFamily: 1 }, { macAddr: "AA:BB:CC:DD:EE:01" }, { ipAddr: "256.1.1.1" }, { gateway: "host" },
            { oem: -1 }, { fwCheckBit: 256 }, { hasWebIf: 1 }, { ipMode: "unknown" }, { apiVer: [{ maj: "v1", min: [9, 0] }] },
            { nickname: "line\nbreak" }, { fwVer: null }, { factIpAddr: "bad" }, { prodName: "x".repeat(257) }]) assert.equal(response(packet(fields(override))), null);
        for (const value of [null, [], "text", 4]) assert.equal(response(packet(value)), null);
    });
    it("checks both peers' subnet masks and rejects noncontiguous/zero masks", function() {
        const host = { address: "192.0.2.10", netmask: "255.255.255.0" };
        assert.equal(sameSubnet(host, { ipAddr: "192.0.2.20", netmask: "255.255.255.0" }), true);
        assert.equal(sameSubnet(host, { ipAddr: "192.0.3.20", netmask: "255.255.0.0" }), false);
        assert.equal(sameSubnet({ ...host, netmask: "255.255.0.0" }, { ipAddr: "192.0.3.20", netmask: "255.255.255.0" }), false);
        for (const mask of ["0.0.0.0", "255.0.255.0", "invalid"]) assert.equal(sameSubnet(host, { ipAddr: "192.0.2.20", netmask: mask }), false);
    });
    it("lists only external IPv4 interfaces", function() {
        for (const entry of interfaces()) { assert.notEqual(entry.address, "127.0.0.1"); assert.equal(typeof entry.name, "string"); }
    });
});

describe("Bounded ADAR scan", function() {
    it("uses multicast then limited broadcast, excluding all known devices each cycle", async function() {
        const mock = transport(({ address, sockets, bytes }) => {
            const exclusions = bytes.subarray(34).toString("hex");
            if (!exclusions.includes("aabbccddee01")) reply(sockets[0]);
            if (address === "255.255.255.255" && !exclusions.includes("aabbccddee02")) reply(sockets[0], { macAddr: "AABBCCDDEE02", ipAddr: "127.0.0.3", prodName: "PixLite E16-S Mk3" });
        });
        const result = await discover(local.address, mock.options);
        assert.equal(result.reason, "quiet"); assert.equal(result.devices.length, 2);
        assert.deepEqual(mock.sent.map(entry => [entry.address, entry.bytes.readUInt16BE(32)]),
            [["239.255.251.1", 0], ["239.255.251.1", 1], ["255.255.255.255", 1], ["255.255.255.255", 2]]);
        assert.deepEqual(result.devices.map(device => device.foundVia), ["multicast", "broadcast"]);
        assert(mock.sent.every(entry => entry.port === 49151 && entry.bytes.readUInt16BE(8) === 0x1201));
        assert.deepEqual(mock.sockets[0].membership, ["239.255.251.2", local.address]);
        assert.equal(mock.sockets[0].binding.address, "0.0.0.0"); assert.equal(mock.sockets[0].binding.port, 0);
        assert.equal(mock.sockets[1].binding.address, local.address); assert.equal(mock.sockets[1].binding.port, 53211);
        assert.equal(mock.sockets[1].ttl, 255); assert.equal(mock.sockets[1].multicastInterface, local.address);
        assert(mock.sockets.every(socket => socket.closed));
    });
    it("deduplicates repeated packets without keeping the scan alive", async function() {
        const mock = transport(({ sockets }) => { reply(sockets[0]); reply(sockets[1]); });
        const result = await discover(local.address, mock.options);
        assert.equal(result.devices.length, 1); assert.equal(result.cycles, 3); assert.equal(result.reason, "quiet");
        assert.equal(result.devices[0].conflict, false); assert.equal(result.devices[0].selectable, true);
    });
    it("disables selection for changed identities, shared IPs and source/payload address mismatches", async function() {
        const mock = transport(({ sockets }) => {
            reply(sockets[0]); reply(sockets[0], { macAddr: "AABBCCDDEE02" });
            reply(sockets[0], { ipAddr: "127.0.0.4" });
            sockets[0].emit("message", packet(fields({ macAddr: "AABBCCDDEE03" })), { address: "127.0.0.99" });
        });
        const result = await discover(local.address, mock.options);
        assert.equal(result.devices.length, 3); assert(result.devices.every(device => device.conflict && !device.selectable));
    });
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
        it(`keeps every claimed IP conflicted after a MAC changes address, arrival order ${order.join(",")}`, async function() {
            const reports = [
                { macAddr: "AABBCCDDEE01", ipAddr: "127.0.0.2" },
                { macAddr: "AABBCCDDEE02", ipAddr: "127.0.0.3" },
                { macAddr: "AABBCCDDEE01", ipAddr: "127.0.0.3" }
            ];
            const mock = transport(({ sockets, sent }) => {
                if (sent.length !== 1) return;
                for (const index of order) reply(sockets[0], reports[index]);
                reply(sockets[0], { macAddr: "AABBCCDDEE03", ipAddr: "127.0.0.4" });
            });
            const result = await discover(local.address, mock.options);
            assert.equal(result.reason, "quiet");
            assert.equal(result.devices.length, 3);
            for (const mac of ["AABBCCDDEE01", "AABBCCDDEE02"]) {
                const device = result.devices.find(entry => entry.macAddr === mac);
                assert.equal(device.conflict, true, mac);
                assert.equal(device.selectable, false, mac);
            }
            const healthy = result.devices.find(entry => entry.macAddr === "AABBCCDDEE03");
            assert.equal(healthy.conflict, false);
            assert.equal(healthy.selectable, true);
        });
    }
    it("keeps recovery/unsupported/no-web devices unselectable", async function() {
        const mock = transport(({ sockets }) => {
            reply(sockets[0], { inEmergRecovery: true });
            reply(sockets[0], { macAddr: "AABBCCDDEE02", ipAddr: "127.0.0.3", hasWebIf: false });
            reply(sockets[0], { macAddr: "AABBCCDDEE03", ipAddr: "127.0.0.4", prodName: "Future Mk3" });
        });
        assert((await discover(local.address, mock.options)).devices.every(device => !device.selectable));
    });
    it("stops at 50 devices before exceeding the protocol's exclusion capacity", async function() {
        const mock = transport(({ sockets }) => {
            for (let n = 1; n <= 51; n++) reply(sockets[0], { macAddr: n.toString(16).padStart(12, "0"), ipAddr: "127.0.0." + n });
        });
        const result = await discover(local.address, mock.options);
        assert.equal(result.reason, "device_limit"); assert.equal(result.devices.length, 50); assert.equal(mock.sent.length, 1);
    });
    it("bounds malformed packet floods and never sends network-change or firmware opcodes", async function() {
        const mock = transport(({ sockets }) => { for (let n = 0; n < 600; n++) sockets[0].emit("message", Buffer.alloc(0), {}); });
        const result = await discover(local.address, mock.options);
        assert.equal(result.reason, "packet_limit"); assert.equal(result.ignored, 512); assert.equal(mock.sent.length, 1);
    });
    it("bounds new-device cycles and total elapsed time with partial-result reasons", async function() {
        const mock = transport(({ sockets, sent }) => reply(sockets[0], { macAddr: sent.length.toString(16).padStart(12, "0") }));
        assert.equal((await discover(local.address, { ...mock.options, maxCycles: 2 })).reason, "cycle_limit");
        const silent = transport();
        assert.equal((await discover(local.address, { ...silent.options, cycleMs: 100, deadlineMs: 10 })).reason, "deadline");
        assert(silent.sockets.every(socket => socket.closed));
    });
    it("cancels before setup or during a scan and closes every socket", async function() {
        const abort = new AbortController(), mock = transport(); abort.abort();
        assert.equal((await discover(local.address, { ...mock.options, signal: abort.signal })).reason, "cancelled");
        assert.equal(mock.sockets.length, 0);
        const active = new AbortController(), running = transport(() => active.abort());
        assert.equal((await discover(local.address, { ...running.options, signal: active.signal })).reason, "cancelled");
        assert(running.sockets.every(socket => socket.closed));
    });
    it("rejects stale/nonlocal interfaces before creating a socket", async function() {
        const mock = transport();
        await assert.rejects(discover("192.0.2.1", mock.options), { code: "invalid_interface" });
        assert.equal(mock.sockets.length, 0);
    });
    it("closes partial socket setup and suppresses native error text", async function() {
        const mock = transport();
        const create = mock.options.createSocket;
        mock.options.createSocket = () => { const socket = create(); socket.addMembership = () => { throw new Error("sensitive details"); }; return socket; };
        await assert.rejects(discover(local.address, mock.options), error => error.code === "discovery_failed" && !error.message.includes("sensitive"));
        assert(mock.sockets.every(socket => socket.closed));
    });
    it("handles a later synchronous send failure without an uncaught timer exception", async function() {
        const mock = transport(({ sockets }) => { sockets[1].send = () => { throw new Error("native send failure"); }; });
        await assert.rejects(discover(local.address, mock.options), { code: "discovery_failed" });
        assert(mock.sockets.every(socket => socket.closed));
    });
    it("receives real loopback UDP replies with the selected source IP and shared ephemeral port", async function() {
        const fixture = dgram.createSocket("udp4");
        await new Promise(resolve => fixture.bind(0, "127.0.0.1", resolve));
        const seen = [];
        fixture.on("message", (bytes, peer) => { seen.push(peer); fixture.send(packet(fields({ ipAddr: "127.0.0.1" })), peer.port, peer.address); });
        try {
            const result = await discover(local.address, { getInterfaces: () => [local], cycleMs: 15,
                createSocket: settings => {
                    const socket = dgram.createSocket(settings), send = socket.send.bind(socket);
                    socket.addMembership = () => {}; socket.setMulticastInterface = () => {}; socket.setMulticastTTL = () => {};
                    socket.send = (bytes, port, address, callback) => send(bytes, fixture.address().port, "127.0.0.1", callback);
                    return socket;
                } });
            assert.equal(result.reason, "quiet"); assert.equal(result.devices.length, 1);
            assert(seen.every(peer => peer.address === local.address && peer.port === seen[0].port));
            assert.notEqual(seen[0].port, 49151);
        } finally { await new Promise(resolve => fixture.close(resolve)); }
    });
});

describe("Discovery admin boundary", function() {
    function admin(implementation) {
        const routes = {}, permissions = [];
        registerAdmin({ httpAdmin: { get: (path, auth, handler) => { routes[path] = { auth, handler }; }, post: (path, auth, handler) => { routes[path] = { auth, handler }; } },
            auth: { needsPermission: permission => { permissions.push(permission); return "protected"; } } }, implementation);
        function res() {
            const value = new EventEmitter(); value.statusCode = 200;
            value.status = code => { value.statusCode = code; return value; }; value.json = body => { value.body = body; return value; };
            value.set = () => value;
            return value;
        }
        return { routes, permissions, res };
    }
    it("requires editor write permission and makes no discovery request on registration/interface listing", function() {
        let scans = 0;
        const api = admin({ interfaces: () => [local], discover: () => { scans++; } });
        assert.deepEqual(api.permissions, ["flows.write", "flows.write"]);
        const res = api.res(); api.routes["/pixlite-mk3/interfaces"].handler({}, res);
        assert.deepEqual(res.body, [local]); assert.equal(scans, 0);
    });
    it("rejects extra operation/destination fields before calling discovery", async function() {
        let scans = 0;
        const api = admin({ discover: () => { scans++; } }), res = api.res();
        await api.routes["/pixlite-mk3/discover"].handler({ body: { address: local.address, operation: "setIP" } }, res);
        assert.equal(res.statusCode, 400); assert.equal(scans, 0);
    });
    it("rejects concurrent scans and aborts on browser disconnect", async function() {
        let signal, complete;
        const api = admin({ discover: (address, options) => { signal = options.signal; return new Promise(resolve => { complete = resolve; }); } });
        const res = api.res(), handler = api.routes["/pixlite-mk3/discover"].handler;
        const pending = handler({ body: { address: local.address } }, res);
        const busy = api.res(); await handler({ body: { address: local.address } }, busy);
        assert.equal(busy.statusCode, 409); res.destroyed = true; res.emit("close"); assert.equal(signal.aborted, true);
        complete({ reason: "cancelled", devices: [] }); await pending;
        assert.equal(res.body, undefined); assert.equal(res.listenerCount("close"), 0);
    });
    it("returns safe failures and releases the busy guard", async function() {
        let scans = 0;
        const api = admin({ discover: async () => { scans++; throw new Error("private native error"); } });
        for (let n = 0; n < 2; n++) {
            const res = api.res(); await api.routes["/pixlite-mk3/discover"].handler({ body: { address: local.address } }, res);
            assert.equal(res.statusCode, 503); assert(!JSON.stringify(res.body).includes("private"));
        }
        assert.equal(scans, 2);
    });
});
