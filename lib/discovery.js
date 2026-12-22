"use strict";

const dgram = require("node:dgram");
const os = require("node:os");
const { isIPv4 } = require("node:net");
const { TextDecoder } = require("node:util");
const { PixLiteError, record } = require("./controls");

// Advatek Lighting ADAR V20211022, sections 3-5.1. Discovery is the only opcode.
const FAMILY = 0x50697833;
const DEVICE_GROUP = "239.255.251.1";
const CLIENT_GROUP = "239.255.251.2";
const PORT = 49151;
const MAGIC = Buffer.from("DiscProt", "ascii");
const MK3_MODEL = /^PixLite [A-Za-z0-9][A-Za-z0-9-]* Mk3$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

function interfaces() {
    return Object.entries(os.networkInterfaces()).flatMap(([name, entries]) => entries
        .filter(entry => entry.family === "IPv4" && !entry.internal && isIPv4(entry.address))
        .map(entry => ({ name, address: entry.address, netmask: entry.netmask })));
}

function ipv4(value) {
    return value.split(".").reduce((number, octet) => (number * 256 + Number(octet)) >>> 0, 0);
}

function sameSubnet(local, remote) {
    if (![local.address, local.netmask, remote.ipAddr, remote.netmask].every(isIPv4)) return false;
    const a = ipv4(local.address), b = ipv4(remote.ipAddr);
    // Both peers must regard the other as local, including asymmetric masks.
    return [local.netmask, remote.netmask].every(value => {
        const mask = ipv4(value), inverse = (~mask) >>> 0;
        return mask !== 0 && (inverse & (inverse + 1)) === 0 && (a & mask) === (b & mask);
    });
}

function request(excluded = []) {
    if (!Array.isArray(excluded) || excluded.length > 50 || excluded.some(mac => typeof mac !== "string" || !/^[\da-f]{12}$/i.test(mac))) {
        throw new PixLiteError("invalid_discovery", "Discovery supports at most 50 excluded MAC addresses");
    }
    const packet = Buffer.alloc(34 + excluded.length * 6);
    MAGIC.copy(packet);
    packet.writeUInt16BE(0x1201, 8);
    packet.writeUInt16BE(0x0101, 10);
    packet.writeUInt32BE(FAMILY, 12);
    packet.writeUInt32BE(0xffffffff, 16); // Any OEM within the PixLite Mk3 family.
    packet.fill(0xff, 26, 32); // Inclusive full MAC range; start is zero.
    packet.writeUInt16BE(excluded.length, 32);
    excluded.forEach((mac, index) => Buffer.from(mac, "hex").copy(packet, 34 + index * 6));
    return packet;
}

function response(packet) {
    if (!Buffer.isBuffer(packet) || packet.length < 14 || packet.length > 8192 || !packet.subarray(0, 8).equals(MAGIC) ||
        packet.readUInt16BE(8) !== 0x2102 || packet.readUInt16BE(10) !== 0x0101) return null;
    try {
        const value = JSON.parse(decoder.decode(packet.subarray(12)));
        if (!record(value)) return null;
        // Normal application replies can report status instead of the legacy recovery flag.
        const recovery = Object.hasOwn(value, "inEmergRecovery") ? value.inEmergRecovery :
            value.status === "Normal" ? false : undefined;
        const text = (key, max = 256) => typeof value[key] === "string" && value[key].length <= max && !/[\x00-\x1f\x7f]/.test(value[key]);
        const uint = (key, max) => Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= max;
        if (value.prodFamily !== FAMILY || !uint("oem", 0xffffffff) || !text("macAddr", 12) || !/^[\da-f]{12}$/i.test(value.macAddr) ||
            !["Static", "DHCP/AutoIP"].includes(value.ipMode) || !["ipAddr", "netmask", "gateway"].every(key => isIPv4(value[key])) ||
            !text("prodName") || !text("prodFamilyName") || !uint("fwCheckBit", 255) ||
            typeof recovery !== "boolean" || !["hasWebIf", "authReqd"].every(key => typeof value[key] === "boolean") ||
            (value.factIpAddr !== undefined && !isIPv4(value.factIpAddr))) return null;
        if (!recovery && (!text("fwVer", 64) || !text("nickname") || !Array.isArray(value.apiVer) || value.apiVer.length > 32 ||
            !value.apiVer.every(version => record(version) && typeof version.maj === "string" && version.maj.length <= 16 &&
                Array.isArray(version.min) && version.min.length === 2 && version.min.every(min => Number.isSafeInteger(min) && min >= 0) && version.min[0] <= version.min[1]))) return null;
        // Copy only the fields needed for selection. Discovery data is unauthenticated.
        return { macAddr: value.macAddr.toUpperCase(), ipAddr: value.ipAddr, netmask: value.netmask,
            prodName: value.prodName, nickname: recovery ? "" : value.nickname,
            fwVer: recovery ? "" : value.fwVer, inEmergRecovery: recovery,
            hasWebIf: value.hasWebIf, apiCompatible: !recovery && value.apiVer.some(version => version.maj === "v1" && version.min[0] <= 9 && version.min[1] >= 9),
            modelSupported: value.prodName.length <= 63 && MK3_MODEL.test(value.prodName) };
    } catch { return null; }
}

function discover(address, options = {}) {
    const local = (options.getInterfaces || interfaces)().find(entry => entry.address === address);
    if (!local) return Promise.reject(new PixLiteError("invalid_interface", "Select a current IPv4 interface on the Node-RED host"));
    const createSocket = options.createSocket || (settings => dgram.createSocket(settings));
    const cycleMs = options.cycleMs ?? 350;
    const maxCycles = options.maxCycles ?? 8;
    const deadlineMs = options.deadlineMs ?? 5000;
    return new Promise((resolve, reject) => {
        const devices = new Map(), addressClaims = new Map(), sockets = [];
        let receiver, sender, cycleTimer, deadline = null, stopped = false, phase = "multicast", cycles = 0, packets = 0, ignored = 0;
        function finish(reason, error) {
            if (stopped) return;
            stopped = true;
            clearTimeout(cycleTimer); clearTimeout(deadline);
            options.signal?.removeEventListener("abort", cancel);
            const result = { interface: local, reason, cycles, packets, ignored,
                devices: [...devices.values()].sort((a, b) => a.macAddr.localeCompare(b.macAddr)) };
            // Wait for socket closure, including partial setup failures.
            Promise.all(sockets.map(socket => new Promise(done => {
                try { socket.close(done); } catch { done(); }
            }))).then(() => error ? reject(error) : resolve(result));
        }
        function cancel() { finish("cancelled"); }
        function fail() { finish("socket_error", new PixLiteError("discovery_failed", "Discovery socket failed; check the selected interface and firewall", "failed")); }
        function receive(packet, peer) {
            if (stopped) return;
            packets++;
            if (packets > 512) return finish("packet_limit");
            const device = response(packet);
            if (!device || !isIPv4(peer.address)) { ignored++; return; }
            device.sourceAddress = peer.address;
            device.foundVia = phase;
            device.sameSubnet = sameSubnet(local, device);
            device.conflict = peer.address !== device.ipAddr;
            device.selectable = device.modelSupported && device.apiCompatible && device.hasWebIf && !device.inEmergRecovery && !device.conflict;
            // Retain every valid claim during this bounded scan. A moving MAC
            // must not hide a conflict from a later reply at its new address.
            const claims = addressClaims.get(device.ipAddr) || new Set();
            claims.add(device.macAddr);
            addressClaims.set(device.ipAddr, claims);
            if (claims.size > 1) {
                device.conflict = true; device.selectable = false;
                for (const mac of claims) {
                    const other = devices.get(mac);
                    if (other) { other.conflict = true; other.selectable = false; }
                }
            }
            const previous = devices.get(device.macAddr);
            if (previous) {
                if (previous.ipAddr !== device.ipAddr || previous.prodName !== device.prodName || previous.netmask !== device.netmask ||
                    previous.apiCompatible !== device.apiCompatible || previous.hasWebIf !== device.hasWebIf || previous.inEmergRecovery !== device.inEmergRecovery || device.conflict) {
                    previous.conflict = true; previous.selectable = false;
                }
                return;
            }
            devices.set(device.macAddr, device);
            if (devices.size === 50) finish("device_limit");
        }
        function cycle() {
            if (stopped) return;
            if (cycles >= maxCycles) return finish("cycle_limit");
            cycles++;
            const count = devices.size;
            try { sender.send(request([...devices.keys()]), PORT, phase === "multicast" ? DEVICE_GROUP : "255.255.255.255", error => {
                if (stopped) return;
                if (error) return fail();
                cycleTimer = setTimeout(() => {
                    if (devices.size === count) {
                        if (phase === "broadcast") return finish("quiet");
                        phase = "broadcast";
                    }
                    cycle();
                }, cycleMs);
            }); } catch { fail(); }
        }
        if (options.signal?.aborted) { finish("cancelled"); return; }
        options.signal?.addEventListener("abort", cancel, { once: true });
        deadline = setTimeout(() => finish("deadline"), deadlineMs);
        try {
            // Receive multicast/broadcast on a wildcard socket. A second socket
            // binds the selected source IP at the same ephemeral port. Multicast
            // egress is selected below; broadcast egress still depends on routing.
            receiver = createSocket({ type: "udp4", reuseAddr: true });
            sockets.push(receiver);
            receiver.on("error", fail); receiver.on("message", receive);
            receiver.bind({ address: "0.0.0.0", port: 0, exclusive: true }, () => {
                if (stopped) return;
                try {
                    receiver.addMembership(CLIENT_GROUP, address);
                    sender = createSocket({ type: "udp4", reuseAddr: true });
                    sockets.push(sender);
                    sender.on("error", fail); sender.on("message", receive);
                    sender.bind({ address, port: receiver.address().port, exclusive: true }, () => {
                        if (stopped) return;
                        try {
                            sender.setMulticastInterface(address); sender.setMulticastTTL(255); sender.setBroadcast(true);
                            cycle();
                        } catch { fail(); }
                    });
                } catch { fail(); }
            });
        } catch { fail(); }
    });
}

module.exports = { interfaces, sameSubnet, request, response, discover };
