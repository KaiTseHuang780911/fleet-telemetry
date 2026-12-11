# The agent team

Four subagents and a loop, for implementing a slice without the orchestrator
marking its own homework.

The orchestrator (the main session) owns design, the interface, the ADRs, the
conversation with Kevin, and every commit and push. It does not write
implementations and it does not declare anything passing.

## The agents

| agent | writes | model | effort |
| --- | --- | --- | --- |
| `unit-tester` | table-driven Go tests, Vitest units, Jest units | Opus | high |
| `e2e-tester` | HTTP-level integration, contract pins, Maestro flows | Opus | medium |
| `coder` | everything that is not a test | Opus | high |
| `verifier` | **nothing** — read and execute only | Sonnet | medium |

The verifier ran at **low** until 2026-12-11. The reasoning was that a verifier
which reasons expansively starts forming opinions about whether a failure
"really matters", and the one thing that role must produce is an unopinionated
binary. That is still true of the *verdict*. It turned out not to be true of the
*method*: on slice 3e the verifier reported that every file in the repo was CRLF
when not one was, because it chose a shell pattern that silently matched every
line. Medium effort buys care about how to measure. It does not buy latitude
about what passes.

### Why one verifier and not three

Kevin asked whether two or three verifiers would be better than one — more eyes,
less weight on a single pass/fail gate. For *judgment* that is right, and it is
what the `/code-review` step at the end of the loop is for. For *measurement* it
is not: the 3e failure was a wrong method, and three agents running the same
wrong command return the same wrong answer with three times the confidence.
Correlated error is not reduced by repetition. Raw output is what exposes a
broken instrument, which is why rule one of `verifier.md` is now to show it.

## The loop

```
orchestrator: design, ADR, interface (signatures and types, no bodies)
                     |
              unit-tester + e2e-tester
                     |
         orchestrator commits the tests  (red)
                     |
                   coder                 (implementation)
                     |
                 verifier  — runs the suites, names the artifact
                     |
            fail ----+---- pass
             |              |
           coder      orchestrator runs /code-review high
         (re-loop)           |
                      findings -> coder (re-loop)
                             |
                        clean -> Kevin, who decides the commit
```

Tests are written **first and committed before the coder starts.** The interface
— signatures, types and doc comments, no bodies — is what both sides work from,
and the orchestrator publishes it.

Two things come out of committing the tests first, and the second was not
obvious until the team was used in anger:

1. **Independence.** A test written before the implementation exists cannot
   mirror the implementation's mistakes, because there is nothing yet to mirror.
2. **Attribution becomes mechanical.** With the tests already committed, the
   coder's test-file diff is empty *by construction*, so `git diff` answers "did
   the coder touch a test" with no hook, no agent identity and nothing to
   remember. Before this, the verifier on slice 3e correctly spotted two
   modified test files and correctly could not tell whose they were; the
   orchestrator cleared it by cross-referencing two agents' prose, which is not
   a mechanism. A slice is therefore **two commits**: tests red, then
   implementation green. The history shows the loop rather than asserting it.

## Ownership

- The **test engineers own every test file.** The coder may read them and may
  never edit them.
- The **coder owns every other file.** The test engineers do not touch
  production code.
- If the coder believes a test is wrong, it **stops and says so.** It does not
  get to be right by edit. The orchestrator adjudicates, and if the answer is a
  design decision, it goes to Kevin.

This is the guardrail that matters most. A coder that can edit tests will
eventually produce a confidently green, completely broken result.

## Stop conditions

A counter per task. It **increments** when an iteration leaves the set of
failing tests no smaller, and **resets** when the set shrinks — so a coder
genuinely grinding through nine failures is not killed at three.

- **3 consecutive non-shrinking iterations** -> stop.
- **6 iterations total**, even with progress -> stop. "Fixes one of forty per
  round" is also a stuck loop.

Two cases escalate immediately and skip the counter, because looping on them
spends three rounds learning nothing:

1. The coder believes a test is wrong.
2. The failure is environmental — Postgres down, the API not running, no device
   attached.

On a stop, Kevin gets the failing output, what was tried each round, and the
orchestrator's read of why. Not "it failed three times".

## What the verifier verifies

"The tests passed" is a claim about some compiled or running thing, and it is
meaningless until you know which thing. This repo has lost five days to that:
see **The recurring failure mode** in `CLAUDE.md`. The sharpest case is the API
binary in `%TEMP%` that served port 8080 for a week while tests passed against
it, including tests for an endpoint it did not contain.

So the verifier reports *green against this artifact, produced at this time* —
never a bare green. Per surface:

| what runs | the artifact | the check |
| --- | --- | --- |
| `go test ./...`, `npm test` | the source tree, compiled fresh each run | report `git rev-parse HEAD` and whether the tree is dirty |
| anything hitting `:8080` | the **running process** | PID, path, start time vs `bin/api.exe` mtime. Start time earlier than the binary -> **stop** |
| a browser flow | `dist/` or the dev server | build output mtime vs source mtime |
| a device flow | the **APK** | mtime, and for build-affecting changes the *packaged* manifest or `javap -c` — never the source file |

The mobile rule is not paranoia. Expo modules ship prebuilt AARs, so editing
their `node_modules` sources compiles nothing and the build still goes green.

## Model choice

`coder` runs on Opus rather than Fable despite Fable being the more capable
model, for three reasons:

1. **2.5x the cost** ($10/$50 per MTok against $4/$20) for work that is
   tightly bounded — the coder receives an interface, a spec and tests it must
   satisfy. Fable's premium is for under-specified, long-horizon problems.
2. **Test sprawl and whole-file rewrites** are documented behavioural shifts on
   Fable that need prompt tuning away. Both are actively harmful here: the
   coder is forbidden from touching tests, and `CLAUDE.md` forbids unrequested
   refactoring.
3. Kevin has to **defend this code in an interview.** A larger, cleverer diff is
   worth less than a plain one.

Reach for Fable per-slice when the problem is genuinely hard — the device-side
`foldFix` rewrite is the one currently on the roadmap that qualifies.

## What is mechanically enforced, and what is not

Three things are enforced by tooling. Everything else is instruction, and holds
because each agent's charter states it and the orchestrator checks. Worth
knowing, rather than assuming the sandbox is doing work it is not.

**1. The verifier has no `Write` or `Edit` tool**, via its `tools:` frontmatter,
so it cannot alter what it is measuring. `tools:` is the only per-agent
restriction mechanism that exists.

**2. `.claude/settings.json` denies the irreversible commands**, and asks before
the ones that are sometimes right:

| rule | why this project in particular |
| --- | --- |
| `Read`/`Edit(mobile/credentials/**)` | the release keystore and its password. Not backed up anywhere else — losing it means the app can never be updated |
| `Read(**/.env)` | `mobile/.env` holds `GOOGLE_MAPS_API_KEY`. Keeping it out of a transcript is the cheapest way to keep it out of a commit |
| `Bash(git push --force*)` | the commit history is part of what this project is showing |
| `Bash(adb uninstall*)` — *ask* | uninstalling takes the SQLite outbox, the queued readings and the device id. A fresh device id registers a **second** vehicle and orphans all existing history |
| `Bash(expo prebuild*)` — *ask* | `--clean` deletes `android/local.properties`, and writing it back wrongly is a documented afternoon lost (ADR-006) |

**3. Nothing else.** Two limits are worth stating rather than discovering:

- **Permission rules are session-global; they cannot be scoped per agent.** So
  the ownership rule — coder may not edit a test — *cannot* be expressed as
  `deny: ["Edit(**/*.test.ts)"]`, because that would equally block the
  unit-tester, whose job is writing those files. It stays instruction.
- **Path rules bind the `Read`/`Edit` tools, not Bash.** `Read(mobile/.env)`
  is denied; `cat mobile/.env` is a Bash call and goes through Bash's own
  rules. Coverage is partial by construction.

A `PreToolUse` hook is where project code could run on every tool call, and it
can deny outright. It is not used here for the ownership rule because **its
payload carries no subagent identity** — a hook cannot tell the coder's write
from the unit-tester's.
