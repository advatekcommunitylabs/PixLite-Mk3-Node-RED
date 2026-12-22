"use strict";

const { createHash } = require("node:crypto");
const { PixLiteClient, redact } = require("../lib/client");
const { PixLiteError, record, command, read } = require("../lib/controls");
const { monitorRequest } = require("../lib/monitoring");

function sanitizeMessage(client, msg, inspectOnly = false) {
    const fields = { ...msg };
    // Node-RED reserves these live HTTP handles. Cloning them destroys their
    // prototypes and prevents the HTTP Response node from completing a request.
    delete fields.req;
    delete fields.res;
    const state = {};
    const clean = client.safe(fields, state);
    if (inspectOnly) return state.limited === true;
    for (const key of Object.keys(fields)) delete msg[key];
    for (const key of Object.keys(clean)) {
        Object.defineProperty(msg, key, { value: clean[key], enumerable: true, writable: true, configurable: true });
    }
    return state.limited === true;
}

module.exports = function(RED) {
    require("../lib/discovery-admin")(RED);
    require("../lib/options-admin")(RED);
    const persistentDevices = new Map();
    const held = Symbol("cleanup incomplete");
    function Controller(config) {
        RED.nodes.createNode(this, config);
        const password = this.credentials?.password ?? "";
        const uploadPassword = this.credentials?.uploadPassword ?? "";
        const secrets = [password, uploadPassword].filter(value => typeof value === "string" && value)
            .flatMap(value => [value, createHash("sha256").update(value, "utf8").digest("base64url")]);
        if (password === "") secrets.push(createHash("sha256").update("", "utf8").digest("base64url"));
        // Configuration can fail before a client exists; Catch still needs the
        // same known-credential filtering as a dispatched request.
        this.safe = (value, state) => redact(value, secrets, state);
        try {
            this.client = new PixLiteClient({
                host: config.host,
                port: Number(config.port),
                secure: config.secure,
                persistentWss: config.persistentWss,
                tlsProfile: config.tlsProfile,
                opensslPath: config.opensslPath,
                password,
                allowUpload: config.allowUpload === true,
                uploadPassword,
                ca: config.ca || "",
                expectedMac: config.expectedMac || "",
                timeoutMs: Number(config.timeoutMs)
            });
        } catch (error) {
            this.configError = error instanceof PixLiteError ? error : new PixLiteError("invalid_config", "Invalid controller configuration");
        }
        const operator = this.client?.operator;
        const identity = operator && config.expectedMac.replace(/[:-]/g, "").toUpperCase();
        const owner = Symbol("controller");
        const release = (closing, done) => {
            Promise.resolve(closing).then(() => {
                if (persistentDevices.get(identity) === owner) persistentDevices.delete(identity);
            }, () => {
                if (persistentDevices.get(identity) === owner) {
                    persistentDevices.set(identity, held);
                    this.error("WebSocket cleanup incomplete. Check the controller connection before restarting Node-RED.");
                }
            }).finally(done);
        };
        // Global configurations can exist even when every flow using them is disabled.
        if (operator) this.attachOperator = node => {
            const previous = persistentDevices.get(identity);
            if (previous && previous !== owner) {
                this.configError = previous === held
                    ? new PixLiteError("cleanup_incomplete", "Previous controller cleanup is unresolved", "failed")
                    : new PixLiteError("duplicate_controller", "Reuse the existing WebSocket controller configuration");
                node.status({ fill: "red", shape: "ring", text: this.configError.code });
                return;
            }
            if (this.configError?.code === "duplicate_controller") this.configError = undefined;
            const display = state => {
                const ready = state === "ready";
                node.status({ fill: ready ? "green" : state === "connecting" ? "yellow" : "red",
                    shape: ready ? "dot" : "ring", text: ready ? "WebSocket ready" : state });
            };
            operator.listeners.add(display);
            if (!previous) {
                persistentDevices.set(identity, owner);
                operator.start();
            } else display(operator.state);
            node.on("close", (removed, done) => {
                if (!operator.listeners.delete(display) || operator.listeners.size) return done();
                release(operator.close(), done);
            });
        };
        this.on("close", (removed, done) => release(this.client?.close(), done));
    }
    RED.nodes.registerType("pixlite-controller", Controller, { credentials: { password: { type: "password" }, uploadPassword: { type: "password" } } });

    function bind(node, config, kind) {
        const controller = RED.nodes.getNode(config.controller);
        const active = new Set();
        let closed = false;
        const operator = controller?.client?.operator;
        controller?.attachOperator?.(node);
        node.on("input", async (msg, send, done) => {
            const abort = new AbortController();
            active.add(abort);
            try {
                if (closed) throw new PixLiteError("closed", "Node is closed");
                if (!controller) throw new PixLiteError("invalid_config", "Select a PixLite controller configuration");
                if (controller.configError) throw controller.configError;
                if (sanitizeMessage(controller, msg, true)) throw new PixLiteError("invalid_input", "Message exceeds supported nesting or property limits");
                let control;
                if (kind === "monitor") {
                    const index = typeof config.index === "string" && config.index.trim() !== "" ? Number(config.index) : config.index;
                    control = monitorRequest({ metric: config.metric, index, protocol: config.protocol });
                } else if (kind === "read") {
                    control = read(config.action);
                } else {
                    let values = { fadeMs: Number(config.fadeMs) };
                    if (config.action === "scene" || config.action === "playlist") {
                        values.file = config.file;
                        values.count = Number(config.count);
                    }
                    if (config.usePayload === true) {
                        if (!record(msg.payload)) throw new PixLiteError("invalid_input", "Parameter overrides require an object payload");
                        values = { ...values, ...msg.payload };
                    }
                    control = command(config.action, values);
                }
                if (operator && control.write && msg.pixlite?.expiresAt !== undefined) {
                    control.expiresAt = msg.pixlite.expiresAt;
                    if (!Number.isSafeInteger(control.expiresAt) || control.expiresAt <= Date.now()) {
                        throw new PixLiteError("stale_command", "Supply a future expiry in Unix milliseconds");
                    }
                }
                node.status({ fill: "blue", shape: "dot", text: "requesting" });
                const output = await controller.client.run(control, abort.signal);
                sanitizeMessage(controller.client, msg);
                Object.assign(msg, output);
                if (kind === "monitor") {
                    msg.pixlite.controllerId = controller.client.safe(controller.id);
                    if (!msg.topic) msg.topic = controller.client.safe([controller.id, control.metric, control.protocol, control.index].filter(v => v !== undefined).join("/"));
                }
                if (!closed) {
                    const quality = kind === "monitor" ? output.payload.quality : null;
                    node.status({ fill: quality && quality !== "reported" ? "yellow" : "green", shape: quality && quality !== "reported" ? "ring" : "dot", text: quality || output.pixlite.outcome });
                    send(msg);
                }
                done();
            } catch (error) {
                const failure = error instanceof PixLiteError ? error : new PixLiteError("internal_error", "PixLite request failed", "failed");
                if (controller?.safe) {
                    try { sanitizeMessage(controller, msg); }
                    catch {
                        // A getter can throw during filtering; drop unsafe fields without replaying
                        // the device action.
                        for (const key of Object.keys(msg)) if (key !== "req" && key !== "res") delete msg[key];
                    }
                }
                msg.pixlite = { action: kind === "monitor" ? "monitor" : config.action, outcome: failure.outcome, code: failure.code,
                    ...(Number.isSafeInteger(failure.apiCode) ? { apiCode: failure.apiCode } : {}) };
                if (!closed) node.status({ fill: "red", shape: "ring", text: failure.outcome === "unknown" ? "outcome unknown" : failure.code });
                done(failure);
            } finally {
                active.delete(abort);
            }
        });
        node.on("close", () => {
            closed = true;
            for (const abort of active) abort.abort();
            node.status({});
        });
    }

    function Command(config) { RED.nodes.createNode(this, config); bind(this, config, "command"); }
    function Read(config) { RED.nodes.createNode(this, config); bind(this, config, "read"); }
    function Monitor(config) { RED.nodes.createNode(this, config); bind(this, config, "monitor"); }
    RED.nodes.registerType("pixlite-command", Command);
    RED.nodes.registerType("pixlite-read", Read);
    RED.nodes.registerType("pixlite-monitor", Monitor);
    require("../lib/monitor-nodes")(RED, sanitizeMessage);
};
