"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { startMock, PASSWORD } = require("./mock-controller");
const { fileMock } = require("../test/file-mock");
const execute = promisify(execFile);
const repository = path.resolve(__dirname, "..");
const PORT = 19887;
const MOCK_PORTS = [60201, 60202, 60203];

async function reviewFlows() {
    const flows = [];
    const ids = new Map();
    const controllers = new Map();
    for (const file of (await fs.readdir(path.join(repository, "examples"))).filter(f => f.endsWith(".json")).sort()) {
        const example = JSON.parse(await fs.readFile(path.join(repository, "examples", file), "utf8"));
        for (const node of example) {
            if (node.type === "pixlite-controller") {
                assert.equal(node.host, "");
                assert.equal(node.secure, true);
                assert.equal(node.tlsProfile, "advatek");
                assert.equal(node.port, 4443);
                assert.equal(node.expectedMac, "");
                const index = node.id.endsWith("-e16") ? 1 : 0;
                const fileTransfer = node.id === "pixlite-transfer-controller";
                const id = fileTransfer ? "review-transfer" : "review-controller-" + index;
                ids.set(node.id, id);
                if (!controllers.has(id)) controllers.set(id, { ...node, id,
                    name: node.name + " (simulation)", host: "127.0.0.1", port: MOCK_PORTS[index],
                    secure: false, tlsProfile: "standard", expectedMac: "AA:BB:CC:DD:EE:0" + (index + 1),
                    credentials: { password: PASSWORD }, ...(fileTransfer ? { port: MOCK_PORTS[2], secure: true,
                        tlsProfile: "standard", expectedMac: "", ca: await fs.readFile(path.join(repository, ".local/tls/cert.pem"), "utf8") } : {}) });
            } else {
                if (node.type === "inject") {
                    assert.equal(node.once, false);
                    assert.equal(node.repeat, "");
                }
                flows.push(node);
            }
        }
    }
    for (const node of flows) if (node.controller) {
        assert(ids.has(node.controller));
        node.controller = ids.get(node.controller);
    }
    return [...controllers.values(), ...flows];
}

async function startReview() {
    assert.equal(Number(process.versions.node.split(".")[0]), 24, "Use the documented Node.js 24 runtime");
    assert.equal(JSON.parse(await fs.readFile(path.join(repository, "node_modules/node-red/package.json"), "utf8")).version, "5.0.9");
    assert(process.env.npm_execpath, "Start this review with npm run review");
    await execute(process.execPath, [path.join(repository, "scripts/prepare-test-tls.js")], { cwd: repository, windowsHide: true, timeout: 30000 });
    const flows = await reviewFlows();
    const local = path.join(repository, ".local");
    await fs.mkdir(local, { recursive: true });
    const work = await fs.mkdtemp(path.join(local, "node-red-review-"));
    const runtime = path.join(work, "runtime");
    const packages = path.join(work, "package");
    await fs.mkdir(runtime);
    await fs.mkdir(packages);
    const metadata = { startedAt: new Date().toISOString(), parentPid: process.pid,
        base: "http://127.0.0.1:" + PORT, mockPorts: MOCK_PORTS, mockOnly: true,
        runtime, stopUrl: "http://127.0.0.1:" + PORT + "/pixlite-review/stop" };
    const npm = async args => execute(process.execPath, [process.env.npm_execpath, ...args], {
        cwd: repository, windowsHide: true, timeout: 60000, maxBuffer: 1024 * 1024
    });
    const packed = await npm(["pack", "--ignore-scripts", "--json", "--pack-destination", packages]);
    await fs.writeFile(path.join(work, "package-manifest.json"), packed.stdout);
    const manifest = JSON.parse(packed.stdout)[0];
    const archive = path.join(packages, manifest.filename);
    metadata.version = manifest.version;
    metadata.archive = archive;
    metadata.archiveSHA256 = createHash("sha256").update(await fs.readFile(archive)).digest("hex");
    await fs.writeFile(path.join(runtime, "package.json"), JSON.stringify({ private: true }));
    const installed = await npm(["install", "--prefix", runtime, "--ignore-scripts", "--no-audit", "--no-fund", archive]);
    await fs.writeFile(path.join(work, "install.log"), installed.stdout + installed.stderr);
    const settings = { uiHost: "127.0.0.1", uiPort: PORT, flowFile: "flows.json",
        credentialSecret: "local-mock-review-only", diagnostics: { enabled: false },
        editorTheme: { tours: false, projects: { enabled: false },
            header: { title: "PixLite Mk3 | Mock review" }, page: { title: "PixLite Mk3 | Mock review" } },
        externalModules: { autoInstall: false, palette: { allowInstall: false, allowUpload: false } },
        logging: { console: { level: "warn", metrics: false, audit: false } } };
    const reviewId = path.basename(work);
    const setupMock = process.env.PIXLITE_REVIEW_SETUP_MOCK === "1";
    metadata.setupDiscoveryMock = setupMock;
    const setupDevices = ["A4-S", "E16-S"].map((model, index) => ({
        prodName: "PixLite " + model + " Mk3", nickname: "Setup simulation only",
        ipAddr: "127.0.0." + (11 + index), macAddr: "AABBCCDDEE0" + (1 + index),
        sameSubnet: true, selectable: true, conflict: false, inEmergRecovery: false
    }));
    const middleware = `
module.exports.httpAdminMiddleware = function(req, res, next) {
    if (req.path === "/pixlite-review/identity") return res.json({pid:process.pid,reviewId:${JSON.stringify(reviewId)}});
    if (req.path === "/pixlite-mk3/interfaces") return res.json(${JSON.stringify(setupMock ? [{ name: "Setup simulation only", address: "127.0.0.1", netmask: "255.0.0.0" }] : [])});
    if (req.path === "/pixlite-mk3/discover") {
        ${setupMock ? "return res.json(" + JSON.stringify({ reason: "quiet", devices: setupDevices }) + ");" : 'return res.status(403).json({error:"Discovery is disabled in this mock review"});'}
    }
    if (req.method === "POST" && req.path === "/pixlite-review/stop") {
        res.json({stopping:true});
        setImmediate(function() { if (process.send) process.send({pixliteReviewStop:true}); });
        return;
    }
    next();
};
`;
    await fs.writeFile(path.join(runtime, "settings.js"), "module.exports=" + JSON.stringify(settings) + ";\n" + middleware);
    await fs.writeFile(path.join(runtime, "flows.json"), JSON.stringify(flows.map(node => {
        const saved = { ...node };
        delete saved.credentials;
        return saved;
    })));
    const peers = [];
    let child;
    let closing = false;
    const record = () => fs.writeFile(path.join(work, "review.json"), JSON.stringify(metadata, null, 2));
    const stop = async reason => {
        if (closing) return;
        closing = true;
        if (child && child.exitCode === null && child.signalCode === null) {
            const exited = once(child, "exit");
            child.kill();
            let timer;
            try { await Promise.race([exited, new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error("Review runtime did not stop")), 5000);
            })]); } finally { clearTimeout(timer); }
        }
        await Promise.all(peers.map(peer => peer.close()));
        metadata.stoppedAt = new Date().toISOString();
        metadata.stopReason = reason;
        await record();
    };
    const closeAndExit = (reason, code) => stop(reason).then(() => process.exit(code), error => {
        console.error(error.message); process.exit(1);
    });
    process.once("SIGINT", () => closeAndExit("Ctrl+C", 0));
    process.once("SIGTERM", () => closeAndExit("SIGTERM", 0));
    try {
        for (const [index, port] of MOCK_PORTS.slice(0, 2).entries()) peers.push(await startMock(port, {
            password: PASSWORD, mac: "AA:BB:CC:DD:EE:0" + (index + 1),
            model: index === 0 ? "PixLite A4-S Mk3" : "PixLite E16-S Mk3"
        }));
        peers.push(await fileMock("", MOCK_PORTS[2]));
        const out = await fs.open(path.join(work, "runtime.log"), "a");
        const err = await fs.open(path.join(work, "runtime-error.log"), "a");
        try {
            child = spawn(process.execPath, [path.join(repository, "node_modules/node-red/red.js"),
                "--userDir", runtime, "--settings", path.join(runtime, "settings.js")], {
                cwd: repository, windowsHide: true, stdio: ["ignore", out.fd, err.fd, "ipc"]
            });
        } finally { await out.close(); await err.close(); }
        child.once("error", () => closeAndExit("Runtime launch failed", 1));
        child.once("exit", () => { if (!closing) closeAndExit("Runtime exited", 1); });
        child.on("message", message => { if (message?.pixliteReviewStop === true) closeAndExit("Review stop endpoint", 0); });
        metadata.runtimePid = child.pid;
        await record();
        const deadline = Date.now() + 60000;
        let ready = false;
        while (Date.now() < deadline && !ready) {
            try {
                const response = await fetch(metadata.base + "/pixlite-review/identity", { signal: AbortSignal.timeout(1000) });
                if (response.ok) {
                    const identity = await response.json();
                    ready = identity.pid === child.pid && identity.reviewId === reviewId;
                }
            }
            catch { /* The cold runtime is still loading its palette. */ }
            if (!ready) await delay(150);
        }
        assert(ready, "Review startup timed out; see runtime logs");
        const deployed = await fetch(metadata.base + "/flows", { method: "POST",
            headers: { "Content-Type": "application/json" }, body: JSON.stringify(flows),
            signal: AbortSignal.timeout(10000) });
        assert(deployed.ok, "Could not deploy the mock examples");
        assert(peers.every(peer => peer.traffic().total === 0), "Startup issued an unexpected mock request");
        metadata.readyAt = new Date().toISOString();
        metadata.startupRequests = peers.map(peer => peer.traffic().total);
        await record();
        console.log("SIMULATION ONLY | PixLite Mk3 " + metadata.version);
        console.log("Open " + metadata.base + "/#flow/pixlite-manual");
        console.log("Review files: " + work);
        console.log("Stop: Ctrl+C, or PowerShell: Invoke-RestMethod -Method Post " + metadata.stopUrl);
        return metadata;
    } catch (error) { await stop("Startup failed"); throw error; }
}

module.exports = { reviewFlows, startReview };
if (require.main === module) startReview().catch(error => { console.error(error.message); process.exitCode = 1; });
