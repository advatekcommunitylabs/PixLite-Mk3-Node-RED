"use strict";

// Authored observations for schema and projection tests, not hardware captures.
const powered = {
    dev: { pwrBanksIn: 1, pixPorts: 4, ethPorts: 2, auxPorts: 0, pwrOut: true, pwrPixVolts: true },
    statistic: {
        dev: { bankVolt: [24000], temp: { current: 32.5, min: -5, max: 40 }, cpu: 0 },
        pixPwrOuts: { current: [1250, 0, 0, 0], voltage: [24000, 24000, 24000, 24000],
            fuseGood: [false, true, true, true], stat: ["OvrCur", "Good", "Good", "Good"] },
        pixData: { inFrmRate: 0, outFrmRate: 40, recFrmRate: 0 },
        eth: { extp: { linkUp: [true, false] } },
        ethProt: { inUni: { sACN: { uniNum: [42], timedOut: [false] }, artNet: { uniNum: [1], timedOut: [true] } } }
    }
};
const unpowered = structuredClone(powered);
Object.assign(unpowered.dev, { pixPorts: 16, pwrOut: false, pwrPixVolts: false });
unpowered.statistic.pixPwrOuts = null;
unpowered.statistic.ethProt.inUni = { sACN: null, artNet: null };
module.exports = { powered, unpowered };
