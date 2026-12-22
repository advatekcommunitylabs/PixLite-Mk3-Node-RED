"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { createHash } = require("node:crypto");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { PixLiteClient } = require(path.join(root, "lib/client"));
const { transfer, dependencies } = require(path.join(root, "lib/transfer"));
const { fileMock } = require("./file-mock");
const { command } = require(path.join(root, "lib/controls"));

describe("Verified file transfer", function() {
    let server, client;
    beforeEach(async () => {
        server = await fileMock();
        client = new PixLiteClient({ host: "127.0.0.1", port: server.port, secure: true, ca: server.ca, password: "transfer-fixture", allowUpload: true, timeoutMs: 800 });
    });
    afterEach(async () => { client.close(); await server.close(); });
    const options = extra => ({ action: "upload", file: "New.scn", ...extra });
    it("requires explicit upload setup before making a device request", async () => {
        const disabled = new PixLiteClient({ ...client.options, allowUpload: false, uploadPassword: "administrator-fixture" });
        try {
            await assert.rejects(transfer(disabled, options(), Buffer.from("scene")), { code: "upload_disabled" });
            assert.equal(server.requests.length, 0);
        } finally { disabled.close(); }
    });
    it("requires the separate Administrator password when the firmware requests it", async () => {
        server.administratorAuthRequired = true;
        await assert.rejects(transfer(client, options(), Buffer.from("scene")), { code: "administrator_credentials_required" });
        assert.deepEqual(server.requests.map(request => request.url), ["/ver"]);
    });
    it("limits Administrator credentials to the upload and its verification", async () => {
        const password = "administrator-fixture";
        const protectedClient = new PixLiteClient({ ...client.options, uploadPassword: password });
        server.administratorAuthRequired = true;
        const roles = [];
        server.hook = (entry, request) => {
            if (entry.user) {
                const auth = new URL(request.url, "https://localhost").searchParams.get("auth");
                const suppliedPassword = entry.user === "admin" ? password : client.options.password;
                roles.push({ user: entry.user, authMatched: auth === createHash("sha256").update(suppliedPassword).digest("base64url") });
            }
            return false;
        };
        try {
            const result = await transfer(protectedClient, options(), Buffer.from("scene"));
            assert.equal(result.outcome, "verified");
            assert(roles.length > 0 && roles.every(role => role.user === "admin" && role.authMatched));
            roles.length = 0;
            await transfer(protectedClient, options({ action: "download" }));
            assert(roles.length > 0 && roles.every(role => role.user === "oper" && role.authMatched));
            assert.equal(protectedClient.safe(password), "[redacted]");
        } finally { protectedClient.close(); }
    });
    it("snapshots exact binary bytes, keeps the verified job connection, and proves readback", async () => {
        const source = Buffer.from("transfer-fixture\0\xff with arbitrary binary bytes"), original = Buffer.from(source), events = [];
        const operation = transfer(client, options(), source, undefined, event => events.push(event));
        source.fill(0);
        const result = await operation;
        assert(server.files.get("New.scn").equals(original)); assert.equal(result.outcome, "verified");
        assert.equal(result.sha256, createHash("sha256").update(original).digest("hex"));
        assert.equal(events.at(-1).stage, "ready"); assert.equal(events.at(-1).acknowledgedBytes, original.length);
        const blocks = server.requests.filter(r => r.body?.req === "fileUpldBlock");
        assert.deepEqual(blocks.map(r => r.body.offset), [0, 16, 32]);
        assert(blocks.every(r => r.raw.subarray(13, 16).equals(Buffer.alloc(3))));
        assert.equal(server.connections, 1); assert.equal(client.transports.size, 0); assert.equal(client.active.size, 0);
    });
    it("downloads an exact Buffer without running text redaction", async () => {
        const bytes = Buffer.from("transfer-fixture\0\xff"); server.files.set("Data.scn", bytes);
        const events = [], result = await transfer(client, options({ action: "download", file: "Data.scn" }), undefined, undefined, e => events.push(e));
        assert(result.bytes.equals(bytes)); assert.equal(events.at(-1).stage, "complete");
        assert.equal(result.verification, "catalogue-size"); assert.equal(result.outcome, "downloaded");
    });
    it("checks a supplied expected SHA-256 on source and downloaded bytes", async () => {
        const expected = createHash("sha256").update(server.files.get("Existing.scn")).digest("hex");
        const result = await transfer(client, options({ action: "download", file: "Existing.scn", expectedSha256: expected }), undefined);
        assert.equal(result.verification, "expected-sha256"); assert.equal(result.outcome, "verified");
        await assert.rejects(transfer(client, options({ action: "download", file: "Existing.scn", expectedSha256: "0".repeat(64) }), undefined), { code: "verification_failed" });
        const before = server.requests.length;
        await assert.rejects(transfer(client, options({ expectedSha256: "0".repeat(64) }), Buffer.from("source")), { code: "source_hash_mismatch" });
        assert.equal(server.requests.length, before);
    });
    it("settles a throwing download progress callback instead of throwing from the stream", async () => {
        await assert.rejects(transfer(client, options({ action: "download", file: "Existing.scn" }), undefined, undefined, e => {
            if (e.acknowledgedBytes > 0) throw Error("consumer failure");
        }), { code: "progress_error" });
        assert.equal(client.active.size, 0); assert.equal(client.transports.size, 0);
    });
    for (const file of ["Existing.scn", "existing.scn"]) it("refuses an existing name: " + file, async () => {
        await assert.rejects(transfer(client, options({ file }), Buffer.from("new")), { code: "file_exists", outcome: "rejected" });
        assert(!server.requests.some(r => r.body?.req === "fileUpldStart"));
    });
    for (const file of ["../bad.scn", "file.scn?x", "x.txt", "x\n.scn", "a".repeat(64) + ".scn"]) it("rejects unsafe file input without traffic: " + JSON.stringify(file), async () => {
        await assert.rejects(transfer(client, options({ file }), Buffer.from("x")), { code: "invalid_input" }); assert.equal(server.requests.length, 0);
    });
    for (const bytes of [undefined, "text", Buffer.alloc(0), Buffer.alloc(11)]) it("rejects empty/nonbinary/oversized input before traffic", async () => {
        await assert.rejects(transfer(client, options({ maxBytes: 10 }), bytes), { code: "invalid_input" }); assert.equal(server.requests.length, 0);
    });
    it("refuses plaintext even when saved explicitly on the controller", async () => {
        client.options.secure = false;
        await assert.rejects(transfer(client, options(), Buffer.from("x")), { code: "invalid_config" }); assert.equal(server.requests.length, 0);
    });
    it("checks playlist dependencies before upload and accepts both documented containers", async () => {
        const scene = { op: "File", file: "Missing.scn", cnt: 1 };
        assert.deepEqual(dependencies("x.pl", Buffer.from(JSON.stringify([scene]))), ["Missing.scn"]);
        await assert.rejects(transfer(client, options({ file: "Show.pl" }), Buffer.from(JSON.stringify({ scenes: [scene] }))), { code: "missing_dependency" });
        assert(!server.requests.some(r => r.body?.req === "fileUpldStart"));
        scene.file = "Existing.scn";
        const result = await transfer(client, options({ file: "Show.pl" }), Buffer.from(JSON.stringify({ attr: "v", scenes: [scene] })));
        assert.equal(result.outcome, "verified");
    });
    for (const blockLen of [0, -1, "16", 1.2, 1048577]) it("retains unknown after an invalid acknowledged upload block size " + blockLen, async () => {
        server.blockLen = blockLen;
        await assert.rejects(transfer(client, options(), Buffer.from("x")), e => e.code === "protocol_error" && e.outcome === "unknown" && e.transfer.partialPossible);
        assert.equal(server.requests.filter(r => r.body?.req === "fileUpldStart").length, 1);
    });
    for (const acknowledgement of ["wrong-id", "result", "error"]) it("never replays a block after " + acknowledgement, async () => {
        server.hook = (entry, req, res, json) => {
            if (entry.body?.req !== "fileUpldBlock") return false;
            json({ resp: "fileUpldBlock", id: entry.body.id + (acknowledgement === "wrong-id" ? 1 : 0),
                ...(acknowledgement === "result" ? { result: {} } : acknowledgement === "error" ? { err: { code: 7 } } : {}) }); return true;
        };
        await assert.rejects(transfer(client, options(), Buffer.alloc(40)), e => e.outcome === "unknown");
        assert.equal(server.requests.filter(r => r.body?.req === "fileUpldBlock").length, 1);
        assert(!server.requests.some(r => /Delete|Rename|mode/.test(r.body?.req || "")));
    });
    it("cancels a stalled block without retry and releases its exclusive lock", async () => {
        const abort = new AbortController();
        server.hook = entry => { if (entry.body?.req === "fileUpldBlock") { abort.abort(); return true; } return false; };
        await assert.rejects(transfer(client, options(), Buffer.alloc(40), abort.signal), e => e.outcome === "unknown");
        assert.equal(client.busy, false); assert.equal(client.active.size, 0); assert.equal(client.transports.size, 0);
    });
    it("bounds the whole job while a block is stalled", async () => {
        server.hook = entry => entry.body?.req === "fileUpldBlock";
        await assert.rejects(transfer(client, options({ timeoutMs: 150 }), Buffer.alloc(40)), e => e.outcome === "unknown");
    });
    it("fails byte verification without automatic repair or deletion", async () => {
        server.hook = (entry, req, res) => {
            if (!entry.url.includes("/microsd/")) return false;
            res.setHeader("Content-Length", 4); res.end("bad!"); return true;
        };
        await assert.rejects(transfer(client, options(), Buffer.from("good")), { code: "verification_failed", outcome: "unknown" });
        assert.equal(server.requests.filter(r => r.body?.req === "fileUpldStart").length, 1);
    });
    for (const fault of ["redirect", "encoding", "too-large", "truncated"]) it("rejects binary response " + fault, async () => {
        server.hook = (entry, req, res) => {
            if (!entry.url.includes("/microsd/")) return false;
            if (fault === "redirect") { res.writeHead(302, { Location: "/other" }); res.end(); }
            if (fault === "encoding") { res.setHeader("Content-Encoding", "gzip"); res.end("bytes"); }
            if (fault === "too-large") { res.setHeader("Content-Length", 101); res.end("x".repeat(101)); }
            if (fault === "truncated") { res.setHeader("Content-Length", 100); res.write("short"); res.destroy(); }
            return true;
        };
        await assert.rejects(transfer(client, options({ action: "download", file: "Existing.scn", maxBytes: 100 }), undefined));
        assert(!server.requests.some(r => r.url === "/other"));
    });
    it("isolates two controllers and rejects conflicting work without a queue", async () => {
        const other = await fileMock(), second = new PixLiteClient({ host: "127.0.0.1", port: other.port, secure: true, ca: other.ca, password: "", allowUpload: true, timeoutMs: 500 });
        try {
            let entered; const blockEntered = new Promise(resolve => { entered = resolve; });
            const abort = new AbortController();
            server.hook = entry => { if (entry.body?.req === "fileUpldBlock") { entered(); return true; } return false; };
            const first = transfer(client, options(), Buffer.alloc(32), abort.signal); const rejected = first.catch(e => e);
            await blockEntered;
            await assert.rejects(client.run(command("pause", {})), { code: "busy" });
            const result = await transfer(second, options(), Buffer.from("second")); assert.equal(result.outcome, "verified");
            abort.abort(); assert.equal((await rejected).outcome, "unknown");
            assert(!server.files.has("New.scn")); assert(other.files.has("New.scn"));
        } finally { second.close(); await other.close(); }
    });
});
