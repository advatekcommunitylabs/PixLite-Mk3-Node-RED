"use strict";

const http = require("node:http");
const https = require("node:https");
const { isIP } = require("node:net");
const { performance } = require("node:perf_hooks");
const { createHash } = require("node:crypto");
const { PixLiteError, record, integer, MONITOR_CONFIG_PATHS } = require("./controls");
const { createAdvatekProfile, connectVerifiedTLS } = require("./advatek-tls");
const MK3_MODEL = /^PixLite [A-Za-z0-9][A-Za-z0-9-]* Mk3$/;
const MAX_BYTES = 512 * 1024;
const POLL_WAIT_MS = 100;

// Wait only for the current read cycle. The poll never stores or dispatches a command.
function waitForPoll(poll, signal, expiresAt, dispatchBy) {
    return new Promise((resolve, reject) => {
        const remaining = expiresAt === undefined ? Infinity : expiresAt - Date.now();
        if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || remaining <= 0)) {
            return reject(new PixLiteError("stale_command", "Cue expired before dispatch"));
        }
        const cancelled = () => finish(new PixLiteError("cancelled", "Cue cancelled before dispatch"));
        const finish = error => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", cancelled);
            poll.finish = undefined;
            if (error) reject(error); else resolve();
        };
        const budget = dispatchBy - performance.now();
        const timer = setTimeout(() => finish(remaining <= budget
            ? new PixLiteError("stale_command", "Cue expired before dispatch")
            : new PixLiteError("busy", "Monitoring exceeded the cue wait limit")), Math.ceil(Math.min(remaining, budget)));
        poll.finish = finish;
        signal?.addEventListener("abort", cancelled, { once: true });
        if (signal?.aborted) cancelled();
    });
}

// Only validation, access and prerequisite errors establish a rejection.
// Interrupted operations or unrecognised errors do not prove a write had no effect.
const API_REJECTIONS = new Set([1, 2, 3, 4, 7, 10, 11, 12, 14, 15, 16]);
// Map TLS failures to local categories; native errors can expose addresses
// or certificate details through Catch and logs.
const TLS_FAILURES = new Map([
    ["INVALID_PURPOSE", ["tls_purpose", "Certificate purpose is not accepted by this TLS profile"]],
    ["ERR_TLS_CERT_ALTNAME_INVALID", ["tls_identity", "Controller certificate does not match the configured host"]],
    ...["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID"].map(code =>
        [code, ["tls_validity", "Controller certificate is outside its validity period"]]),
    ...["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT",
        "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_UNTRUSTED", "CERT_REJECTED"].map(code =>
        [code, ["tls_trust", "Controller certificate chain is not trusted"]]),
    ...["tls_profile", "tls_identity", "tls_purpose", "tls_trust", "tls_validity", "tls_verifier"].map(code =>
        [code, [code, "Advatek device TLS verification failed"]])
]);

function redact(value, secrets, state = {}) {
    const seen = new WeakMap(), pending = [];
    function copy(value, depth) {
        if (typeof value === "string") {
            let clean = value.replace(/https?:\/\/[^\s"'<>]+/gi, "[address]");
            for (const secret of secrets) if (secret) clean = clean.split(secret).join("[redacted]");
            return clean;
        }
        if (value === null || typeof value !== "object") return value;
        if (Buffer.isBuffer(value)) {
            const text = value.toString("utf8");
            return secrets.some(secret => secret && text.includes(secret)) ? Buffer.from(copy(text, depth)) : Buffer.from(value);
        }
        if (value instanceof Date) return new Date(value);
        if (seen.has(value)) return seen.get(value);
        // Bound message depth because Node-RED clones output and Catch messages too.
        if (depth > 64) { state.limited = true; return "[redacted]"; }
        const clean = Array.isArray(value) ? [] : {};
        seen.set(value, clean);
        pending.push({ value, clean, depth, keys: null, index: 0 });
        return clean;
    }
    const clean = copy(value, 0);
    let entries = 0;
    while (pending.length) {
        const frame = pending.at(-1);
        if (frame.keys === null) frame.keys = Object.keys(frame.value);
        if (frame.index === frame.keys.length) { pending.pop(); continue; }
        const key = frame.keys[frame.index++];
        // Visit each child before its siblings, matching message clone order.
        if (++entries > 10000) { state.limited = true; return clean; }
        if (key === "__proto__" || secrets.some(secret => secret && key.includes(secret))) continue;
        Object.defineProperty(frame.clean, key, { value: copy(frame.value[key], frame.depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return clean;
}

function parseResponse(data, body, outcome, transfer = {}) {
    const expected = transfer.expected || body;
    if (!record(data) || data.resp !== (expected?.req ?? "version") ||
        (expected && data.id !== expected.id) ||
        (Object.hasOwn(data, "err") && Object.hasOwn(data, "result"))) {
        throw new Error();
    }
    if (Object.hasOwn(data, "err")) {
        if (!record(data.err) || !Number.isSafeInteger(data.err.code)) throw new Error();
        // Never expose a controller-supplied error string or raw response.
        const code = data.err.code;
        if (API_REJECTIONS.has(code)) {
            let hint = "";
            if (code === 16) hint = ". File not found. Use a media read to check the exact Scene Name or Playlist Name";
            if (code === 10) hint = body?.req === "playbackCtrl" && ["Prv", "Nxt"].includes(body.params?.op)
                ? ". Start a playlist before using Skip to previous scene or Skip to next scene; also check Operator access"
                : ". Check the current playback mode, controller configuration and Operator access";
            throw new PixLiteError("api_rejected", `Controller rejected request (code ${code})${hint}`, "rejected", code);
        }
        throw new PixLiteError(code === 13 ? "api_interrupted" : "api_error",
            `Controller reported an operation error (code ${code})`, outcome, code);
    }
    if (transfer.blockAck) {
        if (Object.hasOwn(data, "result") || Object.keys(data).some(key => !["resp", "id"].includes(key))) throw new Error();
        return {};
    }
    if (body?.req === "playbackCtrl" && data.result === undefined) return {};
    if (!record(data.result)) throw new Error();
    return data.result;
}

class PixLiteClient {
    constructor(options) {
        if (typeof options.secure !== "boolean") {
            throw new PixLiteError("invalid_config", "Choose HTTPS explicitly; HTTP requires an unchecked HTTPS setting");
        }
        const host = options.host;
        const hostname = typeof host === "string" && host.endsWith(".") ? host.slice(0, -1) : host;
        if (typeof host !== "string" || !host || host.length > 253 || host.includes("%") || (!isIP(host) &&
            (/^[0-9.]+$/.test(host) || !hostname.split(".").every(label => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label))))) {
            throw new PixLiteError("invalid_config", "Enter a valid IP address or hostname without a URL, path or port. Set the port in Port");
        }
        if (options.persistentWss !== undefined && typeof options.persistentWss !== "boolean") {
            throw new PixLiteError("invalid_config", "Select or clear Persistent WebSocket");
        }
        this.options = { ...options };
        this.options.tlsProfile = options.tlsProfile ?? "standard";
        if (!["standard", "advatek"].includes(this.options.tlsProfile)) {
            throw new PixLiteError("invalid_config", "Choose a supported HTTPS verification profile");
        }
        integer(options.port, 1, 65535, "Port");
        integer(options.timeoutMs, 50, 30000, "Timeout");
        if (typeof options.password !== "string") throw new PixLiteError("invalid_config", "Invalid Operator credential");
        if (options.uploadPassword !== undefined && typeof options.uploadPassword !== "string") {
            throw new PixLiteError("invalid_config", "Invalid Administrator credential");
        }
        if (options.expectedMac && !/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(options.expectedMac)) {
            throw new PixLiteError("invalid_config", "The selected device identity is invalid. Select the device again using Discover devices or Identify device");
        }
        if (options.secure && this.options.tlsProfile === "advatek") {
            try {
                this.advatekProfile = createAdvatekProfile({ expectedMac: options.expectedMac,
                    opensslPath: options.opensslPath, ca: options.ca });
            } catch {
                throw new PixLiteError("invalid_config", "Select the device using Discover devices or Identify device, then check the absolute OpenSSL 3.5 path and trusted device root");
            }
        }
        this.auth = createHash("sha256").update(options.password, "utf8").digest("base64url");
        this.uploadAuth = options.uploadPassword ? createHash("sha256").update(options.uploadPassword, "utf8").digest("base64url") : "";
        this.closed = false;
        this.busy = false;
        this.id = 0;
        this.active = new Set();
        this.transports = new Set();
        if (options.persistentWss === true) {
            if (!this.advatekProfile || isIP(host) !== 4) {
                throw new PixLiteError("invalid_config", "Persistent WebSocket requires an identified IPv4 device and the Advatek HTTPS profile");
            }
            const { OperatorSocket } = require("./operator");
            this.operator = new OperatorSocket(this, parseResponse, MAX_BYTES);
        }
    }

    safe(value, state) { return redact(value, [this.auth, this.options.password, this.uploadAuth, this.options.uploadPassword], state); }

    close() {
        this.closed = true;
        for (const controller of this.transports) controller.abort();
        for (const request of this.active) request.destroy();
        return this.operator?.close();
    }

    exchange(path, body, write, signal, transfer = {}) {
        const outcome = write ? "unknown" : "failed";
        const expiresAt = Math.min(performance.now() + this.options.timeoutMs, transfer.notAfter ?? Infinity);
        return new Promise((resolve, reject) => {
            if (this.closed || signal?.aborted) return reject(new PixLiteError("cancelled", "Request cancelled", "rejected"));
            let settled = false;
            let deadline;
            let request;
            let agent = transfer.transport?.agent;
            let socketReleased = false;
            const transportAbort = new AbortController();
            this.transports.add(transportAbort);
            const finish = (error, value) => {
                if (settled) return;
                const expired = performance.now() >= expiresAt;
                if (expired) error = new PixLiteError("timeout", "Controller response deadline exceeded",
                    this.advatekProfile && !socketReleased ? "failed" : outcome);
                settled = true;
                clearTimeout(deadline);
                signal?.removeEventListener("abort", abort);
                this.active.delete(request);
                this.transports.delete(transportAbort);
                transportAbort.abort();
                if (!transfer.transport) agent?.destroy();
                if (expired) request?.destroy();
                if (error) reject(error); else resolve(value);
            };
            const fail = (code, message) => finish(new PixLiteError(code, message,
                this.advatekProfile && !socketReleased ? "failed" : outcome));
            const withinDeadline = () => {
                if (settled) return false;
                if (performance.now() < expiresAt) return true;
                fail("timeout", "Controller response deadline exceeded");
                return false;
            };
            const abort = () => {
                fail("cancelled", "Request cancelled");
                request?.destroy();
            };
            try {
                if (!withinDeadline()) return;
                if (this.advatekProfile && !transfer.transport) {
                    agent = new https.Agent({ keepAlive: false, maxCachedSessions: 0 });
                    agent.createConnection = (options, callback) => {
                        connectVerifiedTLS({ host: this.options.host, port: this.options.port,
                            profile: this.advatekProfile, signal: transportAbort.signal }).then(socket => {
                            if (!withinDeadline() || this.closed || transportAbort.signal.aborted) {
                                socket.destroy();
                                const error = new Error("Cancelled");
                                error.code = "cancelled";
                                callback(error);
                                return;
                            }
                            socketReleased = true;
                            callback(null, socket);
                        }, error => callback(error));
                        // Returning a private socket here would let HTTP send
                        // credentials before asynchronous verification completes.
                        return undefined;
                    };
                }
                if (!withinDeadline()) return;
                if (transfer.transport) transfer.transport.deadline = expiresAt;
                request = (this.options.secure ? https : http).request({
                    hostname: this.options.host,
                    port: this.options.port,
                    path,
                    method: body ? "POST" : "GET",
                    agent: agent || false,
                    headers: { Accept: transfer.binaryResponse ? "application/octet-stream" : "application/json",
                        ...(body ? { "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" } : {}) },
                    ...(this.options.secure ? { rejectUnauthorized: true, ...(this.options.ca ? { ca: this.options.ca } : {}) } : {})
                }, response => {
                    if (!withinDeadline()) { response.destroy(); return; }
                    if (response.statusCode !== 200) {
                        response.resume();
                        const hint = [401, 403].includes(response.statusCode) ? ". Check Operator Password and Operator access under User Management in the Management Interface" : "";
                        fail("http_error", `Controller returned HTTP ${response.statusCode}${hint}`);
                        request.destroy();
                        return;
                    }
                    if (transfer.binaryResponse && response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
                        fail("protocol_error", "Encoded file responses are not supported"); response.destroy(); return;
                    }
                    const declared = response.headers["content-length"];
                    if (transfer.binaryResponse && declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > transfer.maxBytes)) {
                        fail("protocol_error", "Invalid file response length"); response.destroy(); return;
                    }
                    if (!transfer.binaryResponse && !/^application\/json(?:\s*;|$)/i.test(response.headers["content-type"] || "")) {
                        fail("protocol_error", "Expected a JSON response");
                        response.destroy();
                        return;
                    }
                    let bytes = 0;
                    const chunks = [];
                    response.on("data", chunk => {
                        if (!withinDeadline()) { response.destroy(); return; }
                        bytes += chunk.length;
                        if (bytes > (transfer.binaryResponse ? transfer.maxBytes : MAX_BYTES)) {
                            fail("protocol_error", "Response exceeded the size limit");
                            response.destroy();
                        } else {
                            chunks.push(chunk);
                            try { if (transfer.binaryResponse) transfer.onBytes?.(bytes); }
                            catch { fail("progress_error", "File progress could not be reported"); response.destroy(); }
                        }
                    });
                    response.on("error", () => fail("transport_error", "Incomplete controller response"));
                    response.on("aborted", () => fail("transport_error", "Incomplete controller response"));
                    response.on("end", () => {
                        if (!withinDeadline()) return;
                        if (this.closed || signal?.aborted) return abort();
                        try {
                            if (transfer.binaryResponse) {
                                if (declared !== undefined && Number(declared) !== bytes) throw new Error();
                                return finish(null, Buffer.concat(chunks));
                            }
                            const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                            finish(null, parseResponse(data, body, outcome, transfer));
                        } catch (error) {
                            if (error instanceof PixLiteError) return finish(error);
                            fail("protocol_error", "Malformed or mismatched controller response");
                        }
                    });
                });
                this.active.add(request);
                if (transfer.transport) request.on("socket", socket => {
                    transfer.transport.track(socket);
                    if (this.advatekProfile) socketReleased = transfer.transport.verified.has(socket);
                });
                request.on("error", error => {
                    const category = this.options.secure && TLS_FAILURES.get(error.code);
                    if (category) fail(...category);
                    else fail("transport_error", "Connection failed or timed out");
                });
                request.on("close", () => {
                    if (!settled) fail("transport_error", "Connection closed before completion");
                });
                signal?.addEventListener("abort", abort, { once: true });
                deadline = setTimeout(() => {
                    fail("timeout", "Controller response deadline exceeded");
                    request.destroy();
                }, Math.max(1, Math.ceil(expiresAt - performance.now())));
                const encoded = Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined;
                if (withinDeadline()) request.end(encoded);
            } catch {
                fail("transport_error", "Could not start controller request");
                request?.destroy();
            }
        });
    }

    requestBody(req, params) {
        this.id = this.id === 4294967295 ? 1 : this.id + 1;
        return { req, id: this.id, params };
    }

    async api(req, params, write, signal, minor = 9, transport, expiresAt, dispatchBy) {
        if (minor !== 9 && minor !== 10) throw new PixLiteError("unsupported_api", "Unsupported PixLite API revision");
        const body = this.requestBody(req, params);
        if (this.operator && !transport) return this.operator.request(body, write, signal, expiresAt, dispatchBy);
        return this.exchange(this.apiPath(minor, transport), body, write, signal, { transport });
    }

    apiPath(minor, transport, resource = "") {
        const credentials = transport?.upload ? `user=admin${this.uploadAuth ? "&auth=" + this.uploadAuth : ""}` : `user=oper&auth=${this.auth}`;
        return `/v1.${minor}/${resource}?${credentials}`;
    }

    transferTransport(signal, { upload = false } = {}) {
        if (upload && (!this.options.secure || this.options.allowUpload !== true)) {
            throw new PixLiteError("upload_disabled", "Enable Administrator uploads in the HTTPS controller configuration");
        }
        const abort = new AbortController(), verified = new WeakSet(), pending = new Set(), sockets = new Set(), socketClosures = new Map();
        const agent = new https.Agent({ keepAlive: true, maxSockets: 1, maxCachedSessions: 0 });
        let closed = false, completion, incomplete = false;
        const track = socket => {
            if (!socketClosures.has(socket)) {
                sockets.add(socket);
                socketClosures.set(socket, new Promise(resolve => socket.once("close", () => {
                    sockets.delete(socket); socketClosures.delete(socket); resolve();
                })));
            }
            return socketClosures.get(socket);
        };
        const transport = { agent, verified, sockets, track, close: () => close(), deadline: Infinity, upload };
        const close = () => {
            if (closed) return completion || Promise.resolve();
            const closingSockets = [...socketClosures.values()];
            closed = true; abort.abort(); agent.destroy();
            signal?.removeEventListener("abort", stop);
            for (const socket of sockets) socket.destroy();
            completion = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.cleanupIncomplete = true;
                    reject(new PixLiteError("cleanup_incomplete", "Transport cleanup did not settle within its bounded reserve", "failed"));
                }, 15000);
                Promise.allSettled([...pending, ...closingSockets]).then(() => {
                    clearTimeout(timer);
                    if (incomplete) {
                        this.cleanupIncomplete = true;
                        reject(new PixLiteError("cleanup_incomplete", "TLS verifier reported incomplete cleanup", "failed"));
                    } else { this.transports.delete(abort); resolve(); }
                });
            });
            return completion;
        };
        const stop = () => { close().catch(() => {}); };
        this.transports.add(abort);
        abort.signal.addEventListener("abort", stop, { once: true });
        signal?.addEventListener("abort", stop, { once: true });
        if (this.advatekProfile) agent.createConnection = (options, callback) => {
            if (closed) { callback(new Error("Cancelled")); return undefined; }
            const connecting = Promise.resolve().then(() => connectVerifiedTLS({ host: this.options.host, port: this.options.port, profile: this.advatekProfile, signal: abort.signal }))
                .then(async socket => {
                    if (closed || this.closed || signal?.aborted || performance.now() >= transport.deadline) {
                        const stopped = track(socket);
                        socket.destroy(); callback(new Error("Cancelled"));
                        await stopped;
                        return;
                    }
                    verified.add(socket); track(socket); callback(null, socket);
                }, error => { if (error.cleanupIncomplete) incomplete = true; callback(error); });
            pending.add(connecting); connecting.finally(() => pending.delete(connecting)).catch(() => {});
            return undefined;
        };
        if (this.closed || signal?.aborted) stop();
        return transport;
    }

    negotiate(version, action, transport) {
        const range = Array.isArray(version.apiVer) ? version.apiVer.find(entry => entry?.maj === "v1")?.min : undefined;
        if (version.prodFamily !== 0x50697833 || typeof version.prodName !== "string" ||
            version.prodName.length > 63 || !MK3_MODEL.test(version.prodName)) {
            throw new PixLiteError("unsupported_device", "Unsupported PixLite product identity");
        }
        const monitoring = ["statistics", "capabilities", "monitor", "snapshot", "transfer"].includes(action);
        if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger) || range[0] < 0 || range[0] > range[1]) {
            throw new PixLiteError("unsupported_api", "Controller advertised an invalid PixLite API range");
        }
        const supports = minor => range[0] <= minor && range[1] >= minor;
        const minor = monitoring && supports(10) ? 10 : 9;
        if (!supports(minor)) throw new PixLiteError("unsupported_api", monitoring ? "Monitoring requires PixLite Mk3 API v1.9 or v1.10" : "SHOWTime control and status require PixLite Mk3 API v1.9");
        if (transport?.upload) {
            if (version.authReqd !== false && !this.uploadAuth) {
                throw new PixLiteError("administrator_credentials_required", "Enter the Administrator Password configured in the Management Interface");
            }
        } else {
            if (version.operUser?.en !== true) throw new PixLiteError("operator_disabled", "Enable the Operator account under User Management in the Management Interface");
            if (version.operUser.authReqd !== false && !this.options.password) {
                throw new PixLiteError("credentials_required", "Enter the Operator Password configured under User Management in the Management Interface");
            }
        }
        return minor;
    }

    checkIdentity(constants) {
        const normalize = value => typeof value === "string" ? value.replace(/[:-]/g, "").toUpperCase() : "";
        if (normalize(constants.constant?.dev?.macAddr) !== normalize(this.options.expectedMac)) {
            throw new PixLiteError("identity_mismatch", "Controller does not match the selected device identity. Use Discover devices or Identify device to select the intended controller again");
        }
    }

    async session(action, signal, execute, transport) {
        if (this.closed) throw new PixLiteError("closed", "Controller configuration is closed");
        if (this.cleanupIncomplete) throw new PixLiteError("cleanup_incomplete", "Previous transport cleanup is unresolved", "failed");
        if (this.busy || this.acquiringCue || (transport && this.operator?.connection && !this.operator.connection.ready) ||
            this.operator?.connection?.pending) throw new PixLiteError("busy", "Controller is busy; this input was rejected, not queued");
        if (transport?.upload && action !== "transfer") throw new PixLiteError("invalid_input", "Administrator access is only available for uploads");
        this.busy = true;
        try {
            if (this.operator && !transport) {
                const context = this.operator.context();
                if (["snapshot", "monitor", "statistics", "idle"].includes(action)) {
                    this.poll = { connection: this.operator.connection };
                }
                const result = await execute(context);
                if (this.poll) this.poll.completed = true;
                return result;
            }
            const version = await this.exchange("/ver", undefined, false, signal, { transport });
            const minor = this.negotiate(version, action, transport);
            if (this.options.expectedMac) {
                this.checkIdentity(await this.api("constantRead", { path: ["dev.macAddr"] }, false, signal, minor, transport));
            }
            return await execute({ minor, version });
        } finally {
            if (this.poll) {
                this.poll.finish?.(this.poll.completed ? undefined :
                    new PixLiteError("cancelled", "Monitoring failed before cue dispatch"));
                this.poll = undefined;
            }
            try { if (transport) await transport.close(); } finally { this.busy = false; }
        }
    }

    async run(control, signal) {
        let dispatchBy;
        if (control.write && this.poll && !this.acquiringCue) {
            const poll = this.poll;
            this.acquiringCue = true;
            dispatchBy = performance.now() + POLL_WAIT_MS;
            try {
                await waitForPoll(poll, signal, control.expiresAt, dispatchBy);
                if (signal?.aborted || !poll.connection.ready || this.operator.connection !== poll.connection) {
                    throw new PixLiteError("cancelled", "Connection changed before cue dispatch");
                }
            } finally { this.acquiringCue = false; }
        }
        return this.session(control.action, signal, async ({ minor, version }) => {
            let devConstants;
            const context = {}, observations = {};
            if (control.action === "monitor" || control.action === "snapshot") {
                const constants = await this.api("constantRead", { path: ["dev"] }, false, signal, minor);
                if (!record(constants.constant) || !record(constants.constant.dev)) throw new PixLiteError("protocol_error", "Capabilities response is missing its device constant object", "failed");
                devConstants = constants.constant.dev;
                observations.capabilitiesAt = new Date().toISOString();
            }
            if (control.action === "snapshot") {
                const config = await this.api("configRead", { path: MONITOR_CONFIG_PATHS }, false, signal, minor);
                if (!record(config.config)) throw new PixLiteError("protocol_error", "Configuration context is missing", "failed");
                context.config = config.config; observations.configurationAt = new Date().toISOString();
                const status = await this.api("statusRead", { path: [""] }, false, signal, minor);
                if (!record(status.status)) throw new PixLiteError("protocol_error", "Status context is missing", "failed");
                context.status = status.status; observations.statusAt = new Date().toISOString();
            }
            const result = await this.api(control.req, control.params, control.write, signal, minor, undefined, control.expiresAt, dispatchBy);
            const observedAt = new Date().toISOString();
            let payload = result;
            if (control.action === "status") {
                if (!record(result.status)) throw new PixLiteError("protocol_error", "Status response is missing its status object", "failed");
                payload = result.status;
            } else if (control.action === "statistics" || control.action === "monitor" || control.action === "snapshot") {
                if (!record(control.req === "statusRead" ? result.status : result.statistic)) throw new PixLiteError("protocol_error", "Reading response is missing its object", "failed");
                payload = control.action === "monitor" ? {
                    ...require("./monitoring").project(control, result.statistic, devConstants, minor, { status: result.status }), observedAt, sampleTime: null
                } : control.action === "snapshot" ? { kind: "pixlite-snapshot", cycleId: this.id, apiMinor: minor,
                    statistic: result.statistic, capabilities: devConstants, ...context, observations: { ...observations, statisticsAt: observedAt },
                    observedAt, sampleTime: null, quality: "reported" } : result.statistic;
            } else if (control.action === "capabilities") {
                if (!record(result.constant) || !record(result.constant.dev)) throw new PixLiteError("protocol_error", "Capabilities response is missing its device constant object", "failed");
                payload = result.constant;
            } else if (control.action === "media") {
                if (!Array.isArray(result.files) || result.files.some(file => !record(file) || typeof file.file !== "string" ||
                    typeof file.attr !== "string" || file.attr.length === 0 || !Number.isSafeInteger(file.size) || file.size < 0)) {
                    throw new PixLiteError("protocol_error", "Invalid media list response", "failed");
                }
                payload = result.files;
            } else if (control.req !== "playbackCtrl" && !record(result.status)) {
                throw new PixLiteError("protocol_error", "Command response is missing its status object", "unknown");
            }
            const state = {};
            const safePayload = this.safe(payload, state);
            if (state.limited) throw new PixLiteError("protocol_error", "Controller response exceeds supported nesting or property limits", control.write ? "unknown" : "failed");
            return {
                payload: safePayload,
                pixlite: {
                    action: control.action,
                    outcome: control.write ? "acknowledged" : "observed",
                    api: `v1.${minor}`,
                    model: this.safe(version.prodName),
                    firmware: this.safe(typeof version.fwVer === "string" ? version.fwVer : ""),
                    requestId: this.id,
                    [control.write ? "acknowledgedAt" : "observedAt"]: observedAt
                }
            };
        });
    }
}

module.exports = { PixLiteClient, redact, MAX_BYTES };
