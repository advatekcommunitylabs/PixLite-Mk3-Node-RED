"use strict";

const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { Script } = require("node:vm");
const { execFileSync } = require("node:child_process");

for (const directory of ["lib", "nodes", "scripts", "test"]) {
    for (const file of readdirSync(directory)) {
        const path = join(directory, file);
        if (file.endsWith(".js")) execFileSync(process.execPath, ["--check", path]);
        if (file.endsWith(".html")) {
            for (const match of readFileSync(path, "utf8").matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) {
                new Script(match[1], { filename: path });
            }
        }
    }
}
console.log("Runtime, test and editor JavaScript syntax checks passed");
