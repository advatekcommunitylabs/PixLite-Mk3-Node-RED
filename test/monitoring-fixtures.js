"use strict";

// Authored API-shaped data for local tests, not hardware observations.
function snapshot() {
    const stream = { uniNum: [42, 99], timedOut: [false, true], sourceName: ["Console", "Backup"], inGood: [100, 200], inBadSeq: [0, 1],
        inLowPri: [0, 2], priority: [100, 90], syncAddr: [0, 1], reqForceSync: [false, true] };
    const frames = { inFrmRate: [0, 30], outFrmRate: [40, 0], recFrmRate: [0, 0], syncAddr: [0, 0], forceSync: [false, false],
        extSync: [true, false], overrun: [1, 0], overrunDrop: [0, 0], timedOut: [false, false], liveIntFr: [0, 0], liveIntAv: [false, false] };
    const at = new Date().toISOString();
    return { kind: "pixlite-snapshot", cycleId: "cycle", apiMinor: 10, quality: "reported", controllerId: "controller", deviceId: "device",
        observedAt: at, observations: { statusAt: at }, capabilities: { pixPorts: 2, pwrOut: true, pwrPixVolts: true, auxPorts: 2, ethPorts: 2, pwrBanksIn: 1 },
        statistic: { net: { ipAddr: "192.0.2.1", netmask: "255.255.255.0", gateway: "192.0.2.254" },
            dev: { temp: { current: 32, min: -5, max: 50 }, cpu: 15, bankVolt: [24000] },
            pixPwrOuts: { current: [1200, 0], voltage: [24000, 0], stat: ["Good", "Inactv"], fuseGood: [true, false] },
            pixData: { inFrmRate: 0, outFrmRate: 40, recFrmRate: 0, syncAddr: 42, forceSync: false, extSync: true, overrun: 1, overrunDrop: 0, inPartial: 2, liveIntFr: 0, liveIntAv: false },
            auxData: frames, eth: { extp: { linkUp: [true, false], linkSpeed: [1000, 0], linkFullDup: [true, false], inUcast: [10, 0], inMcast: [2, 0], inBcast: [3, 0],
                inDisc: [0, 0], inFilt: [0, 0], outUcast: [9, 0], outMcast: [0, 0], outBcast: [0, 0] },
            intp: { inUcast: 10, inMcast: 20, inBcast: 2, inGood: 32, outUcast: 1, outMcast: 2, outBcast: 3, outGood: 6 } },
            ethProt: { inGoodOther: 1, inBadOther: 0, sACN: { inGoodOther: 1, inBadOther: 0, inFilt: 0 }, artNet: { inGoodOther: 2, inBadOther: 0, inFilt: 0 },
                inUni: { sACN: stream, artNet: { uniNum: [1], timedOut: [false], inGood: [20], inBadSeq: [0] } } },
            trig: { fr: [0, 0, null], av: [false, false, null] }, diag: { errCnt: 0, err: "" } },
        config: { auxPort: { mode: ["DMX512Out", "DMX512In"] }, pix: { dataSrc: "sACN" }, trig: { src: ["sACN", "Art-Net", "UDP"] } },
        status: { mode: "playback", params: { op: "File", file: "Show.pl" }, state: { paus: false, cont: true, err: { code: 16, msg: "Missing scene" } },
            store: [{ typ: "MicroSD", fs: "FAT32", used: 100, avail: 200 }],
            outInt: [{ out: "Pix", progPri: "Lo", fc: [128, 255] }, { out: "Aux:1", progPri: "Hi", fc: [255, 32] }, { out: "Aux:2", progPri: "Lo", fc: [0, 0] }] } };
}

module.exports = { snapshot };
