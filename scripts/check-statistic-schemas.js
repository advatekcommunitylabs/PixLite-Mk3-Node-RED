"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const Ajv = require("ajv/dist/2020");
const { METRICS, monitorRequest, project } = require("../lib/monitoring");
const fixtures = require("../test/statistic-fixtures");
const { snapshot } = require("../test/monitoring-fixtures");
const directory = process.argv[2];
assert(directory, "Supply the approved API schema directory; schema sources are not included in the package");
const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
const hashes = {};
for (const name of fs.readdirSync(directory).filter(name => name.endsWith(".schema.json"))) {
    const bytes = fs.readFileSync(path.join(directory, name));
    hashes[name] = createHash("sha256").update(bytes).digest("hex");
    ajv.addSchema(JSON.parse(bytes), name);
}
const statistic = ajv.getSchema("statistic.schema.json");
const constants = ajv.getSchema("constant-dev.schema.json");
const request = ajv.getSchema("statistic-read.params.schema.json");
const statusRequest = ajv.getSchema("status-read.params.schema.json");
assert(statistic && constants && request, "Required schemas missing");
let count = 0;
for (const fixture of Object.values(fixtures)) {
    assert(statistic(fixture.statistic), JSON.stringify(statistic.errors)); count++;
    assert(constants(fixture.dev), JSON.stringify(constants.errors)); count++;
    for (const metric of ["temperature", "temperatureMin", "temperatureMax", "cpu", "inputVoltage", "outputCurrent", "outputVoltage", "powerState", "fuseGood", "inputFrameRate", "outputFrameRate", "recordFrameRate", "ethernetLink", "signalTimedOut"]) {
        const control = monitorRequest({ metric, index: 1, protocol: "sACN" });
        assert(request(control.params), JSON.stringify(request.errors)); count++;
        const value = project(control, fixture.statistic, fixture.dev);
        assert(["reported", "unsupported"].includes(value.quality), metric + ": " + JSON.stringify(value)); count++;
    }
}
const expanded = snapshot();
const config = ajv.getSchema("config.schema.json");
assert(config(expanded.config), JSON.stringify(config.errors)); count++;
assert.equal(config({ ...expanded.config, auxPort: [{ mode: "DMX512Out" }] }), false); count++;
assert(statistic(expanded.statistic), JSON.stringify(statistic.errors)); count++;
assert(constants(expanded.capabilities), JSON.stringify(constants.errors)); count++;
assert(ajv.getSchema("status.schema.json")(expanded.status), "Expanded status must match the API schema"); count++;
for (const metric of Object.keys(METRICS)) {
    const control = monitorRequest({ metric, index: metric === "auxTimedOut" || metric === "auxInFrmRate" ? 2 : 1, protocol: "sACN" });
    const validate = control.req === "statusRead" ? statusRequest : request;
    assert(validate(control.params), JSON.stringify(validate.errors)); count++;
    const value = project(control, expanded.statistic, expanded.capabilities, 10, expanded);
    assert.equal(value.quality, "reported", metric + ": " + JSON.stringify(value)); count++;
}
for (const mutate of [s => { s.dev.temp.current = "32.5"; }, s => { s.dev.cpu = 101; }, s => { s.pixPwrOuts.current[0] = -1; }, s => { s.ethProt.inUni.sACN.timedOut[0] = "false"; }]) {
    const invalid = structuredClone(fixtures.powered.statistic); mutate(invalid);
    assert.equal(statistic(invalid), false); count++;
}
console.log(JSON.stringify({ passed: count, schemaCount: Object.keys(hashes).length, schemaSHA256: hashes }, null, 2));
