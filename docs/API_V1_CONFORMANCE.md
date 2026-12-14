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
| R3 | Every error produced by this layer uses the FICHES v1 envelope (`docs/contracts/fiches-error.schema.json`, vendored from othoth77/fiches `schemas/v1/error.schema.json`, same `$id`). Codes: `not_found`, `method_not_allowed`, `not_ready`, `invalid_idempotency_key`, `payload_too_large`, `idempotency_key_reused`, `idempotency_key_in_progress`, `idempotency_key_required`, `internal_error`. Each carries `request_id` (the caller's `X-Request-Id` when well formed, otherwise generated), also returned as the `X-Request-Id` header. | same |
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
  keys persistently in PostgreSQL (`reference/ingestion.js`).
- Key: 1–255 visible ASCII characters, otherwise `400 invalid_idempotency_key`.
- Scope: the caller (hash of the `Authorization` header, else of the `Cookie`
  header, else of the client address) + method + path. No credential is stored.
- Same key + same method, URL, `Content-Type` and body: the first response is
  returned again (status, headers, body) with `Idempotent-Replayed: true`;
  the business operation is not repeated. `Set-Cookie` is never replayed.
- Same key + a different request: `409 idempotency_key_reused`, `retryable:false`.
- Same key while the first request is still running: `409
  idempotency_key_in_progress`, `retryable:true`, `Retry-After: 1`.
- `5xx`, `408` and `429` answers are not stored (a retry runs again); nor is
  a response larger than 1 MiB.
- **Not required by default** — existing clients keep working.
  `IDAUTO_REQUIRE_IDEMPOTENCY_KEY=1` makes a write without the header answer
  `428 idempotency_key_required` (excluded paths and reads are unaffected).
- **Store: in memory, per process.** TTL `IDAUTO_IDEMPOTENCY_TTL_SECONDS`
  (default 86400), at most `IDAUTO_IDEMPOTENCY_MAX_ENTRIES` entries (default
  10000), oldest evicted first. It does not survive a restart and is not
  shared between processes (IDauto runs one). A PostgreSQL-backed store would
  need a new migration applied to the production database, which requires the
  owner's approval; the store interface (`get`/`begin`/`complete`/`release`)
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
