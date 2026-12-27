# ADR-020: The phone raises its own alert when the server ends a shift

- **Status:** accepted
- **Date:** 2026-12-27

## Context

ADR-016 tells the phone that the server closed a forgotten shift, and the status
screen explains it. A worker who does not open the app never sees it, and works
the next day undeclared.

ADR-016 suggested changing the text of the permanent "Recording your route"
notification. That does not work. `expo-location` refuses to restart its
foreground service while the app is in the background
(`ForegroundServiceStartNotAllowedException`), and the background is exactly
where the phone usually hears about the close.

## Decision

**The phone shows a local notification, using `expo-notifications`.** The upload
reply is still the only channel from the server. Nothing is pushed.

**It is raised once, when the event is first stored.** Every upload reply repeats
`server_status`, so raising it on every reply would buzz every 30 seconds.
`recordServerStatus` reports whether the row was new, and only a new row alerts.

**It is shown only if the server's close is the current status.** If the worker
pressed a button later than the close, that press wins and there is nothing to
say. If the server withdraws the close (ADR-014, 2026-12-23), the alert is
removed. It is also removed as soon as the worker declares anything.

**It is shown with the app open too.** The library drops a notification that
arrives in the foreground unless the app says otherwise, and this one is raised
only once, so a worker looking at the route map would never get it.

**It is silent from 21:00 to 07:00, phone time.** This is the normal case, not an
edge case: the sweep acts 8 hours after the last movement, so a shift forgotten
at 17:00 is closed at 01:00. Nothing is lost by waiting, because the worker only
needs to know before the next shift. Android fixes sound per channel, so there
are two channels.

**A failed alert never costs a reading.** It runs after the queue's bookkeeping
and its errors are logged and swallowed. A call that hangs is abandoned after 5
seconds, because uploads wait behind it. The status screen still says the same
thing.

**Permission is asked with the location permission.** Only Android 13 and later
ask at all.

## Alternatives considered

**Our own Kotlin module, about 40 lines.** No dependency, but a permanent piece
of native code to maintain, for something a maintained library already does.

**Push (FCM).** Still rejected, for ADR-016's reasons.

**Hold a night-time alert until 07:00.** Better manners than a silent one, but it
is a scheduled job that has to survive a reboot and be cancelled if the close is
withdrawn overnight. Silent and immediate needs neither.

## Consequences

- `expo-notifications` brings Google's messaging library into the APK. It is not
  configured: there is no `google-services.json`, so no push token exists. The
  library also adds about fifteen launcher-badge permissions that are not used.
  Android grants them without asking.
- If the process dies between storing the event and raising the alert, the alert
  is lost. The screen still explains. The opposite order would repeat the alert.
- A worker who turns notifications off only has the screen.
- 21:00 and 07:00 are guesses, and wrong for a night shift, whose alert would be
  silent in the middle of their working day.
- A worker who presses a button in the instant the alert is being raised can see
  it appear just after. A tap removes it.
- A phone on Android 13 or later that granted location to an older version is not
  asked for alerts until Grant is pressed again, on the diagnostics tab. That tab
  is also the only place location is granted, which a real release has to change.
- The small icon is the launcher icon, which Android draws as a plain shape. The
  tracking notification already looks like that. A proper icon needs a prebuild.
- Not in effect until an APK ships.

**Revisit when:** jobs (phase 9) need alerts of their own, or night shifts exist.
