"use strict";

const { randomUUID } = require("node:crypto");
const { PixLiteError, record, integer } = require("./controls");
const { monitorRequest, project, METRICS } = require("./monitoring");
const { Health } = require("./health");
const { transfer } = require("./transfer");

module.exports = function(RED, sanitizeMessage) {
    const errorOf = error => error instanceof PixLiteError ? error : new PixLiteError("internal_error", "PixLite operation failed", "failed");
    function scrub(controller, msg) {
        try { if (controller?.safe) { sanitizeMessage(controller, msg); return; } } catch { /* Drop fields that cannot be safely filtered. */ }
        for (const key of Object.keys(msg)) if (key !== "req" && key !== "res") {
            try { delete msg[key]; } catch { /* Node-RED owns the original message. */ }
        }
    }
    function Statistics(config) {
        RED.nodes.createNode(this, config);
        const node = this, controller = RED.nodes.getNode(config.controller);
        let closed = false, timer, active;
        const pending = new Set();
        let problem;
        const periodic = config.polling === "interval";
        let intervalMs;
        try {
            if (!controller) throw new PixLiteError("invalid_config", "Select a PixLite controller");
            if (controller.collector) throw new PixLiteError("duplicate_collector", "Use the existing statistics collector for this controller");
            if (!["manual", "interval", undefined].includes(config.polling)) throw new PixLiteError("invalid_config", "Choose manual or interval polling");
            intervalMs = integer(Number(config.intervalMs ?? 5000), 1000, 3600000, "Poll interval (ms)");
            controller.collector = node;
            controller.attachOperator?.(node);
        } catch (error) { problem = errorOf(error); node.status({ fill: "red", shape: "ring", text: problem.code }); }
        function schedule() {
            clearTimeout(timer);
            if (!closed && periodic && !problem) timer = setTimeout(() => {
                const msg = {};
                run(msg, node.send.bind(node), error => { if (error && !closed) node.error(error, msg); });
            }, intervalMs);
        }
        function run(msg, send, done) {
            const operation = collect(msg, send, done);
            pending.add(operation); operation.finally(() => pending.delete(operation));
        }
        async function collect(msg, send, done) {
            let ownsRequest = false;
            try {
                if (closed) return done();
                if (problem) throw problem;
                if (controller.configError) throw controller.configError;
                if (sanitizeMessage(controller, msg, true)) throw new PixLiteError("invalid_input", "Message exceeds supported limits");
                if (active || controller.client.busy) throw new PixLiteError("busy", "Monitoring paused while the controller is busy; this poll was not queued");
                clearTimeout(timer); active = new AbortController(); ownsRequest = true;
                node.status({ fill: "blue", shape: "dot", text: "reading statistics" });
                const result = await controller.client.run({ action: "snapshot", req: "statisticRead", params: { path: [""] }, write: false }, active.signal);
                sanitizeMessage(controller, msg);
                result.payload.cycleId = randomUUID();
                result.payload.controllerId = controller.id;
                result.payload.controllerName = controller.client.safe(controller.name || controller.id);
                result.payload.deviceId = controller.client.safe(controller.client.options.expectedMac || controller.id);
                Object.assign(msg, result); msg.pixlite.controllerId = controller.id;
                if (!closed) { send([msg, null]); node.status({ fill: "green", shape: "dot", text: "observed" }); }
                done();
            } catch (error) {
                const failure = errorOf(error);
                if (!closed) {
                    const metadata = { action: "snapshot", code: failure.code, outcome: failure.outcome, controllerId: controller?.id };
                    const event = { payload: { quality: failure.code === "busy" ? "paused" : "unavailable", reason: failure.code,
                        observedAt: new Date().toISOString(), controllerId: controller?.id }, pixlite: metadata };
                    node.status({ fill: "yellow", shape: "ring", text: failure.code === "busy" ? "monitoring paused" : failure.code });
                    send([null, event]);
                    scrub(controller, msg);
                    msg.pixlite = metadata;
                    done(failure);
                } else done();
            } finally { if (ownsRequest) active = undefined; if (!active) schedule(); }
        }
        node.on("input", run);
        node.on("close", (removed, done) => {
            closed = true; clearTimeout(timer); active?.abort();
            if (controller?.collector === node) delete controller.collector;
            Promise.allSettled([...pending]).then(() => done());
        });
        schedule();
    }

    function Value(config) {
        RED.nodes.createNode(this, config);
        const node = this, history = new Map();
        node.on("input", (msg, send, done) => {
            try {
                const snapshot = msg.payload;
                if (!record(snapshot) || snapshot.kind !== "pixlite-snapshot" || snapshot.quality !== "reported" ||
                    ![9, 10].includes(snapshot.apiMinor) || typeof snapshot.controllerId !== "string" || !Number.isFinite(Date.parse(snapshot.observedAt))) {
                    throw new PixLiteError("invalid_input", "Connect this node to a PixLite statistics collector");
                }
                const control = monitorRequest({ metric: config.metric, index: Number(config.index ?? 1), protocol: config.protocol,
                    ...(config.universe !== "" && config.universe !== undefined ? { universe: Number(config.universe) } : {}) });
                const result = project(control, snapshot.statistic, snapshot.capabilities, snapshot.apiMinor, snapshot);
                result.observedAt = METRICS[control.metric].source === "status" ? snapshot.observations?.statusAt : snapshot.observedAt;
                result.sampleTime = null; result.controllerId = snapshot.controllerId; result.controllerName = snapshot.controllerName;
                result.deviceId = snapshot.deviceId; result.cycleId = snapshot.cycleId;
                if (!Number.isFinite(Date.parse(result.observedAt))) Object.assign(result, { value: null, quality: "unavailable", reason: "observation_time_not_reported" });
                const key = [result.deviceId || result.controllerId, result.controllerId, result.metric, result.protocol, result.universe ?? result.index].filter(x => x !== undefined).join("/");
                if (!["value", "delta", "rate", undefined].includes(config.calculation)) throw new PixLiteError("invalid_config", "Choose value, counter change or counter rate");
                if (config.calculation && config.calculation !== "value") {
                    if (!METRICS[control.metric].counter) throw new PixLiteError("invalid_config", "Change and rate require a counter reading");
                    const previous = history.get(key), now = Date.parse(result.observedAt);
                    if (!history.has(key) && history.size >= 256) throw new PixLiteError("invalid_input", "Too many controller readings for one selector");
                    if (result.quality !== "reported") history.delete(key);
                    else {
                        const delta = previous ? result.value - previous.value : -1;
                        result.rawValue = result.value;
                        if (!previous || now > previous.at) history.set(key, { value: result.value, at: now });
                        if (!previous || delta < 0 || now <= previous.at) Object.assign(result, { value: null, quality: "unavailable", reason: previous ? "counter_reset_or_time_change" : "counter_baseline" });
                        else result.value = config.calculation === "rate" ? delta / ((now - previous.at) / 1000) : delta;
                        if (config.calculation === "rate") result.unit += "/s";
                    }
                }
                if (!["native", "engineering", undefined].includes(config.units)) throw new PixLiteError("invalid_config", "Choose native or engineering units");
                if (config.units === "engineering" && ["mV", "mA"].includes(result.unit)) {
                    result.rawUnit = result.unit; result.rawValue = result.value;
                    result.unit = result.unit === "mV" ? "V" : "A";
                    if (result.quality === "reported") result.value /= 1000;
                }
                msg.payload = result;
                if (!msg.topic) msg.topic = [result.deviceId || result.controllerId, result.metric, result.protocol, result.universe ?? result.index].filter(x => x !== undefined).join("/");
                node.status({ fill: result.quality === "reported" ? "green" : "yellow", shape: "dot", text: result.quality });
                send(msg); done();
            } catch (error) { done(errorOf(error)); }
        });
        node.on("close", () => history.clear());
    }

    function HealthNode(config) {
        RED.nodes.createNode(this, config);
        const node = this, states = new Map();
        let closed = false;
        node.on("input", (msg, send, done) => {
            try {
                if (!record(msg.payload)) throw new PixLiteError("invalid_input", "Supply a PixLite reading");
                const key = JSON.stringify([msg.payload.deviceId || msg.payload.controllerId, msg.payload.metric, msg.payload.scope,
                    msg.payload.protocol, msg.payload.universe ?? msg.payload.index]);
                let state = states.get(key);
                if (!state) {
                    if (states.size >= 256) throw new PixLiteError("invalid_input", "Too many monitored readings for one health node");
                    state = { health: new Health(config) }; states.set(key, state);
                }
                const output = state.health.update(msg.payload);
                clearTimeout(state.timer);
                msg.payload = output; send([msg, output.event ? { ...msg, payload: { ...output } } : null]);
                if (output.quality === "reported") {
                    const left = state.health.config.staleMs - (Date.now() - Date.parse(output.observedAt));
                    const metadata = { topic: msg.topic, pixlite: msg.pixlite };
                    state.timer = setTimeout(() => {
                        if (closed) return;
                        const stale = state.health.stale();
                        if (stale) node.send([{ ...metadata, payload: stale }, { ...metadata, payload: { ...stale } }]);
                    }, Math.max(1, left));
                }
                done();
            } catch (error) { done(errorOf(error)); }
        });
        node.on("close", () => { closed = true; for (const state of states.values()) clearTimeout(state.timer); states.clear(); });
    }

    function TransferNode(config) {
        RED.nodes.createNode(this, config);
        const node = this, controller = RED.nodes.getNode(config.controller);
        let closed = false;
        const active = new Set(), pending = new Set(), jobs = new Map();
        node.on("input", (msg, send, done) => {
            if (msg.cancel === true) {
                const job = typeof msg.jobId === "string" ? jobs.get(msg.jobId) : jobs.size === 1 ? [...jobs.values()][0] : undefined;
                if (!job) return done(new PixLiteError("invalid_input", "Choose one active job on this transfer node to cancel"));
                job.abort(); done(); return;
            }
            const abort = new AbortController(); active.add(abort);
            const operation = (async () => {
                try {
                    if (closed) return done();
                    if (!controller) throw new PixLiteError("invalid_config", "Select a PixLite controller");
                    if (controller.configError) throw controller.configError;
                    const input = msg.payload;
                    const expectedSha256 = msg.expectedSha256;
                    // File bytes are never passed through credential/text redaction.
                    const file = config.file || msg.filename;
                    delete msg.payload;
                    if (sanitizeMessage(controller, msg)) throw new PixLiteError("invalid_input", "Message exceeds supported limits");
                    const result = await transfer(controller.client, { action: config.action, file,
                        maxBytes: Number(config.maxBytes ?? 16777216), timeoutMs: Number(config.timeoutMs ?? 120000), expectedSha256 }, input, abort.signal, progress => {
                        if (!closed) {
                            jobs.set(progress.jobId, abort);
                            node.status({ fill: ["failed", "cancelled"].includes(progress.stage) ? "red" : "blue", shape: "dot", text: progress.stage });
                            send([null, { payload: progress, pixlite: { action: "transfer", controllerId: controller.id } }]);
                        }
                    });
                    const { bytes, ...metadata } = result;
                    const safeMetadata = controller.client.safe(metadata);
                    msg.payload = bytes || safeMetadata;
                    msg.pixlite = { action: "transfer", controllerId: controller.id, ...safeMetadata };
                    if (!closed) { send([msg, null]); node.status({ fill: "green", shape: "dot", text: result.outcome }); }
                    done();
                } catch (error) {
                    const failure = errorOf(error);
                    delete msg.payload;
                    scrub(controller, msg);
                    msg.pixlite = { action: "transfer", controllerId: controller?.id, code: failure.code, outcome: failure.outcome,
                        ...(failure.transfer || {}), ...(Number.isSafeInteger(failure.apiCode) ? { apiCode: failure.apiCode } : {}) };
                    if (!closed) node.status({ fill: "red", shape: "ring", text: failure.outcome === "unknown" ? "partial file possible" : failure.code });
                    done(closed ? undefined : failure);
                } finally { active.delete(abort); for (const [id, job] of jobs) if (job === abort) jobs.delete(id); }
            })();
            pending.add(operation); operation.finally(() => pending.delete(operation));
        });
        node.on("close", (removed, done) => { closed = true; for (const abort of active) abort.abort(); Promise.allSettled([...pending]).then(() => done()); });
    }

    RED.nodes.registerType("pixlite-statistics", Statistics);
    RED.nodes.registerType("pixlite-value", Value);
    RED.nodes.registerType("pixlite-health", HealthNode);
    RED.nodes.registerType("pixlite-transfer", TransferNode);
};
