"use strict";

const ACTIONS = Object.freeze({
    scene: { req: "modePlayback", op: "File", extension: ".scn" },
    playlist: { req: "modePlayback", op: "File", extension: ".pl" },
    resume: { req: "playbackCtrl", op: "Play" },
    pause: { req: "playbackCtrl", op: "Paus" },
    restart: { req: "playbackCtrl", op: "Rst" },
    previous: { req: "playbackCtrl", op: "Prv" },
    next: { req: "playbackCtrl", op: "Nxt" },
    live: { req: "modeLive" },
    blank: { req: "modePlayback", op: "Blank" },
    freeze: { req: "modePlayback", op: "Freeze" }
});

class PixLiteError extends Error {
    constructor(code, message, outcome = "rejected", apiCode) {
        super(message);
        this.name = "PixLiteError";
        this.code = code;
        this.outcome = outcome;
        if (Number.isSafeInteger(apiCode)) this.apiCode = apiCode;
    }
}

function record(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value, min, max, label) {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new PixLiteError("invalid_input", `${label} must be an integer from ${min} to ${max}`);
    }
    return value;
}

function filename(value, extension) {
    if (typeof value !== "string" || value.length > 63 || !value.endsWith(extension) ||
        value.length <= extension.length || value.slice(0, -extension.length).trim() === "" ||
        !/^[\x20-\x7e]+$/.test(value) || /[<>:"/\\|?*]/.test(value)) {
        throw new PixLiteError("invalid_input", `Use an exact ASCII ${extension} filename, at most 63 characters, without a path`);
    }
    return value;
}

function command(action, values) {
    const definition = ACTIONS[action];
    if (!definition || !Object.hasOwn(ACTIONS, action) || !record(values)) {
        throw new PixLiteError("invalid_input", "Choose a supported PixLite action and parameter object");
    }
    const permitted = definition.extension ? ["file", "count", "fadeMs"] : ["fadeMs"];
    if (Object.keys(values).some(key => !permitted.includes(key))) {
        throw new PixLiteError("invalid_input", "Unexpected command parameter");
    }
    const params = {};
    // Parameter order follows the vendor tables. JSON field order is significant.
    if (definition.op) params.op = definition.op;
    if (definition.extension) {
        params.file = filename(values.file, definition.extension);
        params.cnt = integer(values.count === undefined ? 0 : values.count, 0, 65535, "Number of Times");
    } else if (action === "blank" || action === "freeze") {
        params.durMs = 0;
    }
    params.fadeMs = integer(values.fadeMs === undefined ? 0 : values.fadeMs, 0, 4294967295, "Fade Time (ms)");
    return { req: definition.req, params, write: true, action };
}

function read(action) {
    if (action === "status") return { req: "statusRead", params: { path: [""] }, write: false, action };
    if (action === "statistics") return { req: "statisticRead", params: { path: [""] }, write: false, action };
    if (action === "capabilities") return { req: "constantRead", params: { path: ["dev"] }, write: false, action };
    if (action === "media") return { req: "fileList", params: { pattern: ["*.scn", "*.pl"] }, write: false, action };
    throw new PixLiteError("invalid_input", "Choose status, statistics, capabilities or media");
}

const MONITOR_CONFIG_PATHS = Object.freeze(["auxPort", "pix.dataSrc", "trig.src"]);

module.exports = { ACTIONS, PixLiteError, record, integer, filename, command, read, MONITOR_CONFIG_PATHS };
