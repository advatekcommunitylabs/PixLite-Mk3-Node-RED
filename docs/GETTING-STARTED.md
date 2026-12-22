# Getting started

Use a commissioned PixLite Mk3. For playback, store a scene or playlist on the controller first.

## Install

In **Manage palette > Install**, search for `@advatek-community-labs/node-red-pixlite-mk3`.
Alternatively, run this command in your Node-RED user directory.

~~~sh
npm install @advatek-community-labs/node-red-pixlite-mk3 --ignore-scripts
~~~

Start Node-RED 4.x or 5.0.9 with that directory, then open
**Menu > Import > Examples > the PixLite package**.
The seven standard flows work with PixLite alone. For the separate
[ISAAC examples](EXAMPLES.md#isaac), install `@isaac-platform/isaac-node-red` first.

## Connect

1. Enable **Operator** under **User Management** in the PixLite Management Interface.
2. Open the example's controller configuration. Choose **Discover devices > Use selected device**,
   or enter its IPv4 address and choose **Identify device**. No MAC entry is needed.
   Node-RED and the controller normally share a subnet.
3. Enter **Operator Password** and **OpenSSL path** using [HTTPS setup](HTTPS-PROFILE.md).
4. Reuse one controller configuration per physical device.
5. Deploy, then try **Read media** and **Read status** before playback.
   Enter your content in **Scene Name** or **Playlist Name**.

From version 1.2.0, select **Persistent WebSocket** on the controller to keep
the connection open. Deploy and wait for **WebSocket ready** before sending cues.

**The weekday example imports enabled.** Review its controller and 18:00/23:00
times before deploying; schedules use the Node-RED runtime's timezone.

See [Example flows](EXAMPLES.md) and [Using the nodes](USAGE.md) for behaviour and errors.
