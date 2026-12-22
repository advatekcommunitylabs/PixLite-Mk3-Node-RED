"use strict";

const { mkdirSync, existsSync, readFileSync } = require("node:fs");
const { X509Certificate } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");

const directory = join(process.cwd(), ".local", "tls");
mkdirSync(directory, { recursive: true });
const gitOpenSSL = "C:\\Program Files\\Git\\usr\\bin\\openssl.exe";
const executable = process.env.PIXLITE_TEST_OPENSSL || (process.platform === "win32" && existsSync(gitOpenSSL) ? gitOpenSSL : "openssl");
for (const [prefix, altName, purpose] of [
    ["", "IP:127.0.0.1,DNS:localhost", "serverAuth"],
    ["client-only-", "IP:127.0.0.1,DNS:localhost", "clientAuth"],
    ["wrong-host-", "DNS:fixture.invalid", "serverAuth"]
]) {
    const certificatePath = join(directory, `${prefix}cert.pem`);
    const keyPath = join(directory, `${prefix}key.pem`);
    let valid = false;
    try {
        const certificate = new X509Certificate(readFileSync(certificatePath));
        valid = existsSync(keyPath) && Date.parse(certificate.validTo) > Date.now() + 3600000;
    } catch { /* Missing or unreadable fixtures are regenerated. */ }
    if (!valid) {
        execFileSync(executable, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath,
            "-out", certificatePath, "-days", "2", "-subj", "/CN=localhost",
            "-addext", `subjectAltName=${altName}`, "-addext", `extendedKeyUsage=${purpose}`], { stdio: "ignore", windowsHide: true });
    }
}
// Re-sign a disposable fixture with an already expired notAfter. Never change
// the machine clock or install any of these certificates in the trust store.
execFileSync(executable, ["x509", "-in", join(directory, "cert.pem"), "-key", join(directory, "key.pem"),
    "-out", join(directory, "expired-cert.pem"), "-not_before", "20000101000000Z",
    "-not_after", "20000102000000Z"], { stdio: "ignore", windowsHide: true });
console.log("Disposable loopback TLS fixtures ready in ignored .local/tls");
