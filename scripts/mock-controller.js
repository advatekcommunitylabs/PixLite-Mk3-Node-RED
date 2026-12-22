"use strict";

// Development fixture only. It models bounded API state, not media timing,
// rendered frames, storage behaviour or firmware qualification.
const http = require("node:http");
const { createHash } = require("node:crypto");
const PASSWORD = "mock-only-password";
const MAC = "AA:BB:CC:DD:EE:FF";
const FILES = [
    { file: "Welcome.scn", attr: "v", size: 100 },
    { file: "Evening.scn", attr: "v", size: 120 },
    { file: "Evening.pl", attr: "v", size: 80 }
];
const FAULTS = new Set(["reject-once", "disconnect-after-write", "wrong-id-after-write", "interrupt-after-write"]);

async function startMock(port = 0, options = {}) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Mock port must be an integer from 0 to 65535");
    const password = options.password ?? PASSWORD;
    const mac = options.mac ?? MAC;
    const model = options.model ?? "PixLite A4-S Mk3";
    if (typeof password !== "string" || typeof mac !== "string" || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(mac) || typeof model !== "string") throw new Error("Invalid mock identity");
    const auth = createHash("sha256").update(password).digest("base64url");
    const state = { mode: "live", params: { fadeMs: 0 }, state: { cont: true } };
    const requests = [];
    const traffic = { total: 0, version: 0 };
    let nextFault = "";
    const snapshot = () => JSON.parse(JSON.stringify(state));
    let continuous = snapshot();
    let remaining = 0;
    const server = http.createServer((request, response) => {
        traffic.total++;
        const url = new URL(request.url, "http://127.0.0.1");
        const json = (value, status = 200) => {
            response.writeHead(status, { "Content-Type": "application/json" });
            response.end(JSON.stringify(value));
        };
        if (request.method === "GET" && url.pathname === "/ver") {
            traffic.version++;
            return json({ resp: "version", result: {
                prodFamily: 0x50697833, prodName: model, fwVer: "MOCK-ONLY",
                apiVer: [{ maj: "v1", min: [0, 9] }], operUser: { en: true, authReqd: true }
            } });
        }
        if (request.method === "GET" && url.pathname === "/review/state") {
            return json({ simulation: true, state: snapshot(), requests, nextFault });
        }
        if (request.method !== "POST") return json({ error: "Mock endpoint not found" }, 404);
        if (url.pathname !== "/review/fault" && (url.pathname !== "/v1.9/" ||
            url.searchParams.get("user") !== "oper" || url.searchParams.get("auth") !== auth)) {
            return json({ error: "Mock authentication failed" }, 403);
        }
        let bytes = 0;
        const chunks = [];
        request.on("data", chunk => {
            bytes += chunk.length;
            if (bytes > 16384) request.destroy();
            else chunks.push(chunk);
        });
        request.on("error", () => {});
        request.on("end", () => {
            let body;
            try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
            catch { return json({ error: "Mock expects JSON" }, 400); }
            if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Mock expects an object" }, 400);
            if (url.pathname === "/review/fault") {
                if (!FAULTS.has(body.mode)) return json({ error: "Unknown mock fault" }, 400);
                nextFault = body.mode;
                return json({ nextFault });
            }
            const { req, id, params } = body;
            if (typeof req !== "string" || !Number.isInteger(id) || id < 1 || id > 4294967295 ||
                !params || typeof params !== "object" || Array.isArray(params)) {
                return json({ error: "Invalid mock envelope" }, 400);
            }
            // Keep only the API envelope; authenticated URLs contain credentials.
            requests.push({ req, id, params });
            if (requests.length > 200) requests.shift();
            const reply = result => json({ resp: req, id, ...(result === undefined ? {} : { result }) });
            const reject = code => json({ resp: req, id, err: { code, msg: "Mock reports an operation error" } });
            if (req === "constantRead") return reply({ constant: { dev: { macAddr: mac,
                pwrOut: model.includes("A4"), pwrPixVolts: model.includes("A4"),
                pwrBanksIn: 1, pixPorts: model.includes("A4") ? 4 : 16, auxPorts: 0, ethPorts: 2 } } });
            if (req === "configRead") return reply({ config: { auxPort: { mode: [] }, pix: { dataSrc: "sACN" }, trig: { src: [] } } });
            if (req === "statisticRead") return reply({ statistic: {
                dev: { bankVolt: [24000], temp: { current: 32.5, min: 20, max: 32.5 }, cpu: 0 },
                pixPwrOuts: model.includes("A4") ? { current: [0, 0, 0, 0], voltage: [24000, 24000, 24000, 24000],
                    fuseGood: [true, true, true, true], stat: ["Good", "Good", "Good", "Good"] } : null,
                pixData: { inFrmRate: 0, outFrmRate: 40, recFrmRate: 0 },
                ethProt: { inUni: { artNet: null, sACN: null } }
            } });
            if (req === "statusRead") return reply({ status: snapshot() });
            if (req === "fileList") return reply({ files: FILES });
            if (!["modeLive", "modePlayback", "playbackCtrl"].includes(req)) return reject(1);
            const fault = nextFault;
            nextFault = "";
            if (fault === "reject-once") return reject(16);
            if (req === "modeLive") {
                state.mode = "live";
                state.params = { ...params };
                state.state = { cont: true };
            } else if (req === "modePlayback") {
                if (!["File", "Blank", "Freeze"].includes(params.op)) return reject(1);
                if (params.op === "File" && !FILES.some(file => file.file === params.file)) return reject(16);
                state.mode = "playback";
                state.params = { ...params };
                remaining = params.op === "File" ? (params.cnt ?? 0) : 0;
                state.state = params.op === "File" ? { cont: remaining === 0, paus: false, timS: 0 } : { cont: true, timS: 0 };
                if (params.op === "File" && params.file.endsWith(".pl")) Object.assign(state.state, { item: 1, op: "File", file: "Welcome.scn" });
            } else {
                if (state.mode !== "playback") return reject(10);
                if (!["Paus", "Play", "Rst", "Prv", "Nxt"].includes(params.op)) return reject(1);
                const navigation = ["Prv", "Nxt"].includes(params.op);
                const playlist = state.params.op === "File" && state.params.file.endsWith(".pl");
                if (navigation && !playlist) return reject(10);
                if (state.params.op === "File") state.state.paus = params.op === "Paus";
                if (params.op === "Rst") state.state.timS = 0;
                if (navigation) {
                    if (params.op === "Nxt" && state.state.item === 2 && remaining === 1) {
                        Object.assign(state, JSON.parse(JSON.stringify(continuous)));
                    } else {
                        if (params.op === "Nxt" && state.state.item === 2 && remaining > 1) remaining--;
                        state.state.item = params.op === "Nxt" && state.state.item === 1 ? 2 : 1;
                        state.state.file = state.state.item === 1 ? "Welcome.scn" : "Evening.scn";
                        state.state.timS = 0;
                    }
                }
            }
            if (state.state.cont) continuous = snapshot();
            if (fault === "interrupt-after-write") return reject(13);
            if (fault === "disconnect-after-write") return request.socket.destroy();
            if (fault === "wrong-id-after-write") return json({ resp: req, id: id + 1, result: { status: snapshot() } });
            const reported = snapshot();
            if (req === "modePlayback" && params.op === "File" && params.file.endsWith(".pl")) {
                // The immediate acknowledgement precedes the first playlist item.
                for (const key of ["item", "op", "file", "paus"]) delete reported.state[key];
            }
            reply(req === "playbackCtrl" ? undefined : { status: reported });
        });
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
    });
    return {
        port: server.address().port, requests, snapshot, traffic: () => ({ ...traffic }),
        close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })
    };
}

if (require.main === module) {
    startMock(process.env.PIXLITE_MOCK_PORT === undefined ? 0 : Number(process.env.PIXLITE_MOCK_PORT)).then(peer => {
        console.log(`SIMULATION ONLY: HTTP mock on 127.0.0.1:${peer.port}`);
        console.log(`Dummy operator password: ${PASSWORD}; expected MAC: ${MAC}`);
        console.log("Inspect GET /review/state; arm a one-shot fault with POST /review/fault");
    }).catch(() => { console.error("Could not start loopback mock; check the port setting"); process.exitCode = 1; });
}

module.exports = { startMock, PASSWORD, MAC };
