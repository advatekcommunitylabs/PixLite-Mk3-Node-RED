"use strict";

const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const OPENSSL = process.env.PIXLITE_TEST_OPENSSL ||
    (process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\openssl.exe" : "/usr/bin/openssl");
const FIXTURE_BASE = path.resolve(__dirname, "../.local/advatek-tls");
fs.mkdirSync(FIXTURE_BASE, { recursive: true });
// Isolate concurrent test runs so they cannot overwrite one another's key material.
const DIRECTORY = fs.mkdtempSync(path.join(FIXTURE_BASE, "run-"));
const MAC = "001122334455";
let fixture;

function run(args) {
    return childProcess.execFileSync(OPENSSL, args, { cwd: DIRECTORY, windowsHide: true, stdio: "pipe" });
}
function read(name) { return fs.readFileSync(path.join(DIRECTORY, name)); }

function makeFixtures() {
    fs.mkdirSync(DIRECTORY, { recursive: true });
    const rootBase = ["req", "-new", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
        "-days", "2", "-subj", "/CN=Synthetic root", "-addext", "basicConstraints=critical,CA:TRUE,pathlen:1",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign"];
    run([...rootBase, "-keyout", "root.key", "-out", "root.pem"]);
    run([...rootBase, "-keyout", "foreign-root.key", "-out", "foreign-root.pem"]);
    run(["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "issuer.key",
        "-out", "issuer.csr", "-subj", "/CN=Synthetic issuer"]);
    const issuerExt = "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n";
    const issue = (name, issuer, extension, { days = 2, before, after, csr = "leaf.csr" } = {}) => {
        fs.writeFileSync(path.join(DIRECTORY, name + ".ext"), extension);
        run(["x509", "-req", "-in", csr, "-CA", issuer + ".pem", "-CAkey", issuer + ".key", "-set_serial", String(++serial),
            "-days", String(days), "-extfile", name + ".ext", "-out", name + ".pem",
            ...(before ? ["-not_before", before] : []), ...(after ? ["-not_after", after] : [])]);
    };
    let serial = 10;
    issue("issuer", "root", issuerExt, { csr: "issuer.csr" });
    issue("issuer-purpose", "root", issuerExt + "extendedKeyUsage=clientAuth\n", { csr: "issuer.csr" });
    issue("issuer-expired", "root", issuerExt, { csr: "issuer.csr", before: "20000101000000Z", after: "20000102000000Z" });
    issue("issuer-future", "root", issuerExt, { csr: "issuer.csr", before: "20990101000000Z", after: "20990102000000Z" });
    issue("issuer-critical", "root", issuerExt + "1.2.3.4=critical,DER:01:01:FF\n", { csr: "issuer.csr" });
    issue("issuer-policy", "root", issuerExt + "policyConstraints=critical,requireExplicitPolicy:0\ncertificatePolicies=1.2.3.4\n", { csr: "issuer.csr" });
    issue("issuer-name", "root", issuerExt + "nameConstraints=critical,excluded;dirName:blocked\n[blocked]\nCN=" + MAC + "\n", { csr: "issuer.csr" });
    issue("issuer-nonca", "root", issuerExt.replace("CA:TRUE,pathlen:0", "CA:FALSE").replace("keyCertSign,cRLSign", "digitalSignature"), { csr: "issuer.csr" });
    issue("issuer-badusage", "root", issuerExt.replace("keyCertSign,cRLSign", "digitalSignature"), { csr: "issuer.csr" });
    issue("foreign-issuer", "foreign-root", issuerExt, { csr: "issuer.csr" });
    fs.copyFileSync(path.join(DIRECTORY, "issuer.key"), path.join(DIRECTORY, "foreign-issuer.key"));
    run(["req", "-new", "-newkey", "rsa:1024", "-nodes", "-keyout", "weak-issuer.key", "-out", "weak-issuer.csr", "-subj", "/CN=Weak issuer"]);
    issue("weak-issuer", "root", issuerExt, { csr: "weak-issuer.csr" });
    // A new self-signed root with the same key and stricter path length makes
    // the existing intermediate exceed that root's permitted path length.
    run(["req", "-new", "-x509", "-key", "root.key", "-out", "root-pathzero.pem", "-days", "2", "-subj", "/CN=Synthetic root",
        "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
    run(["x509", "-in", "root.pem", "-key", "root.key", "-out", "root-expired.pem", "-not_before", "20000101000000Z", "-not_after", "20000102000000Z"]);
    run(["x509", "-in", "root.pem", "-key", "root.key", "-out", "root-future.pem", "-not_before", "20990101000000Z", "-not_after", "20990102000000Z"]);
    for (const [name, subject] of [["leaf", "/CN=" + MAC], ["other", "/CN=AABBCCDDEEFF"], ["missing", "/O=Fixture"], ["duplicate", "/CN=" + MAC + "/CN=" + MAC]]) {
        run(["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", name + ".key",
            "-out", name + ".csr", "-subj", subject]);
    }
    const leafExt = "basicConstraints=critical,CA:FALSE\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\nextendedKeyUsage=2.5.29.37.0\n";
    issue("valid", "issuer", leafExt);
    issue("other", "issuer", leafExt, { csr: "other.csr" });
    issue("missing", "issuer", leafExt, { csr: "missing.csr" });
    issue("duplicate", "issuer", leafExt, { csr: "duplicate.csr" });
    issue("expired", "issuer", leafExt, { before: "20000101000000Z", after: "20000102000000Z" });
    issue("future", "issuer", leafExt, { before: "20990101000000Z", after: "20990102000000Z" });
    issue("purpose", "issuer", leafExt.replace("2.5.29.37.0", "clientAuth"));
    issue("modern", "issuer", leafExt.replace("2.5.29.37.0", "serverAuth"));
    issue("keyusage", "issuer", leafExt + "keyUsage=critical,cRLSign\n");
    issue("netscape", "issuer", leafExt + "nsCertType=client\n");
    issue("san", "issuer", leafExt + "subjectAltName=DNS:" + MAC + "\n");
    issue("critical", "issuer", leafExt + "1.2.3.4=critical,DER:01:01:FF\n");
    issue("foreign", "foreign-issuer", leafExt);
    issue("weak", "weak-issuer", leafExt);
    issue("oversized", "issuer", leafExt + "1.2.3.5=DER:04:82:40:00:" + "00:".repeat(16383) + "00\n");
    return { root: read("root.pem"), issuer: read("issuer.pem"), key: read("leaf.key"),
        cert(name = "valid", issuer = "issuer") { return Buffer.concat([read(name + ".pem"), read(issuer + ".pem")]); } };
}

module.exports = { OPENSSL, MAC, DIRECTORY, read, fixtures() { return fixture ??= makeFixtures(); } };
