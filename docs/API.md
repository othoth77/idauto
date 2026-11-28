# API

**Last updated:** 2026-09-05 (IDA-V13). Base URL `https://idauto.tn`.

**Authentication (IDA-V13).** Web users sign in at `/login`; the server sets the session cookie and every `/api/*` call from a page carries it plus the header `X-IDauto-Session: 1`. Server-to-server integrations keep `Authorization: Bearer <service credential>`. `401` without either (body `{ error, reason: no_credentials|invalid_credentials, login: '/login' }`), `403` when the principal lacks the scope.

| Route | Answer |
|---|---|
| `GET /login` | the French sign-in page |
| `POST /api/auth/sign-in/email` `{ email, password }` | 200 + `Set-Cookie: idauto.session_token=…; HttpOnly; SameSite=Lax; Path=/` (+ `Secure` in production) · 401 `INVALID_EMAIL_OR_PASSWORD` · 429 after 5 failures/min per client |
| `POST /api/auth/sign-out` | 200, session row deleted (needs the cookie and an `Origin` header) |
| `GET /api/auth/get-session` | `{ session, user:{ id, name, email, role, org_id } }` or `null` |
| `POST /api/auth/change-password` `{ currentPassword, newPassword, revokeOtherSessions? }` | 200 |
| `GET /api/auth/list-sessions` · `POST /api/auth/revoke-session` · `/revoke-sessions` · `/revoke-other-sessions` | Better Auth session management |
| `GET /session` (header `X-IDauto-Owner: 1`) | `{ owner, user:{ name, email, role, org_id } | null }` |
| any other `/api/auth/*` (sign-up, social, e-mail reset) | 404 — users are provisioned with `ops/auth-users.js` |

Roles: **admin** (everything, may act for an organisation by naming `org_id`), **manager** (its organisation, incl. `vin:search`), **technician** (its organisation, no VIN). A manager/technician without organisation is refused with 403 `role_without_organisation`. Errors from the V12 routes are `{ error: <CODE>, message_fr, details? }` — never a technical string. Full organisation contract: `ID_AUTO_INTEGRATION.md`.

**Machine-readable contract (IDA-G8).** The public plate and passport routes, `GET /api/passport/:ivid`,
`GET /api/search/vehicles`, `GET /api/vehicles/:ref/resolve` and `POST /api/resolve/*` are described in
[`contracts/idauto-resolution.openapi.json`](contracts/idauto-resolution.openapi.json) (OpenAPI 3.1, schemas from
`protocol/schemas`), kept true by `tests/ida-openapi-contract-test.js`.

## Public (no token)

| Route | Answer |
|---|---|
| `GET /public/plates/:plate` | `{ plate_number, ivid }` — any accepted spelling (`230 TU 8646`, `230TU8646`, `230 تونس 8646`, `8646TU230`, RS) · 404 unknown/invalid · 429 |
| `GET /public/passport/:ivid` | the public passport (no VIN, no identification internals) |
| `GET /`, `/passport`, `/atelier`, `/admin` | static pages |

## Identification (IDA-V12)

| Route | Scope | Body / query | Answer |
|---|---|---|---|
| `POST /api/resolve/plate` | `vehicle:resolve` | `{ plate, ocr_confidence?, registration_type?, method?: 'camera_ocr'|'manual', confirmed? }` | `{ status: needs_confirmation|resolved|candidate|not_found, plate:{…}, vehicle?, candidate?, source, confidence, verified, cache, latency_ms, provider_errors[] }` · 400 `INVALID_PLATE` / `PLATE_AMBIGUOUS` / `PLATE_PARTIAL` |
| `POST /api/resolve/vin` | `vehicle:resolve` + **`vin:search`** (audited) | `{ vin }` | same shape, `vin:{…}` · 400 `INVALID_VIN` |
| `POST /api/resolve/manual` | `vehicle:resolve` | `{ manufacturer, model, motorisation?, year?, engine_code?, tecdoc_car_id? }` | `resolved` (exact local match) or `candidate` (+ `alternatives`) |
| `POST /api/resolve/confirm` | `vehicle:write` | `{ vehicle_ref?, plate?, registration_type?, vin?, candidate:{…}, method, source?, confidence?, action?: 'edit' }` | `{ status:'confirmed', vehicle }` — the ONLY call that writes an identification |
| `GET /api/vehicles/:ref/fiche` | `vehicle:read` | | the Vehicle record + `history[]`; `vin` only with `vin:search` (disclosure audited), else `vin_present` |
| `GET /api/vehicles/:ref/identification/history` | `vehicle:read` | | `{ vehicle, history[] }` |
| `POST /api/vehicles/:ref/identification/refresh` | `vehicle:resolve` | | `{ status: candidate|no_change, proposals[], provider_errors[], providers_configured }` — writes nothing |
| `GET /api/resolution/providers` | admin | | active providers, catalogue state, cache stats |
| `GET /api/metrics` | admin | | resolution metrics |

`:ref` = IVID or `internal_ref`. Vehicle record fields: `id, internal_ref, plate, plate_display, registration_type, plates[], vin?, vin_present, manufacturer, model, version, motorisation, engine_code, year, year_from, year_to, fuel_type, engine_cc, tecdoc_car_id, source, source_timestamp, confidence, verified, verified_by, verified_at, verification_method, fiche_status, created_at, updated_at`.

## Registration document — carte grise (IDA-V14)

| Route | Scope | Notes |
|---|---|---|
| `GET /api/vehicles/:ref/registration-document` | `document:read` | `{ vehicle, has_document, faces:{ 1: meta|null, 2: meta|null }, ocr:{ status, confidence, fields[] }|null }` — only the caller's organisation's document (admin: any) |
| `PUT /api/vehicles/:ref/registration-document/:face` | `document:write` | body = the optimised image bytes (JPEG/PNG/WebP, sniffed; ≤ 6 MB; 400–5000 px). Headers `X-IDauto-Original-Bytes`, `X-IDauto-Capture: auto|manual|none`, `X-IDauto-Quality`, `X-IDauto-Max-Edge`. 201 created / 200 replaced · 409 face 2 without face 1 · 413 too large · 415 not an image |
| `PUT …/registration-document/:face/thumbnail` | `document:write` | ≤ 512 KB |
| `GET …/registration-document/:face/image?variant=thumb` | `document:read` | the bytes, `Cache-Control: private, no-store` · 404 when absent or another organisation's |
| `DELETE …/registration-document/:face` | `document:delete` | manager / admin |
| `POST …/registration-document/ocr` *(retired: 410 unless `IDAUTO_CG_OCR_ENABLED=1`)* | `document:write` | `{ faces:[{ face, text, confidence }] }` → `{ fields[], candidate, comparison:{ items[{ key, proposed, current, status: same|new|conflict }], conflicts }, requires_confirmation:true }` — text parsed in memory, never stored |
| `POST /api/identify/registration-document` *(retired: 410 unless `IDAUTO_CG_OCR_ENABLED=1`)* | `vehicle:resolve` | former homepage « Rechercher par carte grise »: `{ faces:[{ face, text, confidence }] }` (face 1 mandatory, face 2 optional) → `{ status: found|not_found, identified_by: vin|plate|make_model|null, vehicle, ocr (technical only), options }`. Order: valid 17-char VIN (only with `vin:search`, audited), then plate, then exact make/model match. **Writes nothing** — no document stored, no vehicle created. Anonymous visitors use the plate read through `GET /public/plates/:plate` instead. |
| `POST …/registration-document/confirm` *(retired: 410 unless `IDAUTO_CG_OCR_ENABLED=1`)* | `vehicle:write` | `{ candidate, plate?, vin?, confidence }` → `resolver.confirm()` with method/source `carte_grise_ocr` |

Uploads and OCR runs: 60 per user per 10 minutes.

## Catalogue and parts

| Route | Scope | Notes |
|---|---|---|
| `GET /api/catalog/status` | `parts:read` | `{ local:true, supplier:{ configured, provider, message_fr } }` |
| `GET /api/catalog/manufacturers` · `/manufacturers/:id/models` · `/models/:id/vehicles` · `/vehicles/:carId` | `parts:read` | supplier walk; **501 `CATALOG_NOT_CONFIGURED`** without a configured catalogue |
| `GET /api/vehicles/:ref/parts?category=` | `parts:read` | `{ vehicle, parts[], sources:{local,supplier}, supplier:{status,error,message_fr} }` — local + supplier merged, each part labelled `source`; availability/price only for the caller's organisation |
| `GET /api/parts/search?q=` | `parts:read` | reference (space/slash-tolerant), OE, name, brand |
| `GET /api/parts/:id` | `parts:read` | `local:<n>` or `tecdoc:<articleId>` |
| `POST /api/parts` | `parts:write` | `{ reference, brand, oe_reference?, category?, name? }` → 201; an organisation's entry is visible to it alone |
| `POST /api/parts/:localId/compatibility` | `parts:write` | `{ vehicle_ref | tecdoc_car_id | manufacturer+model(+motorisation, year_from, year_to) }` |
| `PUT /api/parts/:localId/stock` | `stock:write` | `{ quantity, price_millimes?, currency?, org_id? (admin) }` |

## Workshop

| Route | Scope | Notes |
|---|---|---|
| `POST /api/workshop/visits` | `workshop:write` | `{ vehicle_ref? (a vehicle chosen in IDauto: opened from its dossier) | plate? | vin? | selection?, plate_read_method?, ocr_confidence?, plate_confirmed?, customer_ref?, reason?, org_id? (admin) }` → 201 `{ visit, identification }` — identification runs inline; the visit gets its vehicle only when `resolved` |
| `GET /api/workshop/visits?vehicle_ref=&status=` | `workshop:read` | the organisation's visits |
| `GET /api/workshop/visits/:id` | `workshop:read` | visit + operations + orders; 404 for another organisation's visit |
| `POST /api/workshop/visits/:id/identification` | `workshop:write` + `vehicle:write` | same body as `/api/resolve/confirm`; attaches the confirmed vehicle |
| `GET /api/workshop/visits/:id/parts?category=` | `workshop:read` | parts compatible with the visit's vehicle |
| `POST /api/workshop/visits/:id/operations` | `workshop:write` | `{ operation_type: diagnosis|replacement|service|repair|inspection|other, description?, part_id?: 'local:<n>', part_label?, part_reference?, quantity? (1–999), part_source: our_shop|customer_supplied|external_supplier (required with a part), part_condition?: new|used, performed_on?: YYYY-MM-DD (not in the future), notes?, status?: planned|done }` — the source is DECLARED by the technician, not proven (no invoice is held) |
| `POST /api/workshop/visits/:id/operations/:opId/status` | `workshop:write` | `{ status: planned|done|cancelled }` |
| `POST /api/workshop/visits/:id/close` · `/cancel` | `workshop:write` | 409 if not open |
| `POST /api/workshop/orders` | `workshop:write` | `{ visit_id?, supplier_ref?, lines:[{ part_id:'local:<n>', quantity, unit_price_millimes? }] }` → 201 draft |
| `GET /api/workshop/orders/:id` · `POST …/status` | `workshop:read` / `workshop:write` | `draft|placed|received|cancelled` |

`customer_ref` is an opaque identifier of the workshop's own customer record (1–64 chars, no spaces); a value that looks like a name or phone is refused.

## Workspace (IDA-UI-3) — registration, dossier, owner, search

Every route filters by organisation in SQL: an organisation sees the shared registry (identity, plates) plus only
ITS OWN interventions, documents and owner contacts; an admin sees everything.

**Owner identity — CONTACT (2026-11-20, integration in progress).** Owner identity is moving to
[CONTACT](https://github.com/othoth77/contact), the Mythos master contact registry. The owner routes below
keep their shape. `IDAUTO_CONTACT_MODE` = `off` (default, legacy: local store only) · `shadow` (local store
authoritative; the CNT is added after the commit; a CONTACT outage never fails the request) · `authoritative`
(**not enabled anywhere**; CONTACT first, CNT only, 503 on outage). `docs/PRIVACY_ARCHITECTURE.md` §1b.
**Known risk:** the owner search (`GET /api/search?q=`) puts the typed name or phone in the URL query string,
which proxies and access logs may record.

| Route | Scope | Notes |
|---|---|---|
| `POST /api/vehicles/register` | `vehicle:write` | manual registration from the carte grise: `{ plate: {type:'TU'\|'RS', series, number} (« 123 TU 4567 », « 123 RS 4567 ») \| "123 TU 4567", vin?, make (required), model?, variant?, year?, fuel_type?: petrol\|diesel\|lpg\|electric\|hybrid\|other, engine_cc?, seats?, gross_weight_kg?, category_code?, body_type?, colour?, engine_code?, owner?: {full_name, phone?, email?, address?} }` — a plate or a VIN is required. One transaction (plate/VIN locked): vehicle, IVID, plate, VIN, owner. 409 `vehicle_already_registered`: the IVID is given for a plate only with `plate:read`, for a VIN only with `vin:search`; a VIN conflict is a VIN lookup and is audited (`vehicle.search.vin`, digest only) even though the registration rolls back. 30 attempts/min per account (429). Photos then go to `PUT …/registration-document/:face`. |
| `GET /api/vehicles/:ref/dossier` | `vehicle:read` | `{ vehicle (VIN only with vin:search — audited), plates, documents{faces, can_upload, can_delete}, owner{recorded, can_read, can_write}, maintenance[interventions with operations, parts, source, technician], identification, scope }` |
| `GET /api/vehicles/:ref/owner` | `owner:read` | `{ contacts[] }` — this workshop's contact (admin: all); **every read audited** (`vehicle.owner.read`, no personal data in the row). Each contact also carries `contact_id` (the owner's CONTACT id, `CNT…`, or `null` while unlinked) |
| `PUT /api/vehicles/:ref/owner` · `DELETE` | `owner:write` | `{ full_name (required), phone?, email?, address?, notes? }` — supersedes the previous row (history kept); delete supersedes too. With `IDAUTO_CONTACT_MODE=authoritative` (not enabled anywhere) the owner is resolved in CONTACT first: **503 `CONTACT_UNAVAILABLE`** when CONTACT is down, **409 `CONTACT_REVIEW_REQUIRED`** when CONTACT cannot decide without a human |
| `GET /api/workspace/vehicles?q&page` | `vehicle:read` | the workshop's vehicles (visited, registered, documented, with an owner contact or a note); admin: all. `total` = rows matching the search; each row carries `odometer_km` |
| `GET /api/workspace/documents?page` | `document:read` | vehicles with carte grise photos |
| `GET /api/workspace/interventions?status&id&vehicle` | `workshop:read` | interventions with their operations |
| `GET /api/workspace/parts-used?source&org` | `workshop:read` | parts fitted at interventions with their **declared** source; `source` = `our_shop`\|`customer_supplied`\|`external_supplier`\|`unknown` (not recorded); `totals` per source and `total` over the scope (before the source filter); `org` narrows an admin to one workshop (ignored for others). No price: none is recorded for a fitted part |
| `GET /api/workspace/technicians` | `team:read` (manager, admin) | the workshop's accounts and their recorded activity |
| `GET /api/workspace/overview` | `vehicle:read` | the dashboard (IDA-UI-4): `vehicles`, `interventions`, `parts`, `parts_our_shop`, `parts_customer` — each the total of the list it opens (own workshop; admin: platform) |
| `DELETE /api/vehicles/:ref` | `vehicle:delete` | delete = archive (data kept; refused with interventions, or for a manager when another workshop holds data) — docs/SIMPLIFICATION_2026-11.md §4 |
| `PUT /api/vehicles/:ref/details` | `vehicle:write` | edit make, model, year, `odometer_km`, `notes` (the workshop's own note, ≤ 500) — docs/SIMPLIFICATION_2026-11.md §4 |
| `POST /api/workspace/interventions` | `workshop:write` | `{ vehicle_ref, performed_on, odometer_km, description, technician?, org_id? (admin), parts: [{ label, reference?, quantity?, source: our_shop\|customer_supplied }] }` → 201 `{ id }`, one transaction |
| `PUT /api/workspace/interventions/:id` | `workshop:write` | same body; parts with `id` updated, unlisted ones cancelled (kept), new ones added |
| `DELETE /api/workspace/interventions/:id` | `workshop:write` | cancel (kept; leaves counts and lists) |
| `GET /api/notifications` | `vehicle:read` | real counts, each with the page that lists them |
| `GET /api/search?q=` | `vehicle:read` | `{ groups: [vehicles, owners, interventions, parts] }`, ≥ 2 characters; the vehicles group needs `vehicle:search` and is the shared registry (identity only, as `/api/search/vehicles`), 30 searches/min per account; owners only with `owner:read` (own workshop, audited), VIN only with `vin:search` (audited), interventions of the own workshop |
| `GET /api/admin/roles` | admin | the role → scope matrix the server applies |

Security fix (2026-11-05): `GET /api/vehicles/:ref/facts` and `GET /api/passport/:ivid` no longer return the VIN fact
without `vin:search`; when they do, the disclosure is audited (`vehicle.vin.read`).

## Error codes (V12)

`INVALID_PLATE 400 · PLATE_AMBIGUOUS 400 · PLATE_PARTIAL 400 · INVALID_VIN 400 · VALIDATION 400 · FORBIDDEN 403 · VEHICLE_NOT_FOUND 404 · NOT_FOUND 404 · CONFLICT 409 · OCR_LOW_CONFIDENCE 409 · CATALOG_NOT_CONFIGURED 501 · PROVIDER_UNAVAILABLE 503 · CATALOG_UNAVAILABLE 503 · NETWORK_FAILURE 503 · PROVIDER_TIMEOUT 504`

## Operator console (IDA-ADMIN-1) — admin only

| Route | Answer |
|---|---|
| `GET /api/admin/overview` | registry page counts + health |
| `GET /api/admin/dashboard` | every module's headline counts for `/admin/dashboard`, recent writes (no actor/target; capture rows by day) |
| `GET /api/admin/vehicles?q=&make=&model=&year=&fiche_status=&verified=&include_merged=1&sort=&dir=&page=&page_size=` | paged registry; `q` matches IVID, internal_ref, current or historical plate, make/model prefix — never a VIN |
| `GET /api/admin/maintenance?kind=visits\|service_events&q=&org_id=&status=&operation_type=&identified=&from=&to=&dir=&page=&page_size=` | workshop visits (with operations) or service events across every organisation; no customer reference; visit mileage not recorded |
| `GET /api/admin/organisations?q=&status=&org_type=&sort=&dir=&page=&page_size=` | organisations with accounts per role, integration (credential count + scopes), measured activity; contact e-mail and tax id as presence flags only |
| `GET /api/admin/sources` | capture sources with usage, identification providers, parts catalogue state, service-credential counts (never a credential) |
| `GET /api/admin/quality?issue=&q=&page=&page_size=` | canonical identities with an open data-quality issue (disagreement, pending/conflict facts, pending observations, incomplete, no active plate) and the review backlog; no VIN, no restricted fact |
| `GET /api/admin/audit?event=&actor_type=&actor=&org_id=&target_type=&target=&from=&to=&page=&page_size=` | the audit trail; no old/new value, client hash or request id; capture rows keep event, actor type and day only |
| `GET /api/admin/accounts?role=&q=` | web accounts with role, organisation and session counts (no hash, token, address or user agent); service-credential counts; auth decision counters since process start |
| `GET /api/admin/vehicles/:ref/dossier` | one canonical identity and everything recorded against it; no VIN, no restricted fact, no customer reference |

In no scope table: every organisation credential gets 403. Contract and field lists: [`ADMIN_CONSOLE.md`](ADMIN_CONSOLE.md). Pages: `/admin/vehicles`, `/admin/vehicle?ref=`.

## Pre-V12 routes (unchanged)

Vehicles, plates, facts, observations, media, review queue, search (`GET /api/search/vehicles`), merge/split/resolve, passport, session — documented in `ID_AUTO_INTEGRATION.md` §5.
