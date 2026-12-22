# PixLite Mk3 for Node-RED

Control SHOWTime playback, monitor controller statistics and transfer scenes
and playlists on Advatek PixLite Mk3 controllers.

[Node-RED Flow Library](https://flows.nodered.org/node/@advatek-community-labs/node-red-pixlite-mk3) · [npm](https://www.npmjs.com/package/@advatek-community-labs/node-red-pixlite-mk3) · [Getting started](docs/GETTING-STARTED.md) · [Example flows](docs/EXAMPLES.md) · [Changelog](CHANGELOG.md)

Node-RED connects devices, events and services through visual flows. This
integration is for installers, lighting operators and automation developers.

Community-maintained by Advatek Community Labs, without formal Advatek Lighting support.

## Features

- **PixLite controller** (`pixlite-controller`) discovers a controller and shares its verified connection across nodes.
- **PixLite command** (`pixlite-command`) controls SHOWTime scene and playlist playback and selects Live Data, Blank or Freeze.
- **PixLite read** (`pixlite-read`) reads controller status, scenes and playlists, statistics or capabilities on demand.
- **PixLite monitor** (`pixlite-monitor`) reads one selected statistic each time it receives a message.
- **Read statistics** (`pixlite-statistics`) collects one shared snapshot per controller, on demand or at a set interval.
- **Read value** (`pixlite-value`) selects a reading from a shared snapshot and reports its value, units and data quality.
- **Monitor health** (`pixlite-health`) reports configurable warnings, errors, recovery and stale readings.
- **File transfer** (`pixlite-transfer`) uploads and downloads scenes and playlists over verified HTTPS, with progress and upload verification. Uploads require Administrator access.

## Setup and guides

In **Manage palette > Install**, search for `@advatek-community-labs/node-red-pixlite-mk3`.
For **Persistent WebSocket**, use version 1.2.0 or later.

Alternatively, run this command in your Node-RED user directory.

~~~sh
npm install @advatek-community-labs/node-red-pixlite-mk3 --ignore-scripts
~~~

Restart Node-RED, then import a flow from **Menu > Import > Examples > the PixLite package**.

1. Use a commissioned controller. Node-RED and the controller normally need
   addresses in the same subnet. In the PixLite Management Interface, enable
   **Operator** under **User Management**.

2. Open the controller configuration. Choose **Discover devices > Use selected device**,
   or enter its IPv4 address and choose **Identify device**. No MAC entry is needed.
   Reuse one configuration per physical device.

3. Enter **Operator Password** and an absolute **OpenSSL path** to OpenSSL 3.5.x
   on the Windows Node-RED host. Keep verified HTTPS, port 4443 and the
   **Advatek Mk3 device certificate** profile. Empty **Trusted CA PEM** uses the bundled root.

4. Try **Read status** to check the connection. For playback, use **Read media**
   and select a **Scene Name** or **Playlist Name** stored on the controller.

For time-sensitive cues, enable **Persistent WebSocket** on the shared controller.
Deploy and wait for **WebSocket ready**. Existing flows keep using HTTPS by default.

See [HTTPS setup](docs/HTTPS-PROFILE.md) and [Using the nodes](docs/USAGE.md)
for connection settings and error handling.

## PixLite examples

Open **Menu > Import > Examples > @advatek-community-labs/node-red-pixlite-mk3**.
These seven flows work without ISAAC. Start with **01 Manual controls** for a
read-only connection check. The weekday schedule imports **enabled**. Review
the times and the Node-RED host's time zone before deploying.

| Example | What to try |
| --- | --- |
| [01 Manual controls](examples/01%20Manual%20controls.json) | Press **Read status** and check **A4 status** in Debug before trying playback. |
| [02 Sensor input](examples/02%20Sensor%20input.json) | Use **Occupied** and **Vacant** to play and pause a scene. |
| [03 Weekday schedule](examples/03%20Weekday%20schedule.json) | Play a playlist at 18:00 and return to Live Data at 23:00 on weekdays. |
| [04 Two controllers](examples/04%20Two%20controllers.json) | Press **Run both** and check the feedback for each controller separately. |
| [05 Statistics monitoring](examples/05%20Statistics%20monitoring.json) | Press **Read statistics** to see all reported values and temperature events. |
| [06 Selected statistics](examples/06%20Selected%20statistics.json) | Press **Read controller** to share one reading across several monitors. |
| [07 File transfer](examples/07%20File%20transfer.json) | Download a file or upload and verify a new one. Uploads require Administrator access. |

## Optional ISAAC examples

These starting points are for ISAAC users with Advatek PixLite Mk3.
Install `@isaac-platform/isaac-node-red` separately and open the **ISAAC** folder
in the PixLite examples. Both flows import disabled. Read the setup notes in
each flow tab before enabling it. Use a protected network. The Schedule node
uses unencrypted TCP on port 8099.

| Example | What it does | Node-RED Flow Library |
| --- | --- | --- |
| [Monitoring](examples/ISAAC/Monitoring.json) | Sends controller readings to ISAAC every 20 seconds. | [Controller monitoring](https://flows.nodered.org/flow/0b8a80ee44362e540c42e178890f8cd6) |
| [Attraction cues](examples/ISAAC/Attraction%20cues.json) | Uses scheduled ISAAC Events to play a scene, select Blank or return to Live Data in either of two rooms. | [Scene playback with ISAAC Events](https://flows.nodered.org/flow/942cdd90eb24a013478f89b45f431878) |

## Compatibility and resources

[Advatek management guides](https://www.advateklighting.com/downloads/management-and-configuration-guides)
describe the controller interface.

Supports the PixLite Mk3 family using API v1.9 and v1.10.

Development used:

- Windows
- Node.js 24
- Node-RED 5.0.9
- A4-S and E16-S firmware 3.15.0 for SHOWTime control, and 4.0.0 for statistics and file downloads

Requires Node-RED 4.x or 5.0.9. Use Node.js 22.9.0 or later in the 22.x series, or 24.18.0 or later in
the 24.x series. Use a current patched release; Node.js 24 is recommended.

MIT licensed; the licence is included in the package.
