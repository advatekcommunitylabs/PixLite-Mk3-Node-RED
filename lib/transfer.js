"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { PixLiteError, record, filename, integer } = require("./controls");

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
function mediaName(value) {
    return filename(value, typeof value === "string" && value.endsWith(".pl") ? ".pl" : ".scn");
}
function catalogue(result) {
    if (!Array.isArray(result.files) || result.files.length > 10000 || result.files.some(file => !record(file) ||
        typeof file.file !== "string" || file.file.length > 255 || !Number.isSafeInteger(file.size) || file.size < 0)) {
        throw new PixLiteError("protocol_error", "Invalid file catalogue", "failed");
    }
    return result.files;
}
function dependencies(file, bytes) {
    if (!file.endsWith(".pl")) return [];
    let parsed;
    try { parsed = JSON.parse(bytes.toString("utf8")); } catch { throw new PixLiteError("invalid_input", "Playlist must contain valid JSON"); }
    const scenes = Array.isArray(parsed) ? parsed : record(parsed) ? parsed.scenes : undefined;
    if (!Array.isArray(scenes) || scenes.length === 0 || scenes.length > 4096) throw new PixLiteError("invalid_input", "Playlist must contain between 1 and 4096 items");
    const names = new Set();
    for (const scene of scenes) {
        if (!record(scene) || !["File", "Color", "Freeze", "Blank"].includes(scene.op)) throw new PixLiteError("invalid_input", "Unsupported playlist item");
        if (scene.op === "File") names.add(filename(scene.file, ".scn"));
    }
    return [...names];
}

async function transfer(client, options, input, signal, progress = () => {}) {
    const action = options.action, file = mediaName(options.file);
    if (!["upload", "download"].includes(action)) throw new PixLiteError("invalid_input", "Choose upload or download");
    if (!client.options.secure) throw new PixLiteError("invalid_config", "File transfer requires verified HTTPS");
    const maxBytes = integer(options.maxBytes ?? 16 * 1024 * 1024, 1, MAX_FILE_BYTES, "File size limit");
    const timeoutMs = integer(options.timeoutMs ?? 120000, 100, 600000, "Transfer deadline (ms)");
    const expectedSha256 = options.expectedSha256;
    if (expectedSha256 !== undefined && (typeof expectedSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(expectedSha256))) {
        throw new PixLiteError("invalid_input", "Expected SHA-256 must contain exactly 64 hexadecimal characters");
    }
    if (action === "upload" && (!Buffer.isBuffer(input) || input.length === 0 || input.length > maxBytes)) {
        throw new PixLiteError("invalid_input", "Supply a nonempty Buffer within the configured file size limit");
    }
    // Caller-owned Buffers may be changed immediately after an input is delivered.
    const bytes = action === "upload" ? Buffer.from(input) : undefined;
    if (bytes && expectedSha256 && digest(bytes) !== expectedSha256.toLowerCase()) throw new PixLiteError("source_hash_mismatch", "Source SHA-256 does not match the expected file");
    const required = action === "upload" ? dependencies(file, bytes) : [];
    const jobId = randomUUID(), abort = new AbortController();
    const deadline = performance.now() + timeoutMs;
    const cancel = () => abort.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(cancel, timeoutMs);
    let stage = "preflight", acknowledgedBytes = 0, totalBytes = bytes?.length ?? null, started = false;
    const event = (next, extra = {}) => {
        stage = next;
        if ((!signal?.aborted || next === "cancelled") && !client.closed) progress({ jobId, action, file: client.safe(file), stage,
            acknowledgedBytes, totalBytes, ...extra });
    };
    const check = () => {
        if (abort.signal.aborted || performance.now() >= deadline || client.closed) {
            throw new PixLiteError(signal?.aborted || client.closed ? "cancelled" : "timeout", "File transfer stopped before completion", started ? "unknown" : "failed");
        }
    };
    try {
        event("preflight");
        const transport = client.transferTransport(abort.signal, { upload: action === "upload" });
        let result;
        try { result = await client.session("transfer", abort.signal, async ({ minor }) => {
            check();
            const api = (req, params, write = false) => { check(); return client.api(req, params, write, abort.signal, minor, transport); };
            const download = () => {
                check();
                return client.exchange(client.apiPath(minor, transport, `microsd/${encodeURIComponent(file)}`),
                    undefined, false, abort.signal, { transport, binaryResponse: true, maxBytes,
                        onBytes: action === "download" ? count => { acknowledgedBytes = count; event("downloading"); } : undefined });
            };
                const files = catalogue(await api("fileList", { pattern: ["*"] }));
                const existing = files.filter(entry => entry.file.toLowerCase() === file.toLowerCase());
                if (action === "upload" && existing.length) throw new PixLiteError("file_exists", "A file with this name already exists; choose a unique name");
                if (action === "download") {
                    if (existing.length !== 1 || existing[0].file !== file) throw new PixLiteError("file_missing", "Exact file is not uniquely present on the controller");
                    totalBytes = existing[0].size;
                    if (totalBytes > maxBytes) throw new PixLiteError("file_too_large", "File exceeds the configured size limit");
                    event("downloading");
                    const received = await download(); check();
                    if (received.length !== totalBytes) throw new PixLiteError("verification_failed", "Downloaded file size does not match the catalogue", "failed");
                    acknowledgedBytes = received.length;
                    const sha256 = digest(received);
                    check();
                    if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) throw new PixLiteError("verification_failed", "Downloaded SHA-256 does not match the expected file", "failed");
                    return { bytes: received, jobId, action, file, size: received.length, sha256,
                        outcome: expectedSha256 ? "verified" : "downloaded", verification: expectedSha256 ? "expected-sha256" : "catalogue-size", api: `v1.${minor}` };
                }
                for (const name of required) if (files.filter(entry => entry.file === name && entry.size > 0).length !== 1) {
                    throw new PixLiteError("missing_dependency", "A playlist scene is missing or empty on this controller");
                }
                const status = await api("statusRead", { path: [""] });
                if (!record(status.status) || status.status.mode === "record" || !Array.isArray(status.status.store) ||
                    !status.status.store.some(store => record(store) && store.typ === "MicroSD" && store.fs === "FAT32" &&
                        Number.isSafeInteger(store.avail) && store.avail >= bytes.length)) {
                    throw new PixLiteError("storage_unavailable", "Check microSD card, free space, filesystem and recording state");
                }
                check();
                const start = await api("fileUpldStart", { file, size: bytes.length }, true);
                started = true;
                const blockLen = start.blockLen;
                if (!Number.isSafeInteger(blockLen) || blockLen < 1 || blockLen > 1024 * 1024 || Math.ceil(bytes.length / blockLen) > 65536) {
                    throw new PixLiteError("protocol_error", "Controller returned an unsupported block size", "unknown");
                }
                let nextBlockBy = performance.now() + 5000;
                event("uploading");
                for (let offset = 0; offset < bytes.length; offset += blockLen) {
                    check();
                    if (performance.now() >= nextBlockBy) throw new PixLiteError("timeout", "Upload inter-block deadline exceeded", "unknown");
                    client.id = client.id === 4294967295 ? 1 : client.id + 1;
                    const chunk = bytes.subarray(offset, offset + blockLen), body = Buffer.alloc(24 + chunk.length);
                    body.write("fileUpldBlock", 0, "ascii"); body.writeUInt32BE(client.id, 16); body.writeUInt32BE(offset, 20); chunk.copy(body, 24);
                    await client.exchange(client.apiPath(minor, transport), body, true, abort.signal,
                        { transport, expected: { req: "fileUpldBlock", id: client.id }, blockAck: true, notAfter: nextBlockBy });
                    check(); nextBlockBy = performance.now() + 5000;
                    acknowledgedBytes += chunk.length;
                    event("uploading");
                }
                event("verifying");
                const final = catalogue(await api("fileList", { pattern: ["*"] }));
                const entries = final.filter(entry => entry.file.toLowerCase() === file.toLowerCase());
                if (entries.length !== 1 || entries[0].file !== file || entries[0].size !== bytes.length) throw new PixLiteError("verification_failed", "Uploaded catalogue entry does not match the source", "unknown");
                const received = await download(); check();
                if (!received.equals(bytes)) throw new PixLiteError("verification_failed", "Uploaded bytes do not match the source", "unknown");
                const sha256 = digest(bytes); check();
                return { jobId, action, file, size: bytes.length, sha256, outcome: "verified", verification: "readback-bytes", api: `v1.${minor}` };
        }, transport); } finally { await transport.close(); }
        check(); event(action === "upload" ? "ready" : "complete", { sha256: result.sha256 }); check();
        return result;
    } catch (error) {
        const failure = error instanceof PixLiteError ? error : new PixLiteError("transfer_failed", "File transfer failed", started ? "unknown" : "failed");
        if (started) failure.outcome = "unknown";
        failure.transfer = { jobId, action, file: client.safe(file), stage, acknowledgedBytes, totalBytes,
            outcome: failure.outcome, code: failure.code, partialPossible: started || failure.outcome === "unknown" };
        try { event(signal?.aborted ? "cancelled" : "failed", { code: failure.code, outcome: failure.outcome, partialPossible: failure.transfer.partialPossible }); }
        catch { /* Preserve the original failure when its progress sink also fails. */ }
        throw failure;
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", cancel); }
}

module.exports = { transfer, mediaName, dependencies, MAX_FILE_BYTES };
