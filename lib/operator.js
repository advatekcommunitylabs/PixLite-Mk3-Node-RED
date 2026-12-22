"use strict";

const { performance } = require("node:perf_hooks");
const WebSocket = require("ws");
const { PixLiteError, record } = require("./controls");

const IDLE_MS = 15000;
const terminal = new Set(["operator_disabled", "credentials_required", "authentication_failed", "connection_limit",
    "unsupported_device", "unsupported_api", "identity_mismatch", "cleanup_incomplete", "api_rejected",
    "tls_identity", "tls_trust", "tls_purpose", "tls_validity", "tls_profile"]);

function failure(code, message) {
    return new PixLiteError(code, message, "failed");
}

// Each connection owns its pending request. A response or callback from an old
// socket must never settle a request on its replacement.
class Connection {
    constructor(owner) {
        this.owner = owner;
        this.client = owner.client;
        this.abort = new AbortController();
        this.ended = new Promise(resolve => { this.resolve = resolve; });
    }

    stop(error) {
        if (this.error) return;
        this.error = error;
        this.ready = false;
        clearInterval(this.idle);
        const pending = this.pending;
        if (pending) pending.finish(new PixLiteError(error.code, error.message, pending.outcome));
        this.resolve(error);
        this.abort.abort();
        this.socket?.terminate();
    }

    receive(bytes, binary) {
        if (this.error) return;
        const pending = this.pending;
        try {
            if (binary) throw new Error();
            const data = JSON.parse(bytes.toString("utf8"));
            if (!record(data)) throw new Error();
            if (Object.hasOwn(data, "notify")) {
                if (typeof data.notify !== "string" || ["resp", "id", "result", "err"].some(key => Object.hasOwn(data, key))) throw new Error();
                if (data.notify === "disconnect") {
                    const code = data.params?.reason?.code;
                    if (code === 0) this.stop(failure("connection_limit", "Free a controller WebSocket slot and redeploy"));
                    else if (code === 1) this.stop(failure("authentication_failed", "Controller credentials changed"));
                    else this.stop(failure("disconnected", "Controller disconnected"));
                }
                return;
            }
            if (!pending || Object.hasOwn(pending, "earlyReply")) throw new Error();
            if (performance.now() >= pending.deadline) return pending.timeout();
            const value = this.owner.parseResponse(data, pending.body, pending.outcome);
            if (performance.now() >= pending.deadline) return pending.timeout();
            this.lastReply = performance.now();
            // A fast read reply can precede local TLS write completion. Keep the
            // request locked until both have finished before starting the next read.
            if (pending.waitForSend) pending.earlyReply = value;
            else pending.finish(null, value);
        } catch (error) {
            if (pending && error instanceof PixLiteError) pending.finish(error);
            else this.stop(failure("protocol_error", "Malformed or mismatched WebSocket response"));
        }
    }

    send(body, write, signal, expiresAt, dispatchBy) {
        return new Promise((resolve, reject) => {
            if (this.error || this.client.closed || signal?.aborted || this.socket.readyState !== WebSocket.OPEN) {
                return reject(new PixLiteError("cancelled", "Connection is no longer available"));
            }
            if (this.pending || this.socket.bufferedAmount) return reject(new PixLiteError("busy", "WebSocket is busy"));
            const encoded = JSON.stringify(body);
            const ms = this.client.options.timeoutMs;
            const timeout = () => this.stop(failure("timeout", "WebSocket response deadline exceeded"));
            const cancel = () => this.stop(failure("cancelled", "WebSocket request cancelled"));
            const timer = setTimeout(timeout, ms);
            const pending = this.pending = {
                body, timeout, waitForSend: !write, outcome: write ? "unknown" : "failed", deadline: performance.now() + ms,
                finish: (error, value) => {
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", cancel);
                    this.pending = undefined;
                    if (error) reject(error); else resolve(value);
                }
            };
            signal?.addEventListener("abort", cancel, { once: true });
            // Status listeners and serialisation can consume the remaining cue window.
            if (write && expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt)) {
                return pending.finish(new PixLiteError("stale_command", "Cue expired before dispatch"));
            }
            if (write && dispatchBy !== undefined && performance.now() >= dispatchBy) {
                return pending.finish(new PixLiteError("busy", "Cue exceeded the monitoring wait limit"));
            }
            try {
                this.socket.send(encoded, { binary: false, compress: false }, error => {
                    if (this.pending !== pending) return;
                    if (error) return this.stop(failure("transport_error", "WebSocket send failed"));
                    pending.waitForSend = false;
                    if (Object.hasOwn(pending, "earlyReply")) {
                        if (performance.now() >= pending.deadline) return pending.timeout();
                        pending.finish(null, pending.earlyReply);
                    }
                });
            } catch {
                this.stop(failure("transport_error", "WebSocket send failed"));
            }
        });
    }

    async open(transport, minor) {
        const { host, port, timeoutMs } = this.client.options;
        const deadline = transport.deadline = performance.now() + timeoutMs;
        const url = `wss://${host}:${port}/v1.${minor}?user=oper&auth=${this.client.auth}`;
        const socket = this.socket = new WebSocket(url, {
            agent: transport.agent, maxPayload: this.owner.maxBytes, autoPong: false,
            perMessageDeflate: false, followRedirects: false, handshakeTimeout: timeoutMs
        });
        let verified = false;
        socket.on("upgrade", response => { verified = transport.verified.has(response.socket); });
        socket.on("message", (bytes, binary) => this.receive(bytes, binary));
        socket.on("error", error => this.stop(error.code?.startsWith?.("tls_")
            ? failure(error.code, "Advatek device TLS verification failed")
            : failure("transport_error", "Could not maintain WebSocket connection")));
        socket.on("close", code => this.stop(code === 4001
            ? failure("authentication_failed", "Check Operator access and password")
            : failure("disconnected", "WebSocket disconnected")));
        const expire = () => this.stop(failure("timeout", "WebSocket connection deadline exceeded"));
        const timer = setTimeout(expire, timeoutMs);
        try {
            await Promise.race([new Promise(resolve => socket.once("open", resolve)), this.ended]);
            if (performance.now() >= deadline) expire();
            if (this.error) throw this.error;
            if (!verified) throw failure("tls_verifier", "WebSocket requires a verified device connection");
        } finally { clearTimeout(timer); }
    }

    async checkIdle() {
        if (!this.ready || this.client.busy || this.client.acquiringCue || this.pending || performance.now() - this.lastReply < IDLE_MS) return;
        try {
            // PixLite does not support WebSocket Ping frames.
            await this.client.session("idle", undefined, async () => {
                const result = await this.send(this.client.requestBody("statusRead", { path: ["mode"] }), false);
                if (!record(result.status)) throw failure("protocol_error", "Missing status");
            });
        } catch (error) { this.stop(error); }
    }

    async run() {
        const client = this.client;
        const transport = client.transferTransport(this.abort.signal);
        try {
            const version = await client.exchange("/ver", undefined, false, this.abort.signal, { transport });
            if (this.error) throw this.error;
            const minor = client.negotiate(version, "snapshot");
            await this.open(transport, minor);
            // HTTP 101 precedes Operator authentication. Require a correlated
            // read on this very socket before admitting commands.
            client.checkIdentity(await this.send(client.requestBody("constantRead", { path: ["dev.macAddr"] }), false));
            if (this.error) throw this.error;
            this.info = { version, minor };
            this.ready = true;
            this.idle = setInterval(() => this.checkIdle(), IDLE_MS);
            this.owner.connected();
            await this.ended;
        } catch (error) {
            this.stop(error instanceof PixLiteError ? error : failure("transport_error", "WebSocket setup failed"));
        } finally {
            await transport.close();
        }
        return this.error;
    }
}

class OperatorSocket {
    constructor(client, parseResponse, maxBytes) {
        this.client = client;
        this.parseResponse = parseResponse;
        this.maxBytes = maxBytes;
        this.listeners = new Set();
        this.state = "connecting";
        this.delay = 1000;
    }

    update(state) {
        this.state = state;
        for (const listener of this.listeners) listener(state);
    }

    connected() {
        this.delay = 1000;
        this.update("ready");
    }

    start() {
        if (this.client.closed || this.client.cleanupIncomplete || this.task || this.timer || this.blocked) return;
        this.stopping = false;
        if (this.client.busy) return this.retry();
        this.update("connecting");
        const connection = this.connection = new Connection(this);
        this.task = connection.run().catch(() => failure("cleanup_incomplete", "WebSocket cleanup failed")).then(error => {
            this.task = undefined;
            this.connection = undefined;
            if (error.code === "cleanup_incomplete") this.client.cleanupIncomplete = true;
            if (this.stopping || this.client.closed) return;
            this.blocked = terminal.has(error.code) || this.client.cleanupIncomplete;
            if (this.blocked) this.reason = error;
            this.update(error.code);
            if (!this.blocked) this.retry();
        });
    }

    retry() {
        this.timer = setTimeout(() => { this.timer = undefined; this.start(); }, this.delay);
        this.delay = Math.min(this.delay * 2, 30000);
    }

    context() {
        if (this.reason) throw new PixLiteError(this.reason.code, this.reason.message, "rejected", this.reason.apiCode);
        const session = this.connection;
        if (!session?.ready) throw new PixLiteError("not_ready", "Wait for WebSocket ready before sending a new input");
        if (performance.now() - session.lastReply > 3 * IDLE_MS) {
            session.stop(failure("timeout", "WebSocket status is stale"));
            throw new PixLiteError("not_ready", "WebSocket status is stale");
        }
        return session.info;
    }

    request(body, write, signal, expiresAt, dispatchBy) {
        this.context();
        return this.connection.send(body, write, signal, expiresAt, dispatchBy);
    }

    async close() {
        this.stopping = true;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.listeners.clear();
        this.connection?.stop(failure("cancelled", "Controller closed"));
        await this.task;
        if (this.client.cleanupIncomplete) throw failure("cleanup_incomplete", "WebSocket cleanup did not complete");
        this.state = "closed";
        this.reason = undefined;
        this.blocked = false;
    }
}

module.exports = { OperatorSocket };

