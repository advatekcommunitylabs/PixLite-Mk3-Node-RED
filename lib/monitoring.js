"use strict";

const { PixLiteError, record } = require("./controls");
const { isIP } = require("node:net");

// Units and field names follow the API. Observation time is not sensor sample time.
const definitions = {
    temperature: { label: "CPU temperature", group: "dev", path: ["temp", "current"], unit: "degC", scope: "controller", type: "number" },
    temperatureMin: { label: "Minimum CPU temperature", group: "dev", path: ["temp", "min"], unit: "degC", scope: "controller", type: "number" },
    temperatureMax: { label: "Maximum CPU temperature", group: "dev", path: ["temp", "max"], unit: "degC", scope: "controller", type: "number" },
    cpu: { label: "CPU usage", group: "dev", path: ["cpu"], unit: "%", scope: "controller", type: "percentage" },
    inputVoltage: { label: "Input voltage", group: "dev", path: ["bankVolt"], unit: "mV", scope: "bank", type: "integer", count: "pwrBanksIn" },
    outputCurrent: { label: "Output current", group: "pixPwrOuts", path: ["current"], unit: "mA", scope: "pixelPort", type: "integer", count: "pixPorts", capability: "pwrOut" },
    outputVoltage: { label: "Output voltage", group: "pixPwrOuts", path: ["voltage"], unit: "mV", scope: "pixelPort", type: "integer", count: "pixPorts", capability: "pwrPixVolts" },
    powerState: { label: "Output power state", group: "pixPwrOuts", path: ["stat"], unit: "state", scope: "pixelPort", type: "powerState", count: "pixPorts", capability: "pwrOut" },
    fuseGood: { label: "Output fuse state", group: "pixPwrOuts", path: ["fuseGood"], unit: "boolean", scope: "pixelPort", type: "boolean", count: "pixPorts", capability: "pwrOut" },
    inputFrameRate: { label: "Pixel input frame rate", group: "pixData", path: ["inFrmRate"], unit: "Hz", scope: "controller", type: "integer" },
    outputFrameRate: { label: "Pixel output frame rate", group: "pixData", path: ["outFrmRate"], unit: "Hz", scope: "controller", type: "integer" },
    recordFrameRate: { label: "Recording frame rate", group: "pixData", path: ["recFrmRate"], unit: "Hz", scope: "controller", type: "integer" },
    ethernetLink: { label: "Ethernet link", group: "eth.extp", path: ["linkUp"], unit: "boolean", scope: "ethernetPort", type: "boolean", count: "ethPorts" },
    signalTimedOut: { label: "Input universe timeout flag", group: "ethProt.inUni", path: ["timedOut"], unit: "boolean", scope: "universe", type: "boolean" }
};
function add(metric, label, group, field, unit, type, extra = {}) {
    definitions[metric] = { label, group, path: field.split("."), unit, type, scope: "controller", ...extra };
}
for (const field of ["ipAddr", "netmask", "gateway"]) add("network" + field[0].toUpperCase() + field.slice(1),
    { ipAddr: "Current IP address", netmask: "Current subnet mask", gateway: "Current gateway" }[field], "net", field, "address", "ipv4");
for (const [field, label, type, unit] of [
    ["syncAddr", "Synchronization universe", "universeNumber", "universe"], ["forceSync", "Waiting for synchronization", "boolean", "boolean"],
    ["extSync", "External synchronization", "boolean", "boolean"], ["overrun", "Input overruns", "integer", "frames"],
    ["overrunDrop", "Overrun dropped frames", "integer", "frames"], ["inPartial", "Partial input frames", "integer", "frames"],
    ["liveIntFr", "Live intensity frame rate", "integer", "Hz"], ["liveIntAv", "Live intensity available", "boolean", "boolean"]
]) add("pixel" + field[0].toUpperCase() + field.slice(1), label, "pixData", field, unit, type,
    { counter: ["overrun", "overrunDrop", "inPartial"].includes(field), sourceProtocol: ["syncAddr", "forceSync"].includes(field) ? "sACN" : undefined });
for (const [field, label, type, unit, mode] of [
    ["inFrmRate", "Auxiliary input frame rate", "integer", "Hz", ["DMX512In", "DMX512Out"]], ["outFrmRate", "Auxiliary output frame rate", "integer", "Hz", "DMX512Out"],
    ["recFrmRate", "Auxiliary recording frame rate", "integer", "Hz", "DMX512Out"], ["syncAddr", "Auxiliary synchronization universe", "universeNumber", "universe", "DMX512Out"],
    ["forceSync", "Auxiliary waiting for synchronization", "boolean", "boolean", "DMX512Out"], ["extSync", "Auxiliary external synchronization", "boolean", "boolean", "DMX512Out"],
    ["overrun", "Auxiliary input overruns", "integer", "frames", "DMX512Out"], ["overrunDrop", "Auxiliary overrun dropped frames", "integer", "frames", "DMX512Out"],
    ["timedOut", "DMX input timed out", "boolean", "boolean", "DMX512In"], ["liveIntFr", "Auxiliary live intensity frame rate", "integer", "Hz"],
    ["liveIntAv", "Auxiliary live intensity available", "boolean", "boolean"]
]) add("aux" + field[0].toUpperCase() + field.slice(1), label, "auxData", field, unit, type,
    { scope: "auxPort", count: "auxPorts", mode, counter: ["overrun", "overrunDrop"].includes(field), sourceProtocol: ["syncAddr", "forceSync"].includes(field) ? "sACN" : undefined });
for (const [field, label, type, unit] of [
    ["linkSpeed", "Ethernet link speed", "linkSpeed", "Mbps"], ["linkFullDup", "Ethernet full duplex", "boolean", "boolean"],
    ...["inUcast", "inMcast", "inBcast", "inDisc", "inFilt", "outUcast", "outMcast", "outBcast"].map(field =>
        [field, ({ inUcast: "Received unicast", inMcast: "Received multicast", inBcast: "Received broadcast", inDisc: "Discarded incoming", inFilt: "Filtered incoming", outUcast: "Sent unicast", outMcast: "Sent multicast", outBcast: "Sent broadcast" })[field] + " Ethernet frames", "integer", "frames"])
]) add("ethernet" + field[0].toUpperCase() + field.slice(1), label, "eth.extp", field, unit, type,
    { scope: "ethernetPort", count: "ethPorts", counter: type === "integer", needsLink: field === "linkFullDup" });
for (const field of ["inUcast", "inMcast", "inBcast", "inGood", "outUcast", "outMcast", "outBcast", "outGood"])
    add("internalEthernet" + field[0].toUpperCase() + field.slice(1), "Internal Ethernet " + field, "eth.intp", field, "frames", "integer", { counter: true });
for (const field of ["inGoodOther", "inBadOther"]) add("protocol" + field[0].toUpperCase() + field.slice(1),
    field === "inGoodOther" ? "Other valid protocol packets" : "Other unwanted or invalid packets", "ethProt", field, "packets", "integer", { counter: true });
for (const protocol of ["sACN", "artNet"]) for (const field of ["inGoodOther", "inBadOther", "inFilt"])
    add(protocol + field[0].toUpperCase() + field.slice(1), (protocol === "sACN" ? "sACN" : "Art-Net") + " " +
        ({ inGoodOther: "other valid packets", inBadOther: "other unwanted or invalid packets", inFilt: "filtered packets" })[field], "ethProt." + protocol, field, "packets", "integer", { counter: true });
for (const [field, label, type, unit, protocol] of [
    ["uniNum", "Input universe number", "universeNumber", "universe"], ["sourceName", "sACN source name", "text", "text", "sACN"],
    ["inGood", "Received universe packets", "integer", "packets"], ["inBadSeq", "Out-of-sequence universe packets", "integer", "packets"],
    ["inLowPri", "Lower-priority universe packets", "integer", "packets", "sACN"], ["priority", "Active sACN priority", "priority", "priority", "sACN"],
    ["syncAddr", "sACN source synchronization universe", "universeNumber", "universe", "sACN"], ["reqForceSync", "sACN source requests synchronization", "boolean", "boolean", "sACN"]
]) add("universe" + field[0].toUpperCase() + field.slice(1), label, "ethProt.inUni", field, unit, type,
    { scope: "universe", protocol, counter: ["inGood", "inBadSeq", "inLowPri"].includes(field) });
add("triggerFrameRate", "Trigger source frame rate", "trig", "fr", "Hz", "integer", { scope: "trigger" });
add("triggerAvailable", "Trigger source available", "trig", "av", "boolean", "boolean", { scope: "trigger" });
add("diagnosticCount", "Diagnostic error count", "diag", "errCnt", "errors", "integer", { counter: true });
add("diagnosticMessage", "Latest diagnostic message", "diag", "err", "text", "text");
for (const [metric, label, field, type, unit] of [
    ["mode", "Operating mode", "mode", "text", "state"], ["paused", "Playback paused", "state.paus", "boolean", "boolean"],
    ["playingFile", "Current playback file", "params.file", "text", "text"], ["playbackError", "Playback error message", "state.err.msg", "text", "text"],
    ["playbackErrorCode", "Playback error code", "state.err.code", "integer", "code"],
    ["modeErrored", "Mode has an error", "state.err", "boolean", "boolean"],
    ["pixelIntensity", "Programmed pixel intensity", "fc.1", "integer", "level"],
    ["pixelLiveIntensity", "Live pixel intensity", "fc.0", "integer", "level"],
    ["pixelIntensityPriority", "Programmed pixel intensity priority", "progPri", "text", "state"],
    ["auxProgrammedIntensity", "Programmed auxiliary intensity", "fc.1", "integer", "level"],
    ["auxLiveIntensity", "Live auxiliary intensity", "fc.0", "integer", "level"],
    ["auxIntensityPriority", "Programmed auxiliary intensity priority", "progPri", "text", "state"],
    ["storageAvailable", "Storage available", "avail", "integer", "bytes"], ["storageUsed", "Storage used", "used", "integer", "bytes"],
    ["storageFilesystem", "Storage filesystem", "fs", "text", "state"]
]) add(metric, label, "", field, unit, type, { source: "status", ...(metric.startsWith("storage") ? { scope: "storage" } : {}),
    ...(metric.startsWith("aux") ? { scope: "auxPort", count: "auxPorts" } : {}),
    ...(/Intensity|^pixelIntensity$/.test(metric) ? { intensity: metric.startsWith("aux") ? "aux" : "pixel" } : {}) });
const METRICS = Object.freeze(Object.fromEntries(Object.entries(definitions).map(([key, value]) => [key,
    Object.freeze({ ...value, path: Object.freeze(value.path) })])));

function own(object, key) {
    if (!record(object) && !Array.isArray(object)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

function at(object, path) {
    for (const key of path) object = own(object, key);
    return object;
}

function auxiliaryMode(context, index) {
    return own(at(context, ["config", "auxPort", "mode"]), index - 1);
}

function monitorRequest(config) {
    const metric = own(config, "metric");
    if (!record(config) || typeof metric !== "string" || !Object.hasOwn(METRICS, metric)) {
        throw new PixLiteError("invalid_input", "Choose a supported monitoring metric");
    }
    const definition = METRICS[metric];
    const result = { req: definition.source === "status" ? "statusRead" : "statisticRead", params: { path: [definition.group] }, write: false, action: "monitor", metric };
    if (definition.scope !== "controller") {
        const configuredIndex = own(config, "index");
        const index = configuredIndex === undefined ? 1 : configuredIndex;
        const max = definition.scope === "universe" ? 65535 : 255;
        if (!Number.isSafeInteger(index) || index < 1 || index > max) {
            throw new PixLiteError("invalid_input", `Index must be an integer from 1 to ${max}`);
        }
        result.index = index;
    }
    if (definition.scope === "universe") {
        const configuredProtocol = own(config, "protocol");
        const protocol = configuredProtocol === undefined ? "sACN" : configuredProtocol;
        if (protocol !== "sACN" && protocol !== "artNet") throw new PixLiteError("invalid_input", "Choose sACN or Art-Net");
        result.protocol = protocol;
        result.params.path = [definition.group + "." + protocol];
        const universe = own(config, "universe");
        if (universe !== undefined && universe !== "") {
            if (!Number.isSafeInteger(universe) || universe < 1 || universe > (protocol === "sACN" ? 63999 : 32768)) throw new PixLiteError("invalid_input", "Choose a valid universe number");
            result.universe = universe;
        }
    }
    return result;
}

function valid(value, type, minor) {
    if (type === "number") return typeof value === "number" && Number.isFinite(value);
    if (type === "percentage") return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
    if (type === "integer") return Number.isSafeInteger(value) && value >= 0;
    if (type === "boolean") return typeof value === "boolean";
    if (type === "text") return typeof value === "string" && value.length <= 1024;
    if (type === "ipv4") return typeof value === "string" && isIP(value) === 4;
    if (type === "priority") return Number.isSafeInteger(value) && value >= 0 && value <= 200;
    if (type === "universeNumber") return Number.isSafeInteger(value) && value >= 0 && value <= 63999;
    if (type === "linkSpeed") return [0, 10, 100, 1000].includes(value);
    return typeof value === "string" && (["Good", "Inactv", "OvrCur"].includes(value) || minor === 9 && value === "FuseBlwn");
}

function project(control, statistic, devConstants, minor = 10, context = {}) {
    const selected = monitorRequest(control), definition = METRICS[selected.metric];
    const result = { metric: selected.metric, value: null, unit: definition.unit, quality: "unavailable", scope: definition.scope };
    if (selected.index !== undefined) result.index = selected.index;
    if (["pixelPort", "ethernetPort", "auxPort"].includes(definition.scope)) result.port = selected.index;
    const reject = (reason, quality = "unavailable") => ({ ...result, quality, reason });
    const requiredCapabilities = new Set(definition.group === "pixPwrOuts" ? ["pwrOut"] : []);
    if (definition.capability) requiredCapabilities.add(definition.capability);
    for (const name of requiredCapabilities) {
        const capability = own(devConstants, name);
        if (capability === false) return reject("not_supported", "unsupported");
        if (capability !== true) return reject("capability_not_reported");
    }
    let source = definition.source === "status" ? own(context, "status") : statistic;
    if (definition.source === "status" && ["paused", "playingFile", "playbackError", "playbackErrorCode"].includes(selected.metric) && own(source, "mode") !== "playback") return reject("mode_not_applicable", "unsupported");
    if (selected.metric === "modeErrored") {
        const state = own(source, "state");
        if (!record(state)) return reject("not_reported");
        return { ...result, value: Object.hasOwn(state, "err"), quality: "reported" };
    }
    if (definition.intensity) {
        const outputs = own(source, "outInt");
        if (!Array.isArray(outputs)) return reject("not_reported");
        const count = definition.intensity === "aux" ? own(devConstants, "auxPorts") : 1;
        if (!Number.isSafeInteger(count) || selected.index > count) return reject("index_not_supported", "unsupported");
        const expected = definition.intensity === "aux" ? "Aux:" + selected.index : "Pix";
        const matching = outputs.filter(output => own(output, "out") === expected);
        if (matching.length !== 1) return reject("invalid_output_context");
        source = matching[0];
    }
    if (definition.scope === "storage") {
        const stores = own(source, "store");
        if (!Array.isArray(stores)) return reject("not_reported");
        if (selected.index > stores.length) return reject("no_storage", "unsupported");
        source = own(stores, selected.index - 1);
    }
    if (definition.mode) {
        const mode = auxiliaryMode(context, selected.index);
        if (mode === undefined) return reject("mode_context_not_reported");
        if (![definition.mode].flat().includes(mode)) return reject("mode_not_applicable", "unsupported");
    }
    if (definition.sourceProtocol) {
        const configured = at(context, ["config", "pix", "dataSrc"]);
        if (configured === undefined) return reject("protocol_context_not_reported");
        if (configured !== definition.sourceProtocol) return reject("protocol_not_applicable", "unsupported");
    }
    let value = at(source, [...(definition.group ? definition.group.split(".") : []), ...definition.path]);
    if ((definition.count || definition.scope === "trigger") && !definition.intensity) {
        const triggers = at(context, ["config", "trig", "src"]);
        if (definition.scope === "trigger" && (!Array.isArray(triggers) || triggers.length > 3)) return reject("trigger_context_not_reported");
        const count = definition.scope === "trigger" ? triggers.length : own(devConstants, definition.count);
        if (!Number.isSafeInteger(count) || count < 0 || count > 255 || (count === 0 && definition.scope !== "trigger" && !["pwrBanksIn", "auxPorts"].includes(definition.count))) return reject("invalid_capability");
        if (selected.index > count) return reject("index_not_supported", "unsupported");
        if (!Array.isArray(value) || value.length !== count) return reject("invalid_or_missing_array");
        value = own(value, selected.index - 1);
        if (definition.scope === "trigger" && own(triggers, selected.index - 1) === "UDP") return reject("trigger_not_applicable", "unsupported");
        if (definition.needsLink && own(at(statistic, ["eth", "extp", "linkUp"]), selected.index - 1) !== true) return reject("link_down", "unsupported");
    } else if (definition.scope === "universe") {
        result.protocol = selected.protocol;
        // The source does not define timedOut polarity consistently. Keep the flag literal.
        if (selected.metric === "signalTimedOut") result.semantics = "raw_timed_out";
        if (definition.protocol && definition.protocol !== selected.protocol) return reject("protocol_not_supported", "unsupported");
        const streams = at(statistic, [...definition.group.split("."), selected.protocol]);
        if (streams === null) return reject("not_configured", "unsupported");
        const universes = own(streams, "uniNum"), flags = own(streams, definition.path[0]);
        if (!Array.isArray(universes) || !Array.isArray(flags) || universes.length !== flags.length || universes.length > 65535) return reject("invalid_or_missing_streams");
        const row = selected.universe === undefined ? selected.index - 1 : universes.indexOf(selected.universe);
        if (row < 0 || row >= universes.length) return reject("index_not_configured", "unsupported");
        if (selected.universe !== undefined && universes.lastIndexOf(selected.universe) !== row) return reject("ambiguous_universe");
        const universe = own(universes, row);
        result.index = row + 1;
        if (selected.protocol === "sACN" && universe === 0) return reject("unused_stream", "unsupported");
        if (!Number.isSafeInteger(universe) || universe < 1 || universe > (selected.protocol === "sACN" ? 63999 : 32768)) return reject("invalid_universe");
        result.universe = universe;
        value = own(flags, row);
    }
    if (value === null || value === undefined) return reject("not_reported");
    if (!valid(value, definition.type, minor)) return reject("invalid_value");
    return { ...result, value, quality: "reported" };
}

function readingOptions(capabilities, config, statistic, storageCount) {
    const universeOptions = {};
    for (const [protocol, max] of [["sACN", 63999], ["artNet", 32768]]) {
        const values = at(statistic, ["ethProt", "inUni", protocol, "uniNum"]);
        if (!Array.isArray(values) || values.length > 65535) continue;
        const counts = new Map();
        for (const value of values) if (Number.isSafeInteger(value) && value >= 1 && value <= max) {
            counts.set(value, (counts.get(value) ?? 0) + 1);
        }
        universeOptions[protocol] = [...counts.keys()].filter(value => counts.get(value) === 1).sort((a, b) => a - b);
    }
    const triggers = at(config, ["trig", "src"]);
    const readings = {};
    for (const [metric, definition] of Object.entries(METRICS)) {
        if (definition.group === "pixPwrOuts" && own(capabilities, "pwrOut") !== true) continue;
        if (definition.capability && own(capabilities, definition.capability) !== true) continue;
        if (definition.sourceProtocol && at(config, ["pix", "dataSrc"]) !== definition.sourceProtocol) continue;
        if (definition.scope === "universe") {
            const protocols = Object.keys(universeOptions).filter(key => universeOptions[key].length && (!definition.protocol || definition.protocol === key));
            if (protocols.length) readings[metric] = { protocols };
        } else if (definition.scope === "controller") {
            readings[metric] = {};
        } else {
            const count = definition.scope === "trigger" ? (Array.isArray(triggers) && triggers.length <= 3 ? triggers.length : 0)
                : definition.scope === "storage" ? storageCount : own(capabilities, definition.count);
            if (!Number.isSafeInteger(count) || count < 1 || count > 255) continue;
            const indices = Array.from({ length: count }, (_, i) => i + 1).filter(index => {
                if (definition.scope === "trigger") {
                    const source = own(triggers, index - 1);
                    return typeof source === "string" && /^(?:sACN|Art-Net|Aux(?::[1-9]\d*)?)$/.test(source);
                }
                return !definition.mode || [definition.mode].flat().includes(auxiliaryMode({ config }, index));
            });
            if (indices.length) readings[metric] = { indices };
        }
    }
    return { readings, universes: universeOptions };
}

module.exports = { METRICS, monitorRequest, project, readingOptions };
