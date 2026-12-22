# HTTPS setup

Use the **Operator** account enabled under **User Management** in the
PixLite Management Interface.

| Setting | Advatek device setup |
| --- | --- |
| IP Address / Hostname | Controller IPv4 address, without URL scheme, path or port |
| HTTPS / Port | On / 4443 |
| TLS profile | Advatek Mk3 device certificate |
| OpenSSL path | Absolute path to trusted OpenSSL 3.5.x on the Node-RED host |
| Trusted CA PEM | Empty uses the bundled Advatek device root |
| Operator Password | The controller's Operator password |
| Timeout (ms) | 7000 recommended; Advatek verification requires at least 5000 |

**Discover devices > Use selected device**, or **Identify device** for an exact
IPv4 address, stores identity internally and selects Advatek HTTPS, port 4443
and a timeout of at least 7000 ms. No manual MAC entry is required.
Review OpenSSL, password and CA settings separately.

Discovery requires a matching local IPv4 interface and subnet. Choose the
interface if ambiguous; check firewall and routing if no device appears.
Incomplete or conflicting scans cannot select a device. Changing the host
requires identification again. Existing/imported profiles retain their
settings until explicit selection.

The Advatek profile uses Windows PowerShell and OpenSSL on the tested Windows
host. Git for Windows may provide OpenSSL at
`C:/Program Files/Git/usr/bin/openssl.exe`; verify its version.

Discovery is unauthenticated. Each connection verifies the Advatek root,
certificate chain, purpose and exact MAC before releasing HTTP.
Never disable verification to resolve an error.

## Persistent WebSocket

For time-sensitive cues, select **Persistent WebSocket** on one shared
controller configuration. Use the identified IPv4 address and port 4443.
Deploy and wait for **WebSocket ready**. A command, read, monitor or statistics
node in an enabled flow keeps the connection open. Removing or disabling the
last such node closes it. Connecting checks the API version,
Operator access and device MAC. It sends no playback commands.

The socket uses the highest supported API revision (v1.10 or v1.9) for commands
and reads. Idle connections use a status read to check availability. Transfers
and editor refreshes continue to use HTTPS. Leave the option off for on-demand HTTPS.

A lost connection triggers a fresh verification with increasing retry delays.
If another client takes the last slot, free a connection and redeploy.
After authentication or identity failures, check credentials and device selection
before redeploying. If cleanup fails, check that the old client has stopped and
restart Node-RED before reconnecting. Missed commands are never queued or
retried over HTTPS.

For custom certificates, choose **Standard hostname / IP** and supply its trusted
CA if needed. The certificate must match the configured address. Hostnames and
unscoped IPv6 addresses are supported here; automatic Advatek identification
requires IPv4.
