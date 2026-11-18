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

### Adding a flow means editing `e2e:syntax`

`maestro check-syntax` takes a single **file**, not a folder — the script
passed `.maestro` for months and had never run, failing with
`.maestro (Access is denied)`, which reads like a permissions problem and is
not. So `e2e:syntax` now names both flows explicitly, and **a third flow is
not checked until it is added to that line** in `mobile/package.json`.

That is deliberate: a glob matching nothing silently is how the script came to
be broken in the first place, and an explicit list fails loudly when a file is
renamed. It is also now load-bearing — CI runs `npm run e2e:syntax` in the
`mobile` job, so the line is the only thing deciding what CI validates.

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

## Why the flows destroy nothing

`clearState: true` runs `pm clear`, which deletes the app's SQLite database and
with it the stored device id. A fresh device id **auto-registers a second
vehicle** and orphans all existing history — the same trap CLAUDE.md documents
for changing the signing key.

The in-app Clear button is a quieter version of the same mistake. `02`
originally tapped it to get a repeatable starting point; on its first real run
the phone was holding **309 unsent readings from actual driving**, and Clear
would have discarded all of them. It now reaches the same starting point by
draining, which is non-destructive and proves the drain works before the
interesting part begins.

Neither flow has a step that can lose data. Keep it that way: if a future flow
needs an empty queue, drain it, do not clear it.

## Why the flows match on `testID` and not visible text

The app had no `testID`s at all before this. Matching on visible text works,
but then the suite asserts on copy: renaming "Record 250" breaks a flow about
batching. `Stat` and `Button` derive an id from their label, so every counter
and button got a stable handle without touching a call site.
