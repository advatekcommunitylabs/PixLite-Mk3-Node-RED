# PixLite Mk3 for Node-RED

Control SHOWTime playback, monitor readings and transfer recorded content on
PixLite Mk3 controllers.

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

Controls and transfers recorded content. Content authoring, controller configuration,
recovery, firmware updates and pixel streaming are outside its scope.

## Setup and guides

In **Manage palette > Install**, search for `@advatek-community-labs/node-red-pixlite-mk3`.
For **Persistent WebSocket**, use version 1.2.0 or later.

Alternatively, run this command in your Node-RED user directory.

~~~sh
npm install @advatek-community-labs/node-red-pixlite-mk3 --ignore-scripts
~~~

Restart Node-RED, then import a flow from **Menu > Import > Examples > the PixLite package**.

1. Use a commissioned controller with existing scenes/playlists. Node-RED and
   the controller normally need addresses in the same subnet. Enable **Operator**
   under **User Management** in the PixLite Management Interface.

2. Open the controller configuration. Choose **Discover devices > Use selected device**,
   or enter its IPv4 address and choose **Identify device**. No MAC entry is needed.
   Reuse one configuration per physical device.

3. Enter **Operator Password** and an absolute **OpenSSL path** to OpenSSL 3.5.x
   on the Windows Node-RED host. Keep verified HTTPS, port 4443 and the
   **Advatek Mk3 device certificate** profile. Empty **Trusted CA PEM** uses the bundled root.

4. Try **Read media** and **Read status**, then choose your **Scene Name** or
   **Playlist Name** before playback.

For time-sensitive cues, enable **Persistent WebSocket** on the shared controller.
Deploy and wait for **WebSocket ready**. Existing flows keep using HTTPS by default.

The weekday example imports enabled; review its 18:00/23:00 times before deploying.

The **ISAAC** folder contains two optional starting points for ISAAC users with
Advatek PixLite Mk3. **Monitoring** sends readings to ISAAC. **Attraction cues**
uses scheduled Events to control playback. Only these examples require
`@isaac-platform/isaac-node-red`, installed separately.

Further setup, examples and error guidance are included in the installed package's
docs directory and each node's help.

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
