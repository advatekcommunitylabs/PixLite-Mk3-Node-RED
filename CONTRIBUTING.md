# Contributing

Read the [Control contract](docs/CONTROL-SPEC.md),
[Advatek terminology](docs/TERMINOLOGY-REVIEW.md) and
[HTTPS setup](docs/HTTPS-PROFILE.md).

Preserve verified HTTPS, identity checks, credential handling, Catch feedback
and message routing. No output on startup/deploy/reconnect/shutdown or automatic
write retry. Explain behaviour changes and test meaningful failures.
Keep useful technical comments and licence notices.

## Local checks

Use the pinned Node.js 24 and Node-RED baseline:

~~~sh
npm ci --ignore-scripts
npm run check
npm run lint
npm test
npm run check:package
~~~

Tests prepare disposable loopback certificates; do not regenerate them during
another suite. Package checking audits and installs an archive under ignored
`.local/`, without publishing or contacting hardware.

Run affected checks against that installation using absolute paths:

| Variable | Installed target |
| --- | --- |
| PIXLITE_TEST_MODULE | nodes/pixlite.js |
| PIXLITE_TEST_EDITOR | nodes/pixlite.html |
| PIXLITE_TEST_EXAMPLES | examples |
| PIXLITE_TEST_TLS | lib/advatek-tls.js |

Use PIXLITE_TEST_OPENSSL to select a trusted OpenSSL 3.5.x executable for tests.
Check credential persistence and zero default startup traffic after a cold restart.
With Persistent WebSocket enabled, check for read-only startup and no replay.
Assess package, development and consumer-host dependencies separately;
repository overrides do not patch another host.

If you have the PixLite API JSON schemas, check the monitoring fixtures against them.

~~~sh
node scripts/check-statistic-schemas.js /path/to/json-schema
~~~

The checker reports schema hashes. Keep credentials, device captures and local
test data out of commits. Record the firmware version for hardware tests.

## Example flows

Keep standalone PixLite examples in `examples/` and optional ISAAC flows in
`examples/ISAAC/`. Export ISAAC flows disabled with blank connections. Verify
that a clean PixLite installation lists both sets without installing ISAAC.

## Development preview

`npm run review` starts Node-RED with loopback simulators and prints its URL.
Ctrl+C stops both. Test settings are substituted in memory; shipped examples
remain unconfigured. Development tools are excluded from the npm archive.
