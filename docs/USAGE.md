# Using the nodes

For connection steps, see [Getting started](GETTING-STARTED.md) and
[HTTPS setup](HTTPS-PROFILE.md).

## Commands

With [Persistent WebSocket](HTTPS-PROFILE.md#persistent-websocket) enabled, wait
for **WebSocket ready** before sending cues. One command can wait up to 100 ms
for an active statistics poll or idle check to finish. Further commands are
rejected as busy. A failed poll cancels the waiting command. A status read,
file transfer or another command still blocks new commands immediately.
For an explicit expiry, set
`msg.pixlite.expiresAt` to the latest dispatch time in Unix milliseconds.
A missed acknowledgement leaves the outcome unknown. Read status before
deciding whether to issue another command.

Each input triggers the configured controller and action, even when payload is
false or null. Filter sensor messages upstream. Default labels and icons follow
the action; a custom **Name** overrides the label.

| Action | Behaviour |
| --- | --- |
| Play a Scene / Play a Playlist | Select existing content |
| Play / Pause | Resume or pause current playback |
| Restart current scene | Restart the scene or playlist item and resume a pause |
| Skip to previous scene / Skip to next scene | Navigate an active playlist and resume a pause |
| Live Data | Use configured incoming data |
| Blank / Freeze | Blank outputs or hold the last frame |

Previous stops at the first item; next wraps unless the finite playlist count
has completed. Restart affects the current scene, not the whole playlist or
controller. Blank differs from **Stop Transient Mode**, which is not implemented.

| Field | Accepted values |
| --- | --- |
| Scene Name / Playlist Name | Exact, case-sensitive existing name; extension normally omitted |
| Number of Times | 0 loops forever; 1 plays once; 2..65535 is finite |
| Fade Time (ms) | Integer 0..4294967295; 0 is immediate; V fade passes through zero intensity |

Names allow printable ASCII, at most 63 characters including extension, without
paths, wildcards or `< > : " / \ | ? *`. Full filenames with the correct lowercase
`.scn` or `.pl` extension are accepted unchanged. For a literal name ending in
an extension, include both, for example `Archive.scn.scn`. Saved flows, requests
and reads retain extensions. Editor validation does not check file existence,
executable availability or connectivity.

## Payload overrides

Normally payload is only a trigger. Enable **Payload overrides** to supply:

~~~json
{"file":"Evening.scn","count":1,"fadeMs":500}
~~~

`file` requires the full extension; `file` and `count` apply only to
**Play a Scene** / **Play a Playlist**. Other commands accept only `fadeMs`.
Omitted values retain node settings. Numbers must be numbers. Unknown keys,
including action, host and credentials, are rejected.

## Monitoring

Connect **Read statistics** to any number of **Read value** nodes. Use one
collector per controller configuration. The collector reads capabilities,
statistics, operating status and the configuration needed to interpret them.
Its snapshot includes a cycle ID and separate observation times; the reads
are sequential, not an atomic sensor sample.

Polling defaults to **On input only**. Periodic polling is opt-in, waits for the
configured interval after each completed cycle, and never queues catch-up work.
Busy controllers produce a paused collection event, not an offline claim.
A failed cycle emits no replacement snapshot. Collection events use output 2;
errors also reach Catch. Redeploy cancels owned requests and timers.

**Read value** is passive. Choose a reading and the relevant port, bank, storage
or trigger index. For sACN/Art-Net, selecting the actual universe number keeps
selection stable when rows change. A blank universe retains row selection.

Choose **Refresh device options** to show readings, ports, banks and universes
detected on the controller. When the block connects directly to one statistics
source, it uses that collector's controller. Otherwise, select an **Options
device** for setup. Deploy the controller configuration before refreshing.
The settings show when options were last checked. You can keep saved choices
and enter values manually when the controller is unavailable. Use **Show all**
to see readings that the device did not report as options.

| Reading family | Selection / units |
| --- | --- |
| CPU temperature and usage | Degrees Celsius / percent |
| Power sensing and output state | Bank or pixel port; V/A or native mV/mA |
| Pixel and auxiliary data | Rates, synchronization, overruns and input availability |
| Ethernet | Port link/speed/duplex and traffic/discard/filter counters |
| sACN / Art-Net | Universe identity, source/priority where supported and counters |
| Triggers and diagnostics | Configured input availability/rate and diagnostic count/text |
| Status and storage | Mode, playback/error, intensity factors, card/filesystem and bytes |

`msg.payload` includes `metric`, `value`, `unit`, `quality`, identity and
`observedAt`. Valid zero and false values are preserved. Unsupported or
unavailable readings have a null value. `reported` means valid returned data,
not healthy equipment. Observation time is not sensor sample time; `sampleTime`
is null. Passive selectors retain the source time rather than claiming freshness.
Native counters can be returned as totals, changes or per-second rates. A reset,
initial observation or non-increasing timestamp cannot produce a valid delta.

**Monitor health** adds configurable warning/error conditions, hysteresis,
sustain time and a stale timeout. Output 1 carries the reading and health;
output 2 reports transitions and recovery. Sustained changes require another
valid observation. Stale/unavailable data cannot clear an active fault. Keep
freshness monitoring enabled even if downstream value-change filtering is used.
Thresholds use the selector's output units and are installation-specific.
`health` retains the last valid condition; `effectiveHealth` is unknown while
data quality is not reported.

Power readings follow reported capabilities and auxiliary/sync readings follow
configuration context. `fuseGood=false` is not a universal overcurrent alarm;
use power state `OvrCur` for documented overcurrent. Raw sACN/Art-Net timeout
flags retain their literal values until their polarity is hardware-qualified.
Zero network input during stored playback and an unused Ethernet port need not
be faults. Define expected operation in the flow.

The original **PixLite monitor** remains a compatible one-shot reading node.
New multi-reading flows should use the shared collector. Monitoring, file transfers and
persistent WebSocket connections use API v1.10 when available and v1.9 otherwise.
On-demand HTTPS uses v1.9 for SHOWTime controls, status and media lists.

## File transfer

**Upload file** accepts one Buffer in `msg.payload`; **Download file** returns a
Buffer. Choose an exact ASCII `.scn` or `.pl` filename, or supply `msg.filename`.
Use ordinary Node-RED file/HTTP nodes to stage content. This node does not fetch
arbitrary URLs or write host files. Verified HTTPS is required.

Use **Refresh device options** for microSD status and free space. In download
mode, select an existing scene or playlist. For uploads, enter a new name.
The same refresh action gives the playback controls a choice of existing media.

Set the Administrator password in **User Management** in the PixLite Management
Interface. In the Node-RED controller configuration, turn on **Allow file uploads**
and enter the **Administrator Password**. Downloads continue to use Operator access.

Output 2 reports `jobId`, `stage`, `acknowledgedBytes` and `totalBytes`.
Upload becomes `ready` after catalogue-size and exact-byte download verification.
Download metadata includes SHA-256 and its verification level. Supply
`msg.expectedSha256` to require an expected hash; otherwise download verifies
catalogue size and reports `downloaded`, not expected-content verification.
File bytes are never filtered as credential text. Avoid logging file payloads.

Existing names are refused, including case variants. Playlists require their
referenced scene files to exist and be nonempty. Use unique deployment names:
the controller has no documented atomic create-if-absent operation, so a
simultaneous external writer cannot be excluded by catalogue preflight alone.
The default limit is 16 MiB, configurable up to 64 MiB. The whole job has a
configurable deadline; TLS/socket cleanup has a separate bounded stop reserve.
A job holds the shared controller lock; monitoring reports paused and its
watchdog can still report stale data.

Send `msg.cancel=true` and the reported `msg.jobId` to the same node to cancel.
When that node owns exactly one job, the ID may be omitted. Errors reach Catch
with stage, code, outcome and `partialPossible` in `msg.pixlite`. An uncertain
upload may leave partial media. There is no automatic retry, resume, overwrite,
delete, format or playback. Verified content bytes do not prove scene playback
compatibility or physical output. See [File transfer example](EXAMPLES.md#file-transfer).

## Reads and feedback

Each read input returns one observation in `payload`: a status object, media
`file/attr/size` records, a statistic object or controller constants.
Commands report `msg.pixlite.outcome = acknowledged`;
reads report `observed`. Metadata includes action, API, model, firmware,
requestId and a UTC `acknowledgedAt` or `observedAt` timestamp. Ordinary input
properties and `_msgid` are retained; payload is replaced.

**Controller statistics** reads the complete `statistic` object through
`statisticRead`. **Controller capabilities** reads the `dev` constants through
`constantRead`. These are read-only and share the existing verified connection.
No statistics reset or fuse-reset action is provided.

Statistics use the API's native units: input/output voltage in millivolts,
output current in milliamps, temperature in degrees Celsius and frame rates
in Hz. Null or missing power readings must not be treated as zero or healthy.
Use returned capabilities to check model support. `observedAt` records receipt,
not when the hardware last sampled a sensor. Retained values can repeat across
successful reads; no sensor sample timestamp is inferred.

See [Statistics monitoring](EXAMPLES.md#statistics-monitoring) for configurable
temperature thresholds, change/recovery events and a local stale-observation timer.

| Statistic path | Reading / units |
| --- | --- |
| `dev.bankVolt` | Input voltage per bank, mV |
| `dev.temp.current`, `dev.temp.min`, `dev.temp.max` | Temperature, degrees Celsius |
| `dev.cpu` | CPU usage, percent |
| `pixPwrOuts.current` | Output current per powered pixel port, mA |
| `pixPwrOuts.voltage` | Output voltage per supported pixel port, mV |
| `pixPwrOuts.fuseGood`, `pixPwrOuts.stat` | Powered-port availability and fuse/power state |
| `pixData.inFrmRate`, `pixData.outFrmRate`, `pixData.recFrmRate` | Input, output and recording frame rates, Hz |
| `auxData` | Per-auxiliary-port rates, synchronization and input statistics |
| `eth.extp`, `eth.intp` | Ethernet links and packet counters |
| `ethProt.inUni` | Configured Art-Net/sACN input-universe statistics |
| `trig` | Trigger-input frame rates and availability |
| `diag` | Diagnostic count and message |

Array indexes are zero-based; label ports and banks starting at 1 in a dashboard.
Use `constant.dev.pwrOut`, `pwrPixVolts`, `pwrBanksIn`, `pixPorts` and `auxPorts`
to interpret supported power readings and array lengths. The E-series can report
null powered-port statistics. No direct watts reading is documented here.

For eFuse monitoring, `fuseGood: false` alone does not establish overcurrent.
The documented `stat` values distinguish `Good` (active), `Inactv` (no bank
power) and `OvrCur` (overcurrent). `FuseBlwn` is preserved only on the API v1.9
fallback for legacy physical fuses; it is not a v1.10 power state.
These reads never reset a fuse.

The raw Art-Net/sACN statistics are exposed without inferring signal-loss alarms
from packet counts or frame rate alone. The v1.9 and v1.10 universe `timedOut` descriptions
do not explicitly define its boolean polarity; confirm that interpretation
against the matching approved schema and firmware before attaching a loss alarm.
Counters can wrap or reset, so a decrease is not proof of signal loss.

Field names and units follow Advatek Lighting, API v1.10 Rev A build 1,
section 7.13. The v1.9 fallback follows V20260617. Statistics were checked on
A4-S and E16-S controllers running firmware 4.0.0.

Sequence a status read after the command output and inspect `payload.state.err`.
Acknowledgement may precede playback; playlist replies may omit current-item
fields. Neither acknowledgement nor status proves physical light output.

## Errors and sequencing

Failures reach scoped **Catch** without success output. Inspect
`msg.error.message`, `msg.pixlite.code` and `msg.pixlite.outcome`.

| Outcome | Meaning |
| --- | --- |
| rejected | Invalid input, busy, access/identity failure or explicit API rejection |
| failed | Read or preflight could not complete |
| unknown | Command was dispatched but not confirmed |

**Do not wire Catch back into a command or retry unknown writes automatically.**
Read and reconcile state first; status cannot prove a brief restart occurred.
Cancellation cannot undo a dispatched command.

| Error | Check |
| --- | --- |
| invalid_config / invalid_input | Address, HTTPS, filenames and numeric values |
| busy | Another operation is running. Pace inputs. |
| not_ready / stale_command | Wait for WebSocket ready and issue a fresh cue |
| connection_limit / duplicate_controller | Reuse one configuration per device and close unused clients |
| operator_disabled / api_rejected | Operator access and playback prerequisites; inspect apiCode |
| identity_mismatch / tls_identity | Device selection or certificate address/identity |
| tls_purpose / tls_trust / tls_validity | Profile, CA and certificate validity; keep verification enabled |
| tls_verifier | OpenSSL path/version and local permissions |
| timeout / transport_error / http_error | Reachability and deadline; reconcile unknown writes |

Use one shared configuration per device: each permits one operation, including
preflight and reads, at a time. Other busy inputs are rejected. Separate
controllers operate independently, without synchronised or atomic output.
Other clients and device triggers can still change playback.

Polling is opt-in. No writes are replayed and no output controls run on startup,
deploy, reconnect or shutdown.
Each HTTP request has its own 50..30000 ms deadline; preflight makes the total
operation longer than one request.

## Message data

Node-RED credentials exclude passwords from ordinary flow exports. Protect its
credential files and encryption settings. Empty passwords work only when the
controller reports that none is required.

Known Operator and Administrator credentials are filtered from ordinary messages, not arbitrary
unrelated secrets. Live `msg.req` / `msg.res` handles remain intact for HTTP
Response routing. Inputs support up to 64 nested container levels and 10,000
enumerable properties; larger inputs are rejected before device access.
Unfilterable results produce `protocol_error`, never partial success.
