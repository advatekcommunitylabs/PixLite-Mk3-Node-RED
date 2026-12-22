"use strict";

module.exports = [
    {
        files: ["lib/**/*.js", "nodes/**/*.js", "scripts/**/*.js", "test/**/*.js", "eslint.config.js"],
        languageOptions: {
            sourceType: "commonjs",
            ecmaVersion: 2024,
            globals: Object.fromEntries(["process", "Buffer", "console", "URL", "fetch", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "AbortController", "AbortSignal", "structuredClone", "__dirname"].map(name => [name, "readonly"]))
        },
        rules: {
            "no-undef": "error", "no-unused-vars": ["error", { args: "none", caughtErrors: "none" }],
            "no-unreachable": "error", "no-dupe-args": "error", "no-dupe-keys": "error",
            "no-constant-condition": "error", "valid-typeof": "error", "no-unsafe-finally": "error",
            "eqeqeq": "error", "no-var": "error", "prefer-const": "error"
        }
    },
    { files: ["test/**/*.js"], languageOptions: { globals: { describe: "readonly", it: "readonly", before: "readonly", after: "readonly", beforeEach: "readonly", afterEach: "readonly" } } }
];
