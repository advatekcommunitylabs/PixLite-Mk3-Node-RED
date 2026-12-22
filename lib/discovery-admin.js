"use strict";

const discovery = require("./discovery");

module.exports = function registerDiscovery(RED, implementation = discovery) {
    let active = false;
    RED.httpAdmin.get("/pixlite-mk3/interfaces", RED.auth.needsPermission("flows.write"), (req, res) => {
        res.set("Cache-Control", "no-store");
        res.json(implementation.interfaces());
    });
    RED.httpAdmin.post("/pixlite-mk3/discover", RED.auth.needsPermission("flows.write"), async (req, res) => {
        if (active) return res.status(409).json({ code: "discovery_busy", message: "Another discovery scan is running" });
        if (!req.body || typeof req.body.address !== "string" || Object.keys(req.body).some(key => key !== "address")) {
            return res.status(400).json({ code: "invalid_interface", message: "Select a current IPv4 interface" });
        }
        active = true;
        const abort = new AbortController();
        const cancel = () => abort.abort();
        res.once("close", cancel);
        res.set("Cache-Control", "no-store");
        try {
            const result = await implementation.discover(req.body.address, { signal: abort.signal });
            if (!res.destroyed) res.json(result);
        } catch (error) {
            if (!res.destroyed) res.status(error.code === "invalid_interface" ? 400 : 503).json({
                code: error.code === "invalid_interface" ? "invalid_interface" : "discovery_failed",
                message: error.code === "invalid_interface" ? "Interface changed; reopen the editor" : "Discovery failed; check the interface and firewall"
            });
        } finally {
            active = false;
            res.removeListener("close", cancel);
        }
    });
};
