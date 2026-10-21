# Maestro E2E flows

Two flows, both Android, both intended to run against a **real device**. They
exist to catch the one class of defect this project keeps hitting and unit
tests structurally cannot see: the code is correct and the running artifact is
not.

| Flow | What it proves |
|---|---|
| `01-launch.yaml` | The app cold-starts, SQLite opens, both tabs render, the native map view mounts. |
| `02-offline-drain.yaml` | 250 readings queue while uploads fail, survive a force-stop, and drain to the real API with nothing quarantined. |

## Running them

Maestro is **not** installed via npm and is not in this repo. It lives at
`E:\Tools\maestro` (cli-2.11.0) and ships a `maestro.bat`, so it runs natively
on Windows with a JRE — no WSL2, contrary to what the Docker/WSL2 note in
CLAUDE.md implies for most tooling.

Add it to PATH once, at user level:

```powershell
[Environment]::SetEnvironmentVariable(
  'Path',
  [Environment]::GetEnvironmentVariable('Path','User') + ';E:\Tools\maestro\bin',
  'User')
```

Then, with the phone plugged in and unlocked:

```powershell
npm run mobile:e2e            # from the repo root
npm --prefix mobile run e2e:syntax   # validates the YAML, no device needed
```

`check-syntax` is worth running in isolation — it is the only part of this that
works without hardware, and it catches a typo'd command name before you spend
three minutes rebuilding an APK.

## Prerequisites the flows do not check for you

- **The APK must contain the `testID`s.** They were added in the same commit as
  these flows. An APK built before that will fail every assertion with
  "element not found", which looks like a broken flow and is not. Rebuild and
  reinstall first, and check the APK's mtime — this is the project's recurring
  failure mode, not a hypothetical.
- **The API must be reachable at `EXPO_PUBLIC_API_URL`** for `02` to drain. On
  LAN that means the dev machine's firewall rules for 8080 are active on the
  **Private** profile and the phone is on the same Wi-Fi.
- **`adb devices` must list exactly one device.** With both an emulator and a
  phone attached, pass `--device`.

## Why there is no `clearState`

`clearState: true` runs `pm clear`, which deletes the app's SQLite database and
with it the stored device id. A fresh device id **auto-registers a second
vehicle** and orphans all existing history — the same trap documented in
CLAUDE.md for changing the signing key. `02` uses the in-app Clear button
instead, which empties the queue and quarantine and leaves the identity alone.

## Why the flows match on `testID` and not visible text

The app had no `testID`s at all before this. Matching on visible text works,
but then the suite asserts on copy: renaming "Record 250" breaks a flow about
batching. `Stat` and `Button` derive an id from their label, so every counter
and button got a stable handle without touching a call site.
