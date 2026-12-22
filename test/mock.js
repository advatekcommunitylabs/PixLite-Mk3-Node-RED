"use strict";

const http = require("node:http");
const https = require("node:https");

async function mock(tls) {
    const state = {
        requests: [],
        version: { prodFamily: 0x50697833, prodName: "PixLite A4-S Mk3", fwVer: "mock-only", apiVer: [{ maj: "v1", min: [0, 9] }], operUser: { en: true, authReqd: true } },
        status: { mode: "playback", params: { op: "File", file: "Welcome.scn", cnt: 0, fadeMs: 0 }, state: { paus: false, timS: 0 } },
        statistic: { dev: { temp: { current: 32.5 } }, pixPwrOuts: { fuseGood: [true, false] } },
        constant: { dev: { macAddr: "AA:BB:CC:DD:EE:FF" } },
        files: [{ file: "Welcome.scn", attr: "v", size: 100 }, { file: "Evening.pl", attr: "v", size: 20 }],
        handle: null
    };
    const handler = (request, response) => {
        let raw = "";
        request.setEncoding("utf8");
        request.on("data", chunk => { raw += chunk; });
        request.on("end", async () => {
            const entry = { method: request.method, url: request.url, raw, body: raw ? JSON.parse(raw) : undefined };
            state.requests.push(entry);
            const json = data => { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(data)); };
            if (request.url === "/ver") return json({ resp: "version", result: state.version });
            if (state.handle) return state.handle(entry, request, response, json);
            let result;
            switch (entry.body.req) {
            case "statusRead": result = { status: state.status }; break;
            case "statisticRead": result = { statistic: state.statistic }; break;
            case "fileList": result = { files: state.files }; break;
            case "constantRead": result = { constant: state.constant }; break;
            case "playbackCtrl": return json({ resp: entry.body.req, id: entry.body.id });
            default: result = { status: state.status };
            }
            json({ resp: entry.body.req, id: entry.body.id, result });
        });
    };
    const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    state.port = server.address().port;
    state.close = () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    return state;
}

module.exports = { mock };
