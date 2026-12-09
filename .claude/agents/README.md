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
| `verifier` | **nothing** — read and execute only | Sonnet | low |

Low effort on the verifier is deliberate, not a saving. A verifier that
reasons expansively starts forming opinions about whether a failure "really
matters", and the one thing that role must produce is an unopinionated binary.

## The loop

```
orchestrator: design, ADR, interface (signatures and types, no bodies)
                     |
        +------------+------------+
        |                         |
  unit-tester                   coder
  e2e-tester                  (implementation)
        |                         |
        +------------+------------+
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

Tests and implementation are written **in parallel**, against an interface the
orchestrator publishes first. That ordering is what buys independence: a test
written before the implementation exists cannot mirror the implementation's
mistakes, because there is nothing yet to mirror.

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

Only one of these rules is enforced by tooling: **the verifier has no `Write`
or `Edit` tool**, so it cannot alter what it is measuring. Everything else —
who owns which files, the iteration counters, the escalation cases — is
instruction, and holds because each agent's charter states it and the
orchestrator checks. Worth knowing, rather than assuming the sandbox is doing
work it is not.
