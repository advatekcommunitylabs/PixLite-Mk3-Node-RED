"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const execute = promisify(execFile);
const repository = path.resolve(__dirname, "..");
const documents = new Set(["README.md", "CHANGELOG.md", "LICENSE", "package.json",
    "docs/GETTING-STARTED.md", "docs/EXAMPLES.md", "docs/USAGE.md", "docs/HTTPS-PROFILE.md"]);

const isaacExamples = ["examples/ISAAC/Monitoring.json", "examples/ISAAC/Attraction cues.json"];

function allowed(file) {
    return documents.has(file) || isaacExamples.includes(file) || /^lib\/[a-z-]+\.js$/.test(file) ||
        file === "lib/certs/advatek-device-root-ca-1.pem" ||
        /^nodes\/pixlite\.(js|html)$/.test(file) || /^nodes\/icons\/pixlite-[a-z-]+\.svg$/.test(file) ||
        /^examples\/0[1-7] [A-Za-z ]+\.json$/.test(file);
}

async function checkPackage() {
    assert(process.env.npm_execpath, "Run npm run check:package");
    const local = path.join(repository, ".local");
    await fs.mkdir(local, { recursive: true });
    const work = await fs.mkdtemp(path.join(local, "package-check-"));
    const report = { startedAt: new Date().toISOString(), pass: false, directory: work };
    const save = () => fs.writeFile(path.join(work, "report.json"), JSON.stringify(report, null, 2));
    const npm = async args => execute(process.execPath, [process.env.npm_execpath, ...args], {
        cwd: repository, windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 * 1024
    });
    try {
        const packed = JSON.parse((await npm(["pack", "--ignore-scripts", "--json", "--pack-destination", work])).stdout)[0];
        assert.equal(path.basename(packed.filename), packed.filename);
        const archive = path.join(work, packed.filename);
        const files = packed.files.map(file => file.path);
        assert.equal(new Set(files).size, files.length);
        assert(files.every(allowed), "Archive contains a file outside the reviewed customer inventory");
        const runtime = path.join(work, "runtime");
        await fs.mkdir(runtime);
        await fs.writeFile(path.join(runtime, "package.json"), JSON.stringify({ private: true }));
        const installation = await npm(["install", "--prefix", runtime, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", archive]);
        await fs.writeFile(path.join(work, "install.log"), installation.stdout + installation.stderr);
        const installed = path.join(runtime, "node_modules", ...packed.name.split("/"));
        const manifest = JSON.parse(await fs.readFile(path.join(installed, "package.json"), "utf8"));
        assert([...documents].every(file => files.includes(file)), "Required package document is missing");
        assert(Object.values(manifest["node-red"].nodes).every(file => files.includes(file)), "Registered node entry is missing");
        assert(isaacExamples.every(file => files.includes(file)), "Missing ISAAC example");
        assert.equal(files.filter(file => file.startsWith("examples/")).length, 7 + isaacExamples.length);
        for (const file of files.filter(file => file.startsWith("examples/"))) {
            const content = await fs.readFile(path.join(installed, file), "utf8");
            assert(!/127\.0\.0\.1|60201|60202|AA:BB:CC:DD:EE|mock-only-password|SIMULATION|\(mock\)/i.test(content), "Example contains development-only device settings: " + file);
            for (const node of JSON.parse(content).filter(node => node.type === "pixlite-controller")) {
                assert.equal(node.host, "");
                assert.equal(node.secure, true);
                assert.equal(node.tlsProfile, "advatek");
                assert.equal(node.port, 4443);
                assert.equal(node.expectedMac, "");
                assert.equal(node.opensslPath, "");
                assert(!Object.hasOwn(node, "credentials"));
            }
        }
        const editor = await fs.readFile(path.join(installed, "nodes/pixlite.html"), "utf8");
        for (const [, icon] of editor.matchAll(/"(pixlite-[a-z-]+\.svg)"/g)) {
            assert(files.includes("nodes/icons/" + icon), "Referenced icon is missing: " + icon);
        }
        const publicRegistry = manifest.private === undefined && manifest.publishConfig?.access === "public" &&
            manifest.publishConfig?.registry === "https://registry.npmjs.org/";
        const publicBeta = publicRegistry && /^\d+\.\d+\.\d+-beta\.\d+$/.test(manifest.version) &&
            manifest.publishConfig?.tag === "beta";
        const publicStable = publicRegistry && /^\d+\.\d+\.\d+$/.test(manifest.version) &&
            manifest.publishConfig?.tag === "latest";
        const publicRelease = publicBeta || publicStable;
        assert(manifest.private === true || publicRelease, "Expected a private candidate or an explicit public release");
        assert.equal(manifest.version, packed.version);
        const dependencies = require("../package.json").dependencies;
        assert.deepEqual(Object.keys(dependencies), ["ws"]);
        assert.deepEqual(manifest.dependencies, dependencies);
        assert.equal(Object.keys(manifest.optionalDependencies || {}).length, 0);
        assert.equal((manifest.keywords || []).includes("node-red"), publicRelease,
            "Only public releases should use the Node-RED discovery keyword");
        assert(!["preinstall", "install", "postinstall"].some(name => manifest.scripts?.[name]));
        for (const file of files) {
            const source = await fs.readFile(path.join(repository, file));
            assert(source.equals(await fs.readFile(path.join(installed, file))), file + " does not match source");
        }
        const tree = JSON.parse((await npm(["ls", "--prefix", runtime, "--omit=dev", "--all", "--json"])).stdout);
        assert.deepEqual(Object.keys(tree.dependencies || {}), [packed.name]);
        const installedDependencies = tree.dependencies[packed.name].dependencies;
        assert.deepEqual(Object.keys(installedDependencies), ["ws"]);
        assert.equal(installedDependencies.ws.version, dependencies.ws);
        Object.assign(report, { pass: true, version: packed.version, archive, installed,
            sha256: createHash("sha256").update(await fs.readFile(archive)).digest("hex"), files,
            productionDependencies: 1, completedAt: new Date().toISOString() });
        await save();
        console.log(JSON.stringify(report, null, 2));
        return report;
    } catch (error) {
        report.error = error.message;
        report.completedAt = new Date().toISOString();
        await save();
        throw error;
    }
}

module.exports = { checkPackage };
if (require.main === module) checkPackage().catch(error => { console.error(error.message); process.exitCode = 1; });
