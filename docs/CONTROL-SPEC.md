# Control contract

On HTTPS, SHOWTime uses API v1.9 and monitoring prefers v1.10 with v1.9 fallback.
Optional persistent WSS uses one negotiated v1.10 or v1.9 Operator session
for both. It admits one request at a time after successful device verification.
One cue can wait up to 100 ms for a monitoring cycle to finish successfully on
the same verified connection. The earlier of this limit and the cue expiry applies.
Flow behaviour is in [Using the nodes](USAGE.md).

| Node | Responsibility |
| --- | --- |
| pixlite-controller | Shared Operator client, credentials, identity, trust and operation lock |
| pixlite-command | Fixed controller/action and optional payload overrides |
| pixlite-read | One status, media, statistic or capabilities observation per input |
| pixlite-monitor | One capability-checked selected statistic per input; no polling or writes |
| pixlite-statistics | One collector per configuration; manual or explicitly enabled interval reads; complete snapshots and collection events |
| pixlite-value | Passive projection with identity, units and quality; optional counter change/rate |
| pixlite-health | Configurable conditions, hysteresis, sustain, stale observation and recovery |
| pixlite-transfer | Explicit bounded upload/download job, progress and Catch; no uncertain retry or automatic deletion |

| Saved action | Ordered request parameters |
| --- | --- |
| scene / playlist | modePlayback: op File, file, cnt, fadeMs |
| resume / pause / restart | playbackCtrl: op Play / Paus / Rst, fadeMs |
| previous / next | playbackCtrl: op Prv / Nxt, fadeMs |
| live | modeLive: fadeMs |
| blank / freeze | modePlayback: op Blank / Freeze, durMs 0, fadeMs |
| status | statusRead: path containing the empty root path |
| media | fileList: patterns *.scn and *.pl |
| statistics | statisticRead: path containing the empty root path |
| capabilities | constantRead: path containing dev |
| monitor | constantRead dev followed by statisticRead with the selected subtree, under one lock |
| snapshot | constantRead dev; configRead auxPort, pix.dataSrc, trig.src; statusRead root; statisticRead root, with section times |
| upload | fileList; statusRead; fileUpldStart; sequential binary fileUpldBlock; fileList and complete byte readback |
| download | fileList followed by bounded GET of the negotiated microsd filename |

Transfer uses a job-scoped verified HTTPS agent. Every new connection retains
the existing trust/MAC/chain/purpose gate; a socket is never returned before
verification. Block acknowledgements require matching resp/id and no result.
Inter-block and whole-job deadlines are distinct from bounded cleanup.
The client lock remains held until owned transport cleanup settles. Incomplete
cleanup prevents another operation. Catalogue preflight is not an atomic
create-if-absent guarantee against external writers.

Monitoring metric paths and units follow API v1.10 Rev A build 1, section 7.13.
Null/missing readings are never converted to healthy or zero values. Host receipt
time is not sensor sample time. Universe timeout flags remain literal because
the supplied specification does not establish their loss/recovery polarity.

Source: Advatek Lighting, PixLite Mk3 API v1.9, V20260617, sections 4, 6,
7.7, 7.8, 7.9.5, 7.14 and 7.15. Preserve JSON parameter order.
Saved action resume displays as Play.

Discovery uses only ADAR's discovery opcode on a selected IPv4 interface.
Admin endpoints require flows.write. Only complete, unambiguous scans select
an identity; host edits invalidate it. No manual MAC entry is exposed.
Discovery is unauthenticated and does not replace certificate verification.

Editor option refresh takes a deployed controller ID and a fixed read type.
It uses the shared operation lock and verified HTTPS. The selector uses its
options device for editor assistance and reads the incoming snapshot at runtime.

Selection fills Advatek HTTPS, port 4443 and timeout of at least 7000 ms;
existing/imported settings persist until explicit selection.
See [HTTPS setup](HTTPS-PROFILE.md).
