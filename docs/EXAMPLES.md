# Example flows

## First connection check

1. In **Menu > Import > Examples**, open **@advatek-community-labs/node-red-pixlite-mk3**
   and import **01 Manual controls**.
2. Open the **Read status** node, edit the controller using the pencil and
   follow [Getting started](GETTING-STARTED.md). Save and deploy.
3. Open **Debug** and click the button beside **Read status**. Look for
   **A4 status**. A4 is an example label and can represent any PixLite Mk3.
4. Click **Read media** to list scenes and playlists under **Available media**.
   Before trying playback, replace Welcome and Evening with files on your device.

Both reads leave playback unchanged. If the controller reports an error, check
**Errors and unknown outcomes** before sending another command.

## Standard examples

The seven examples below need no additional node package.

| Example | Try it | Result |
| --- | --- | --- |
| [01 Manual controls](../examples/01%20Manual%20controls.json) | Trigger scene, playlist or playback controls | Acknowledgement followed by status; Read media runs separately |
| [02 Sensor input](../examples/02%20Sensor%20input.json) | Occupied / Vacant | Boolean true plays Welcome; false pauses playback |
| [03 Weekday schedule](../examples/03%20Weekday%20schedule.json) | Review times, then deploy or press Inject | Evening at 18:00; Live Data at 23:00, Monday to Friday |
| [04 Two controllers](../examples/04%20Two%20controllers.json) | Run both | A4 plays Welcome; E16 plays Evening, with separate feedback |
| [05 Statistics monitoring](../examples/05%20Statistics%20monitoring.json) | Read statistics / Read capabilities separately | Raw statistics, temperature threshold changes, recovery and missing-observation detection |
| [06 Selected statistics](../examples/06%20Selected%20statistics.json) | Read one shared snapshot | Multiple typed readings, health transitions and stale detection |
| [07 File transfer](../examples/07%20File%20transfer.json) | Configure source/destination, then upload or download | Progress, exact-byte upload verification and Catch errors |

## ISAAC

These two examples are starting points for ISAAC users with Advatek PixLite Mk3.
Install `@isaac-platform/isaac-node-red` separately in **Manage palette**.
Open the **ISAAC** folder in the PixLite examples. Both flows import disabled.
Follow the flow tab notes on a protected network before enabling either flow.

- [Monitoring](../examples/ISAAC/Monitoring.json) sends readings to ISAAC every 20 seconds. Check **Is alive**,
  **Data quality** and **Last full read (UTC)** together.
- [Attraction cues](../examples/ISAAC/Attraction%20cues.json) uses scheduled Events to play a scene, select Blank or
  return to Live Data in two rooms. Supply your own scenes and schedule the
  return to Live Data explicitly.

Use one shared PixLite connection per controller across both flows.

## Selected statistics

The menu entry **06 Selected statistics** opens a tab called **06 Shared monitoring**.

One **Read statistics** collector feeds passive **Read value** blocks for
power, frame rate, temperature, storage and mode. Configure one controller and
press **Read controller**. Polling is manual by default. The temperature health
condition uses an editable 60 degrees Celsius example, not an Advatek limit.

After deploying the controller configuration, open a **Read value** block
and choose **Refresh device options**. The example's direct wiring selects
the controller. Choose a detected port, bank or universe as needed.

Quality and condition changes are separate from the raw value. The health block
reports stale data after 30 seconds without a current observation and preserves
an active fault while data is unavailable. The input universe flag remains raw.
Choose the actual universe in its selector before interpreting it.

## File transfer

In the controller configuration, enable **Allow file uploads** and enter the
**Administrator Password** set in the PixLite Management Interface. Set an
absolute source path and a unique destination filename. **Upload file** stages one
Buffer, transfers it and checks the downloaded bytes before reporting ready.
**Download file** returns the file bytes; its Debug block displays metadata only.
Use **Cancel this upload** to stop an owned active job.
Use **Refresh device options** to see microSD free space or choose an existing
file in the download block.

Nothing runs on import or deploy. Errors and partial uncertainty go to Catch;
there is no retry, deletion or playback. The default 16 MiB file limit and two-minute
job deadline are editable. Read [File transfer](USAGE.md#file-transfer) before
using large files, playlists or another application's content.

## Statistics monitoring

The example is read-only and imports without automatic polling. Configure one
controller, then press **Read statistics**. **Read capabilities separately**
reports model features and port counts; wait for the preceding read to finish.

Set `TEMPERATURE_LIMIT_C` in the flow tab's environment variables. Its default 60 degrees Celsius
is illustrative, not an Advatek operating limit. The core RBE block emits changes
between normal, above, not-reported, unavailable and stale. Missing temperature
does not prove the controller lacks a sensor. The Trigger marks a
missing observation after 30 seconds; this is receipt age, not sensor sample age.
Keep one copy per controller. Last-reported values are historical and remain
separate from current values. Redeploy starts a new observation history.

For unattended monitoring, configure an Inject interval appropriate to the
controller and request timeout, shorter than the stale timer. Shared connections
reject busy requests rather than queueing them. Catch reports read failures;
neither a failed read nor a stale report means the sensor value is zero.

## Sensor input

The Switch accepts boolean true/false, not strings. Repeated true inputs restart
the scene; repeated false inputs request Pause again. Add change detection or
debounce if needed, accounting for rejected/unknown outcomes. Start playback
before testing Vacant. Choose **Blank** instead of **Pause** if vacancy should
darken outputs.

## Weekday schedule

Imports **enabled**. Review controller settings and both Inject times before
deploying. Times use the **Node-RED runtime's timezone**. There is no startup
injection, interval repeat or missed-event catch-up.

At 23:00, **Live Data** returns control to configured incoming data. Choose
**Blank** instead if outputs should be dark. To suspend the schedule, double-click
the flow tab, select **Disabled**, then **Done > Deploy**.

## Two controllers and feedback

A4 and E16 are example labels; either connection can use any PixLite Mk3.
Reuse one configuration per physical device. The two paths are independent,
not synchronised, and one can fail while the other succeeds.

Watch Debug and Catch. Commands report acknowledged; the following status read
reports observed. For errors and sequencing, see [Using the nodes](USAGE.md).
