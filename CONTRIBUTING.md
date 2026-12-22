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

For monitoring, validate authored fixtures against the approved schema bundle:

~~~sh
node scripts/check-statistic-schemas.js /path/to/approved/json-schema
~~~

The checker reports source hashes. Internal schema bundles and device evidence
stay outside the distributable package. Schema tests do not replace hardware
testing against a recorded firmware build.

## Development preview

`npm run review` starts Node-RED with loopback simulators and prints its URL.
Ctrl+C stops both. Test settings are substituted in memory; shipped examples
remain unconfigured. Development tools are excluded from the npm archive.
