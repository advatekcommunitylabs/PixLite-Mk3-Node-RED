"use strict";

const { createRequire } = require("node:module");

const runtimePath = require.resolve(process.env.PIXLITE_TEST_NODE_RED || "node-red");
const requireFromRuntime = createRequire(runtimePath);

module.exports = { runtimePath, requireFromRuntime };
