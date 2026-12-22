"use strict";

const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");

async function fileMock(prefix = "", port = 0) {
    const directory = path.resolve(__dirname, "../.local/tls");
    const state = { requests: [], connections: 0, files: new Map([["Existing.scn", Buffer.from("existing scene")]]),
        statistic: { dev: { temp: { current: 35 }, bankVolt: [24000], cpu: 3 } },
        constant: { dev: { macAddr: "AA:BB:CC:DD:EE:FF", pwrOut: true, pwrPixVolts: true, pixPorts: 4, auxPorts: 0, pwrBanksIn: 1, ethPorts: 2 } },
        config: { auxPort: { mode: [] } }, status: { mode: "live", state: { cont: true }, store: [{ typ: "MicroSD", fs: "FAT32", avail: 100000000, used: 0 }] } };
    const server = https.createServer({ key: fs.readFileSync(path.join(directory, prefix + "key.pem")), cert: fs.readFileSync(path.join(directory, prefix + "cert.pem")) }, (request, response) => {
        const chunks = [];
        request.on("data", chunk => chunks.push(chunk));
        request.on("end", async () => {
            const raw = Buffer.concat(chunks), url = new URL(request.url, "https://localhost");
            let body;
            try { body = request.headers["content-type"] === "application/octet-stream" ? { req: raw.subarray(0, 16).toString("ascii").replace(/\0+$/, ""), id: raw.readUInt32BE(16), offset: raw.readUInt32BE(20) } : raw.length ? JSON.parse(raw.toString()) : undefined; }
            catch { response.writeHead(400); response.end(); return; }
            const entry = { url: url.pathname, user: url.searchParams.get("user"), body, raw, headers: request.headers }; state.requests.push(entry);
            const json = data => { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(data)); };
            if (state.hook && await state.hook(entry, request, response, json)) return;
            if (url.pathname === "/ver") return json({ resp: "version", result: { prodFamily: 0x50697833, prodName: "PixLite A4-S Mk3", fwVer: "fixture", apiVer: [{ maj: "v1", min: [0, 10] }], authReqd: state.administratorAuthRequired ?? false, operUser: { en: true, authReqd: false } } });
            if (url.pathname.includes("/microsd/")) {
                const bytes = state.files.get(decodeURIComponent(url.pathname.split("/microsd/")[1]));
                if (!bytes) { response.writeHead(404); response.end(); return; }
                response.setHeader("Content-Type", "application/octet-stream"); response.setHeader("Content-Length", bytes.length); response.end(bytes); return;
            }
            const ack = result => json({ resp: body.req, id: body.id, ...(result === undefined ? {} : { result }) });
            const reject = code => json({ resp: body.req, id: body.id, err: { code, msg: "fixture rejection" } });
            switch (body.req) {
            case "fileList": return ack({ files: [...state.files].map(([file, bytes]) => ({ file, size: bytes.length })) });
            case "constantRead": return ack({ constant: state.constant });
            case "statusRead": return ack({ status: state.status });
            case "statisticRead": return ack({ statistic: state.statistic });
            case "configRead": return ack({ config: state.config });
            case "fileUpldStart":
                state.upload = { file: body.params.file, size: body.params.size, bytes: Buffer.alloc(0) }; return ack({ blockLen: state.blockLen ?? 16 });
            case "fileUpldBlock": {
                const upload = state.upload;
                if (!upload || body.offset !== upload.bytes.length || raw.length <= 24 || raw.length - 24 > (state.blockLen ?? 16)) return reject(1);
                upload.bytes = Buffer.concat([upload.bytes, raw.subarray(24)]);
                if (upload.bytes.length === upload.size) { state.files.set(upload.file, upload.bytes); state.upload = undefined; }
                return ack();
            }
            default: return reject(1);
            }
        });
    });
    server.on("secureConnection", () => state.connections++);
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    state.port = server.address().port;
    state.ca = fs.readFileSync(path.join(directory, "cert.pem"), "utf8");
    state.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    state.traffic = () => ({ total: state.requests.length });
    return state;
}
module.exports = { fileMock };
