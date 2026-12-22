"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");
const { PixLiteClient } = require(path.join(root, "lib/client"));
const { command, read } = require(path.join(root, "lib/controls"));
const { mock } = require("./mock");

const PASSWORD = "tls-profile-adapter-fixture-only";
const OPENSSL = process.env.PIXLITE_TEST_OPENSSL || (process.platform === "win32" ?
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe" : "/usr/bin/openssl");
// Allow the verifier's own 5 s bound to classify failures. Short request
// deadlines have separate lifecycle tests and can legitimately win this race.
const base = { host: "127.0.0.1", port: 4443, secure: true, timeoutMs: 7000,
    password: PASSWORD, expectedMac: "AA:BB:CC:DD:EE:FF", tlsProfile: "advatek", opensslPath: OPENSSL };

describe("Explicit Advatek TLS client integration", function() {
    this.timeout(10000);
    for (const [label, overrides] of [
        ["an unsupported profile", { tlsProfile: "verify-off" }],
        ["a boolean profile", { tlsProfile: true }],
        ["a missing expected identity", { expectedMac: "" }],
        ["a missing verifier", { opensslPath: "" }],
        ["a PATH-based verifier", { opensslPath: "openssl" }],
        ["an unrelated supplied CA", { ca: "not the authenticated device root" }]
    ]) {
        it(`rejects ${label} during configuration`, function() {
            assert.throws(() => new PixLiteClient({ ...base, ...overrides }), { code: "invalid_config" });
        });
    }

    it("constructs and closes an Advatek configuration without executing its verifier", function() {
        const client = new PixLiteClient({ ...base, opensslPath: path.resolve(".local/does-not-exist-openssl") });
        client.close();
        assert.equal(client.active.size, 0);
        assert.equal(client.transports.size, 0);
    });

    it("rejects a missing verifier before reaching an HTTP server, without fallback", async function() {
        const server = await mock();
        const client = new PixLiteClient({ ...base, port: server.port,
            opensslPath: path.resolve(".local/does-not-exist-openssl") });
        try {
            await assert.rejects(client.run(command("pause", {})), { code: "tls_verifier", outcome: "failed" });
            assert.equal(server.requests.length, 0);
            assert.equal(client.active.size, 0);
            assert.equal(client.transports.size, 0);
        } finally { client.close(); await server.close(); }
    });

    it("keeps an unrelated TLS peer private before HTTP or credentials", async function() {
        const server = await mock({ key: readFileSync(".local/tls/key.pem"), cert: readFileSync(".local/tls/cert.pem") });
        const client = new PixLiteClient({ ...base, port: server.port });
        try {
            await assert.rejects(client.run(command("pause", {})), error => {
                assert.equal(error.code, "tls_identity");
                assert.equal(error.outcome, "failed");
                assert(!JSON.stringify(error).includes(PASSWORD));
                return true;
            });
            assert.equal(server.requests.length, 0);
            assert.equal(client.active.size, 0);
            assert.equal(client.transports.size, 0);
        } finally { client.close(); await server.close(); }
    });

    it("keeps HTTP explicit when an inactive TLS profile is saved", async function() {
        const server = await mock();
        const client = new PixLiteClient({ ...base, secure: false, port: server.port, opensslPath: "" });
        try {
            assert.equal((await client.run(read("status"))).pixlite.outcome, "observed");
            assert.equal(server.requests[0].url, "/ver");
        } finally { client.close(); await server.close(); }
    });
});
