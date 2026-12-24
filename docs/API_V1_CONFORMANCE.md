# IDauto API conformance layer (D007)

Standard: MYTHOS HUB `decisions/ADR-0007-api-standards.md` and
`standards/STD-003-apis-and-agent-tools.md` (rules R1–R5). Implementation:
`reference/api-v1.js`, a wrapper around the request listener of
`reference/api.js`. `reference/api.js` itself is not modified.

## What it adds

| Rule | What | Where |
|---|---|---|
| R5 | `GET /v1/health`: liveness, touches no dependency, `200 {"status":"ok"}` | `reference/api-v1.js` |
| R5 | `GET /v1/ready`: readiness. Checks the PostgreSQL pool (`SELECT 1`, 2 s timeout) and, when `IDAUTO_MEDIA_STORAGE_PATH` is set, that the media root is readable and writable. `200` when all pass, otherwise `503` + `Retry-After: 5` with a FICHES `not_ready` error naming the down dependency in `details`. No internal error text is returned. | same |
| R5 | Legacy `GET /health` (authenticated, inside `api.js`) is unchanged and stays available. | `reference/api.js` |
| R3 | Every error produced by this layer uses the FICHES v1 envelope (`docs/contracts/fiches-error.schema.json`, vendored from othoth77/fiches `schemas/v1/error.schema.json`, same `$id`). Codes: `not_found`, `method_not_allowed`, `not_ready`, `invalid_idempotency_key`, `payload_too_large`, `idempotency_key_reused`, `idempotency_key_in_progress`, `idempotency_result_unavailable`, `idempotency_store_full`, `idempotency_key_required`, `forbidden`, `internal_error`. Each carries `request_id` (the caller's `X-Request-Id` when well formed, otherwise generated), also returned as the `X-Request-Id` header. | same |
| R4 | `Idempotency-Key` on POST/PUT/PATCH/DELETE of every existing route (see below). | same |
| R2 | OpenAPI 3.1 document for the `/v1/` surface: `docs/contracts/idauto-v1.openapi.json`. The resolution and passport routes already have `docs/contracts/idauto-resolution.openapi.json` (IDA-G8). | `docs/contracts/` |

Tests: `tests/conformance/api-v1-conformance-test.js` (database-free, run by
`.github/workflows/ci.yml`): both directions between `V1_ROUTES` (exported
table and source text) and the OpenAPI document; undocumented `/v1/` paths
probed; every documented status exercised and validated; every error body
validated against the FICHES schema; wrapped vs unwrapped `api.js` answers
compared byte for byte; the idempotency rules below.

## Idempotency-Key (R4)

- Honoured when present on POST, PUT, PATCH and DELETE. Not applied to
  `/api/auth/*` (Better Auth reads the request itself) or to
  `/api/ingest/observations`, which already requires the header and stores
  keys persistently in PostgreSQL (`reference/ingestion.js`), or to `/session/*`
  (sets or clears the owner cookie, which is never replayed).
- **Lookups are not replayed**: `/api/resolve/plate`, `/vin` and `/manual`,
  `/api/identify/registration-document` and
  `/api/vehicles/:ref/identification/refresh`. They create and change no record,
  so repeating them is safe.
- **An answer that contains a VIN is not kept.** For a write
  (`/api/resolve/confirm`, workshop visits) the key is: the write runs once, and
  the retry gets `409 idempotency_result_unavailable`, `retryable:false`.
- Key: 1–255 visible ASCII characters, otherwise `400 invalid_idempotency_key`.
- **Authentication first.** On a route of `api.js`'s authenticated table every
  keyed request, a replay included, passes `api.js`'s own authentication before
  the body is read; its `401`/`403` answer is passed on. A replay also needs
  every scope the caller had when the first request ran, otherwise `403
  forbidden`: a handler may check, or show, more than its route's scope covers.
  The scopes are kept with the entry, not in the key. Such a request is
  authenticated again when `api.js` runs it, so it logs two `auth` decisions.
- Scope: the caller + method + path. The caller is the authenticated actor and
  organisation, so a retry after a new sign-in is still a replay. On routes
  without authentication it is a hash of the `Authorization` and `Cookie`
  headers sent, else of the client address. No credential is stored.
- Same key + same method, URL, `Content-Type`, `X-IDauto-*` headers and body: the first response is
  returned again (status, headers, body) with `Idempotent-Replayed: true`;
  the business operation is not repeated. `Set-Cookie` is never replayed.
- Same key + a different request: `409 idempotency_key_reused`, `retryable:false`.
- Same key while the first request is still running: `409
  idempotency_key_in_progress`, `retryable:true`. `Retry-After` is the time it
  has already run (at least 1 s, at most until the key expires). This also
  holds when the first client has disconnected: the operation goes on, and its
  result is stored for the retry. An operation that never ends its response keeps
  the key in progress until the TTL, because its outcome is unknown.
- `5xx`, `401`, `403`, `408` and `429` answers are not stored (a retry runs again).
- A response larger than 1 MiB is not kept, but the key is: the retry gets `409
  idempotency_result_unavailable`, `retryable:false`, and nothing runs again.
- **Not required by default** — existing clients keep working.
  `IDAUTO_REQUIRE_IDEMPOTENCY_KEY=1` makes a write without the header answer
  `428 idempotency_key_required` (excluded paths and reads are unaffected).
- **Counting before requiring.** Every write that reaches a known route without a
  key, on a path the switch covers, writes one JSON line to the service log when
  it ends: `event: write_without_idempotency_key`, `caller`, `method`, `route`,
  `status`. A person is only a role (`user:manager`), a service credential only a
  short hash of its name (`credential:…`), the rest `owner_session` or
  `anonymous`. The route is the pattern, never the path that was asked, and
  nothing of the request is logged. Requests refused before a caller is
  recognised are not counted. Turn the switch on when a caller list of 14 days is
  empty.
- **Store: in memory, per process.** TTL `IDAUTO_IDEMPOTENCY_TTL_SECONDS`
  (default 86400), at most `IDAUTO_IDEMPOTENCY_MAX_ENTRIES` entries (default
  10000), oldest finished entry evicted first, and at most
  `IDAUTO_IDEMPOTENCY_MAX_BYTES` of stored responses (default 64 MiB), over
  which the oldest responses are dropped and answer `409
  idempotency_result_unavailable`. Running entries are never evicted; a store
  full of them answers `503 idempotency_store_full` before the operation. Routes
  without authentication use a separate store of a tenth of that size, so
  anonymous callers cannot push out other entries. It does not survive a restart and is not
  shared between processes (IDauto runs one). A PostgreSQL-backed store would
  need a new migration applied to the production database, which requires the
  owner's approval; the store interface (`claim`/`complete`/`release`)
  is the seam for it (migration item M-2).

## Backward compatibility

- Requests without `Idempotency-Key`, and every path outside `/v1/`, are
  passed to `api.js` as the very same request object: responses are
  unchanged (proved by the suite, §3).
- Legacy error bodies are unchanged. `api.js` answers `{"error":"text"}`
  (sometimes with extra fields such as `reason`, `login`), which clients
  parse; changing it would break them. FICHES applies to the new `/v1/`
  routes and to the errors this layer emits. **Migration item M-1:** move the
  business routes to the FICHES envelope behind versioned `/api/v1/` aliases
  (R1, not added here), then retire the legacy shape with the clients.
- R1 (`/api/v1` aliases) is not implemented: an alias of every route would
  need the whole business surface documented in OpenAPI first (M-1).

## Activation (not done; operator decision)

`node reference/api-v1.js` starts the same server as `node reference/api.js`
(same `IDAUTO_API_PORT`, same environment, same background replica job) with
this layer in front. The production service keeps running `api.js` until the
operator changes its start command. Rollback: point it back at
`reference/api.js`.
