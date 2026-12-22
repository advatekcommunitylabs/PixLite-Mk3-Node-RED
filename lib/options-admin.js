"use strict";

const { PixLiteError, filename, record, read, MONITOR_CONFIG_PATHS } = require("./controls");
const { readingOptions } = require("./monitoring");

const errors = {
    busy: [409, "Controller busy. Refresh again after the current operation."],
    closed: [409, "Controller configuration changed. Refresh again."],
    cleanup_incomplete: [503, "The HTTPS connection did not finish closing. Check the Node-RED runtime before retrying."],
    identity_mismatch: [409, "The device identity changed. Identify the controller again and deploy."],
    operator_disabled: [403, "Enable Operator access in the PixLite Management Interface."],
    credentials_required: [403, "Set the Operator Password in the controller configuration."],
    api_rejected: [422, "The controller refused the read. Check Operator access and device support."],
    unsupported_api: [422, "The controller does not support the API required for these options."]
};

function storageDetails(status) {
    if (!Array.isArray(status.store)) return { state: "unavailable" };
    const cards = status.store.filter(entry => record(entry) && entry.typ === "MicroSD");
    if (cards.length === 0) return { state: "missing" };
    if (cards.length !== 1) return { state: "unavailable" };
    const card = cards[0];
    if (card.fs !== "FAT32") return { state: card.fs === "Formatting" ? "formatting" : "unavailable" };
    return Number.isSafeInteger(card.avail) && card.avail >= 0
        ? { state: "ready", freeBytes: card.avail } : { state: "unavailable" };
}

function mediaChoices(result, client) {
    if (!Array.isArray(result.files) || result.files.length > 10000) {
        throw new PixLiteError("protocol_error", "Invalid media catalogue");
    }
    const choices = new Map();
    for (const entry of result.files) {
        if (!record(entry) || typeof entry.file !== "string") throw new PixLiteError("protocol_error", "Invalid catalogue entry");
        const name = entry.file;
        const suffix = name.endsWith(".scn") ? ".scn" : name.endsWith(".pl") ? ".pl" : "";
        if (!suffix || client.safe(name) !== name) continue;
        try { filename(name, suffix); } catch { continue; }
        const key = name.toLowerCase();
        choices.set(key, choices.has(key) ? null : name);
    }
    return [...choices.values()].filter(Boolean).sort((a, b) => a.localeCompare(b));
}

async function collect(client, kind, signal) {
    // Use the same negotiation and lock as the task these choices configure.
    const action = { readings: "snapshot", playback: "media", transfer: "transfer" }[kind];
    const transport = client.transferTransport(signal);
    try {
        return await client.session(action, signal, async ({ minor, version }) => {
            const get = (req, params) => client.api(req, params, false, signal, minor, transport);
            const { status } = kind === "playback" ? {} : await get("statusRead", { path: ["store"] });
            if (kind !== "playback" && !record(status)) throw new PixLiteError("protocol_error", "Invalid storage status");
            let options = status ? { storage: storageDetails(status) } : {};
            if (kind === "readings") {
                const { constant } = await get("constantRead", { path: ["dev"] });
                const { config } = await get("configRead", { path: MONITOR_CONFIG_PATHS });
                const { statistic } = await get("statisticRead", { path: ["ethProt.inUni"] });
                if (!record(constant?.dev) || !record(config) || !record(statistic)) {
                    throw new PixLiteError("protocol_error", "Device options response was incomplete");
                }
                options = { ...options, ...readingOptions(constant.dev, config, statistic, Array.isArray(status.store) ? status.store.length : 0) };
            } else {
                const query = read("media");
                options.files = mediaChoices(await get(query.req, query.params), client);
            }
            return { ...options, model: client.safe(version.prodName), observedAt: new Date().toISOString() };
        }, transport);
    } finally {
        await transport.close();
    }
}

module.exports = function registerOptions(RED) {
    RED.httpAdmin.post("/pixlite-mk3/options", RED.auth.needsPermission("flows.write"), async (req, res) => {
        res.set("Cache-Control", "no-store");
        const { controllerId, kind } = req.body ?? {};
        if (!record(req.body) || !Object.keys(req.body).every(key => key === "controllerId" || key === "kind") ||
            typeof controllerId !== "string" || !/^[\w.-]{1,128}$/.test(controllerId) || !["readings", "playback", "transfer"].includes(kind)) {
            return res.status(400).json({ message: "Choose a deployed PixLite controller and option type." });
        }
        const controller = RED.nodes.getNode(controllerId);
        if (controller?.type !== "pixlite-controller" || !controller.client || controller.configError) {
            return res.status(404).json({ message: "Configure and deploy the PixLite connection first." });
        }
        const client = controller.client;
        if (!client.options.secure) return res.status(422).json({ message: "Device options require verified HTTPS." });
        const abort = new AbortController();
        const cancel = () => abort.abort();
        res.once("close", cancel);
        const deadline = setTimeout(cancel, 55000);
        try {
            const result = await collect(client, kind, abort.signal);
            if (RED.nodes.getNode(controllerId) !== controller || client.closed) throw new PixLiteError("closed", "Configuration changed");
            if (!res.destroyed) res.json(result);
        } catch (error) {
            const code = client.closed && error.code !== "cleanup_incomplete" ? "closed" :
                Object.hasOwn(errors, error.code) ? error.code : "options_unavailable";
            const [status, message] = code !== "options_unavailable" ? errors[code] :
                [502, "Device options could not be read. Check the controller connection and HTTPS settings."];
            if (!res.destroyed) res.status(status).json({ code, message });
        } finally {
            clearTimeout(deadline);
            res.removeListener("close", cancel);
        }
    });
};
