# web — fleet dashboard

Vite + React + TypeScript. Reads the Go API; writes nothing.

**Slice 3a is built:** a fleet board listing every vehicle with its newest position,
polled. Deliberately the dullest possible first screen — its job was to prove the whole
path works (proxy, fetch wrapper, hand-written types, polling) with nothing else in the
frame that could be the thing that broke.

The four decisions behind it are
[ADR-009](../docs/adr/009-dashboard-read-path.md): a dev proxy instead of CORS, polling
instead of SSE, no authentication while it stays local, and a 60-second derivation
interval.

## Running it

```bash
npm install                 # in this directory, once
npm --prefix .. run dev:api # the Go API, on :8080
npm run dev                 # this, on :5173
```

The API must be on **8080**. `vite.config.ts` proxies `/api` there and strips the prefix,
so the browser only ever talks to one origin. If the API moves, change the constant in
that file — it is not read from the environment, because that would mean `process` and
therefore `@types/node`.

## Layout

```
src/
  main.tsx            QueryClient defaults — the poll interval lives here
  App.tsx             the fleet board
  format.ts           pure display helpers, tested
  styles.css          plain CSS, no framework
  api/
    types.ts          hand-written wire types mirroring the Go json tags
    client.ts         fetch wrapper: relative URLs, typed errors
    queries.ts        TanStack Query hooks
```

## Two things to know before editing

**URLs must stay relative.** Always `/api/v1/...`, never an absolute origin. The proxy is
what removes CORS; hardcode `http://localhost:8080` anywhere in `src/` and it buys nothing,
and the eventual production choice stops being a config change.

**`src/api/types.ts` is hand-written, and the thing that keeps it honest lives in Go.**
`api/internal/api/contract_test.go` pins the exact JSON key set of every response, so
renaming a Go field fails a Go test that names this file. It also pins which keys *vanish*
when empty, which is the subtlety worth internalising:

| In Go | On the wire | In TypeScript |
|---|---|---|
| `*T` with `json:"f,omitempty"` | key **absent** when nil | `f?: T` |
| `*T` with `json:"f"` | key present, value `null` | `f: T \| null` |

Getting those backwards type-checks cleanly and fails at runtime. Note the limit: that
test catches Go-side changes only. It does not verify this file is correct — a field
mistyped here on day one passes every test in the repo.

## Checks

```bash
npm run typecheck   # tsc --noEmit, strict + noUncheckedIndexedAccess
npm run lint        # ESLint, type-aware, --max-warnings 0
npm test            # vitest
npm run build       # typecheck then a production build
```

All four also run from the repo root as `web:typecheck`, `web:lint`, `test:web` and
`web:build`, and the root `npm test` and `npm run lint` include them.

TypeScript runs under the same flags as `/mobile` — `strict` plus
`noUncheckedIndexedAccess` — so both halves of the TypeScript in this repo answer to one
standard. ESLint is 10.x here against 9.x in `/mobile`; type-aware rules are scoped to
`**/*.ts(x)` because `eslint.config.js` itself is not in a tsconfig project.

## Not here yet

MapLibre GL and Recharts are in the project's fixed stack but **not installed**. They
arrive with the slices that use them, so that each dependency lands in a commit whose
message can explain it.

No authentication. This is local-only and must stay that way until there is some — the
data is weeks of one person's real movement history.
