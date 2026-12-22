"use strict";

const fs = require("node:fs");
const https = require("node:https");
const Module = require("node:module");
const path = require("node:path");
const { WebSocketServer } = require("ws");
const root = path.resolve(require.resolve(process.env.PIXLITE_TEST_MODULE || "../nodes/pixlite"), "../..");

// Only the test client substitutes its verifier. The loopback server can also
// exercise the real verification code with an isolated synthetic trust anchor.
function clientModule(verifier) {
    const file = require.resolve(path.join(root, "lib/client"));
    const isolated = new Module(file, module);
    isolated.filename = file;
    isolated.paths = Module._nodeModulePaths(path.dirname(file));
    const load = isolated.require.bind(isolated);
    isolated.require = name => name === "./advatek-tls" ? verifier : load(name);
    isolated._compile(fs.readFileSync(file, "utf8"), file);
    return isolated.exports;
}

async function controller(tls) {
    const bench = {
        version: { prodFamily: 0x50697833, prodName: "PixLite A4-S Mk3", fwVer: "fixture",
            apiVer: [{ maj: "v1", min: [9, 10] }], operUser: { en: true, authReqd: true } },
        mac: "00:11:22:33:44:55", upgrades: [], paths: [], requests: []
    };
    const server = https.createServer(tls, (request, response) => {
        bench.paths.push(request.url);
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ resp: "version", result: bench.version }));
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (socket, req) => {
        bench.socket = socket;
        bench.upgrades.push({ path: req.url, extensions: req.headers["sec-websocket-extensions"], protocol: req.headers["sec-websocket-protocol"] });
        socket.on("error", () => {});
        socket.on("message", bytes => {
            const body = JSON.parse(bytes.toString());
            bench.requests.push(body);
            const respond = extra => socket.send(JSON.stringify({ resp: body.req, id: body.id, ...extra }));
            if (bench.handle?.(body, socket, respond)) return;
            const results = {
                constantRead: { constant: { dev: { macAddr: bench.mac } } },
                statusRead: { status: { mode: "live" } },
                statisticRead: { statistic: { dev: {} } },
                configRead: { config: {} }, fileList: { files: [] }
            };
            if (body.req === "playbackCtrl") return respond({});
            respond({ result: results[body.req] || { status: { mode: "playback" } } });
        });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    bench.options = { host: "127.0.0.1", port: server.address().port, expectedMac: bench.mac, secure: true, tlsProfile: "advatek",
        persistentWss: true, password: "fixture-password", timeoutMs: 7000 };
    bench.close = async () => {
        for (const socket of wss.clients) socket.terminate();
        wss.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    };
    return bench;
}

async function waitFor(test, limit = 4000) {
    const end = Date.now() + limit;
    while (!test()) {
        if (Date.now() >= end) throw new Error("Expected WebSocket state did not arrive");
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function nodesModule(client) {
    const file = require.resolve(path.join(root, "nodes/pixlite"));
    const isolated = new Module(file, module);
    isolated.filename = file;
    isolated.paths = Module._nodeModulePaths(path.dirname(file));
    const load = isolated.require.bind(isolated);
    isolated.require = name => name === "../lib/client" ? client : load(name);
    isolated._compile(fs.readFileSync(file, "utf8"), file);
    return isolated.exports;
}

module.exports = { clientModule, nodesModule, controller, waitFor };
