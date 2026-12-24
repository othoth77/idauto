# IDauto

**An open vehicle identity and history protocol.**

A vehicle outlives its owners, its plates, and the databases that describe it. IDauto gives
each vehicle a durable identity and a lifecycle record that any party can contribute to and
any party can verify — without any of them having to be trusted.

```
Citizen → Vehicle Identity → Digital Vehicle Passport → Evidence
        → Verification → Trust → Interoperability
```

---

## CONTACT OWNERSHIP NOTICE

**Person and organisation identity in Mythos is owned by [CONTACT](https://github.com/othoth77/contact)**,
the master contact registry (ids `CNT1`). IDauto is a *Contact Consumer*: in the target
state it stores only the owner's `contact_id`, plus its own vehicle, dossier, workshop and audit data.

**Integration in progress — shadow mode available, local owner store still authoritative until
migration is verified.**

| Item | State |
|---|---|
| SDK | vendored verbatim (one header line added, never edited locally): `reference/contact/contact-client.js` (CONTACT commit `2fc5599`) |
| Seam | `reference/contact/owner-identity.js`, mode `IDAUTO_CONTACT_MODE` = `off` (default) · `shadow` · `authoritative` |
| `off` | today's behaviour everywhere: no CONTACT call |
| `shadow` | the owner is still written to `idauto_vehicle_owner_contacts`; after the commit it is resolved in CONTACT and the CNT is stored in `contact_id`. CONTACT down → the request still succeeds, the row is marked `contact_sync_pending` |
| `authoritative` | implemented and tested, **not enabled anywhere**: CONTACT first, the row keeps only `contact_id`, an outage refuses the save (503) |
| Migration | `database/migrations/ida-c1-contact-owner-link.sql` — draft, not applied to any deployed database; it must be applied before `shadow` is switched on |
| Removal of the local owner table | **BLOCKED** until CONTACT is deployed and the backfill is verified (before/after counts) |

The owner-identity design described in `docs/PRIVACY_ARCHITECTURE.md` §1a (local owner contact
per workshop) is **Legacy** from now on: it remains the running behaviour until the switch, and is
kept for history.

---

## What IDauto is

A **protocol** for stating and verifying facts about a vehicle, plus a **reference
implementation** of that protocol.

- **Citizen-first.** Any citizen can create a passport for a vehicle they hold. No garage,
  dealer, insurer or authority has to sponsor them.
- **Free at the base.** Registration, the core passport and its QR representation are free
  and stay free.
- **Evidence-first.** Nothing in IDauto is simply "true". Every claim carries its source,
  its evidence, its observation, a confidence value, a verification status, a timestamp,
  and its issuer where one exists.
- **Privacy-separated.** The vehicle record and the owner record are different things.
  Personal data never enters the public record and never touches a public ledger.
- **Open.** The schemas, the event and credential formats, the verification rules and the
  reference implementation are open source under Apache-2.0.

## What IDauto is not

| Not this | Because |
|---|---|
| A blockchain project | Anchoring is one optional integrity layer at the bottom of the stack. The product is the identity and the evidence. |
| A car marketplace | IDauto never lists, prices, brokers or sells a vehicle. Marketplaces may *consume* IDauto passports. |
| A plate database | A plate is one mutable attribute of a vehicle, not the vehicle. Plates change; identity does not. |
| A truth oracle | IDauto records who claimed what, on what evidence, and how strongly it is corroborated. It does not adjudicate truth. |

> **Immutable does not mean true.** A cryptographic anchor proves a record existed at a
> point in time and has not been altered since. It proves nothing at all about whether the
> record was accurate when it was written. Anyone who conflates the two is misreading the
> protocol, and every part of this specification is written to keep them apart.

---

## The core objects

| Object | What it is |
|---|---|
| **IDauto Vehicle ID** | A stable, protocol-owned identifier for a vehicle. Independent of VIN, of registration plate, and of owner identity. It survives re-plating, resale, and re-registration. |
| **Digital Vehicle Passport** | The lifecycle record of one vehicle: what it is, what has happened to it, and what backs each of those statements. |
| **Evidence** | The artefact a claim rests on — a document scan, a photograph, an inspection report, an issuer-signed credential. |
| **Trust ladder (T0–T4)** | How strongly a given claim is corroborated, from self-declared to cryptographically anchored. See [`docs/TRUST_MODEL.md`](docs/TRUST_MODEL.md). |
| **Issuer** | A garage, insurer, fleet operator, inspector, dealer or authorised institution with a verifiable identity, able to sign claims about vehicles it has actually handled. |

---

## Trust ladder, at a glance

| | Level | Meaning |
|---|---|---|
| **T0** | Self-declared | Someone said so. No evidence attached. |
| **T1** | Documented | A supporting artefact exists and is attached. |
| **T2** | Professionally verified | A verified professional issuer attests it from direct handling. |
| **T3** | Institutional | An authorised institution is the source. |
| **T4** | Cryptographically anchored | The record's hash is anchored so tampering is detectable. |

T4 is a property of the *record*, not of the *claim*. A T0 claim can be anchored: the result
is a self-declaration that provably has not been edited since it was made. It is still a
self-declaration. Full definition in [`docs/TRUST_MODEL.md`](docs/TRUST_MODEL.md).

---

## Repository layout

```
docs/           specification, architecture, strategy, roadmap, migration record
protocol/       the open protocol — schemas, events, credentials, verification rules
reference/      the working reference implementation (Node.js, PostgreSQL)
                vehicle/ (plate normaliser, VehicleResolver, providers), parts/ (PartsCatalog,
                TecDocAdapter), workshop/ (WorkshopVehicleService), v12-routes.js, /atelier page
database/       PostgreSQL schema, migrations, synthetic seed data
config/         configurable rules and feature flags (no secrets)
ops/            operator tooling and runbooks — media integrity, backup, restore
src/            reserved layout for the protocol-era implementation — NOT yet implemented
web/            the IDauto Design System + citizen UI (docs/DESIGN_SYSTEM.md) — tokens,
                components, the Tunisian plate system, and the /  + /passport pages served
                by reference/api.js in the A5-PLATE PUBLIC phase only
tests/          the automated suite
```

`reference/` is where the code that runs today lives. `src/` is a reserved skeleton for the
protocol-era rewrite and contains no implementation — see [`src/README.md`](src/README.md).
Nothing in this repository pretends to be further along than it is.

---

## Current state — honest version

| Area | State |
|---|---|
| PostgreSQL schema (24 tables, zero owner-PII columns on vehicles and plates) | **IMPLEMENTED** — since IDA-UI-3 the owner's contact lives in a separate, per-workshop, audited table (`docs/PRIVACY_ARCHITECTURE.md` §1a, owner decision 2026-11-05) |
| Read + write API, atomic audit logging | **IMPLEMENTED** (reference implementation; for what is deployed, see the Deployment row below) |
| Content-addressed media storage | **IMPLEMENTED** |
| Community ingestion service, rate limiting, review queue | **IMPLEMENTED** (admin-only route; no public endpoint exists) |
| Off-host backup, restore-verified | **IMPLEMENTED** — a verified off-host copy of the database exists (2026-08-14); since then a nightly scheduled off-host backup (database + media), remote verification and a monthly restore test run on the host (re-checked 2026-10-30) |
| Real multi-user authentication | **IMPLEMENTED** for web users since IDA-V13 (see the Web authentication row below). Server-to-server callers still use the static bearer map `IDAUTO_ADMIN_IDENTITIES`; the Mythos OS auth service integration of [`docs/ROADMAP.md`](docs/ROADMAP.md) IDA-2E does not exist |
| Citizen passport, professional issuers, AI verification | **SPECIFIED**, not implemented |
| W3C Verifiable Credentials / DID interoperability | **SPECIFIED**, not implemented |
| Blockchain anchoring and Merkle batching | **SPECIFIED**, not implemented — no chain integration exists in this repository |
| Public capture surface | **BLOCKED** — legal review and real authentication outstanding |
| Deployment | **DEPLOYED** — idauto.tn since 2026-08-27 (public plate → IVID → passport, owner session, scanner) |
| Plate normalisation TU / RS / Arabic / OCR confidence (IDA-V12) | **IMPLEMENTED** — `reference/vehicle/plate-normalizer.js` |
| `VehicleResolver`: cache → local database → providers → manual, with provenance and history (IDA-V12) | **IMPLEMENTED** — external plate → vehicle provider for Tunisia: **NOT CONFIGURED / EXTERNAL** (`docs/VEHICLE_RESOLUTION.md` §3) |
| Parts: local catalogue + organisation stock, `TecDocAdapter` (IDA-V12) | **IMPLEMENTED** — TecDoc access **NOT CONFIGURED** (« Catalogue fournisseur non configuré ») |
| Workshop: visits, operations, orders, `/atelier` page (IDA-V12) | **IMPLEMENTED** — customer identity stays in the workshop's own system (opaque reference only) |
| Mock providers | tests only — refuse to construct in production |
| Carte grise scanner (IDA-V14 OCR) | **RETIRED** 2026-11-05 as the registration path — UI entry points removed, OCR routes answer 410 unless `IDAUTO_CG_OCR_ENABLED=1`; the photo storage stays |
| Application redesign (IDA-UI-1…3): one shell for every signed-in page (role-filtered sidebar, top bar with global search, notifications, language, profile), French / Arabic with RTL, manual vehicle registration with carte grise photos as evidence, vehicle dossier with maintenance history, technician interventions with the part source chosen by radio button, workshop dashboard, replaced parts, team, catalogue, account | **IMPLEMENTED** (branch `feature/ui-redesign-20261105`) — `docs/I18N.md`, `docs/API.md` « Workspace » |
| Client restructuring (2026-11-06): five-section menu (Tableau de bord · Véhicules · Ateliers · Pièces · Paramètres), dashboard of five database counts each linked to its list, workshop page (vehicles and repairs), parts with totals per declared source | **IMPLEMENTED** (branch `feature/client-restructure-20261106`) — superseded by IDA-UI-4 (`docs/SIMPLIFICATION_2026-11.md`) |
| Simplification IDA-UI-4 (2026-11-06): five menu links (Tableau de bord · Véhicules · Interventions · Pièces · Paramètres), vehicle form with only the plate required, file editing, one intervention form with several parts and a two-choice declared source, simple parts page, one light theme | **IMPLEMENTED** (branch `feature/simplification-20261106`) — `docs/SIMPLIFICATION_2026-11.md` |
| Operator console, admin only, read only: dashboard `/admin/dashboard`, vehicle registry `/admin/vehicles` + dossier `/admin/vehicle`, maintenance history `/admin/maintenance`, ateliers & data sources `/admin/sources`, data quality `/admin/quality` (+ French review queue `/admin/review`), security & audit `/admin/security`, one shared responsive sidebar (IDA-ADMIN-1..7) | **IMPLEMENTED** — [`docs/ADMIN_CONSOLE.md`](docs/ADMIN_CONSOLE.md) |
| Owner identity in CONTACT, the Mythos master contact registry (2026-11-20) | **IN PROGRESS** — shadow mode available, off by default; local owner store still authoritative (see « CONTACT OWNERSHIP NOTICE » above) |
| Web authentication: `/login` (e-mail + password, Better Auth), server-side sessions, HttpOnly + Secure cookie, roles admin / manager / technician (IDA-V13) | **IMPLEMENTED** — the manual admin access token is gone from every web page; Bearer remains for server-to-server integrations |

Every roadmap item is tagged IMPLEMENTED / SPECIFIED / PLANNED / BLOCKED /
LEGAL-REVIEW-REQUIRED in [`docs/ROADMAP.md`](docs/ROADMAP.md), and those tags are meant
literally.

---

## No mandatory token

IDauto functions with no cryptocurrency, no token, no NFT and no DAO. None is required to
register a vehicle, to issue a credential, to verify a passport, or to anchor a record. Any
future anchoring integration that requires one is disqualified on that basis alone.

---

## Getting started

```bash
npm install
cp .env.example .env          # then fill it in — never commit .env
createdb idauto
npm run migrate        # schema + every migration, in database/migrations/MANIFEST order (IDAUTO_DB_* env)
psql -d idauto -f database/seed-synthetic-test-data.sql   # synthetic data only
node tests/ida-2a-schema-and-plate-validation-test.js
```

`npm test` → `npm run test:offline` runs the database-free suites: **21 suites, 2039 assertions,
0 failures** on a clean checkout with no PostgreSQL and no `IDAUTO_DB_*` in the environment
(measured 2026-11-26, and re-proved on every push by
[`.github/workflows/ci.yml`](.github/workflows/ci.yml), which starts no database). The AUTO contract
suite runs there against its recorded fixture (replay, 32 assertions); with checkouts of
`othoth77/auto` and `othoth77/agents` it runs live instead and checks the fixture for drift
(27 assertions, 2034 in total) — [`docs/AUTO_CLIENT.md`](docs/AUTO_CLIENT.md) §5.

`npm run test:db` runs the suites that need a live scratch database; `npm run test:v12`,
`test:v13` and `test:v14` run the identification / auth / registration suites against one. Test
execution, including which suites need a live database, is documented in
[`ops/runbooks/TEST_RUNBOOK.md`](ops/runbooks/TEST_RUNBOOK.md). These four scripts run on every
push in [`.github/workflows/database.yml`](.github/workflows/database.yml), against a throwaway
PostgreSQL 16 built by `npm run migrate` from `database/migrations/MANIFEST` (the one ordering of
`database/schema.sql` and the migrations; a database migrated by hand is adopted with
`npm run migrate -- --baseline`, [`docs/DATABASE.md`](docs/DATABASE.md) §1a) and the synthetic seed.

The routes other systems use to find a vehicle and read its passport (public plate and passport,
`/api/passport`, vehicle search, reference resolution, the `/api/resolve/*` resolver) have a
machine-readable contract, [`docs/contracts/idauto-resolution.openapi.json`](docs/contracts/idauto-resolution.openapi.json)
(OpenAPI 3.1), which `tests/ida-openapi-contract-test.js` checks against the running server in both
directions.

> **Corrected 2026-09-22.** This paragraph said `test:offline` "runs the database-free suites",
> and it did not: `ida-v8`, `ida-v9` and `ida-v10` had been added to it and each opens a
> PostgreSQL connection, so `npm test` died on a clean checkout with `FATAL: db.js: missing
> required environment variable(s)` after eight suites had passed. Four suites that do pass
> offline — `ida4-foundation` (130 assertions), `identity-conformance` (81),
> `idauto-storage-ops` (73) and `ida4-ds-ui` — were named by no script at all and never ran.
> `tests/test-script-coverage-test.js` now fails if any suite is named by no script or by two.

---

## Documentation

**Protocol and architecture**
[`OPEN_VEHICLE_IDENTITY_PROTOCOL.md`](docs/OPEN_VEHICLE_IDENTITY_PROTOCOL.md) ·
[`ARCHITECTURE.md`](docs/ARCHITECTURE.md) ·
[`IDENTITY_ARCHITECTURE.md`](docs/IDENTITY_ARCHITECTURE.md) ·
[`TRUST_MODEL.md`](docs/TRUST_MODEL.md) ·
[`PRIVACY_ARCHITECTURE.md`](docs/PRIVACY_ARCHITECTURE.md) ·
[`BLOCKCHAIN_ARCHITECTURE.md`](docs/BLOCKCHAIN_ARCHITECTURE.md) ·
[`PART_IDENTITY.md`](docs/PART_IDENTITY.md) ·
[`protocol/README.md`](protocol/README.md)

**Product**
[`PRODUCT_SPEC.md`](docs/PRODUCT_SPEC.md) ·
[`CAPTURE_PIPELINE.md`](docs/CAPTURE_PIPELINE.md) ·
[`INGESTION_ARCHITECTURE.md`](docs/INGESTION_ARCHITECTURE.md) ·
[`FIXPERT_INTEGRATION.md`](docs/FIXPERT_INTEGRATION.md)

**Strategy, risk and governance**
[`ROADMAP.md`](docs/ROADMAP.md) ·
[`RISK_REGISTER.md`](docs/RISK_REGISTER.md) ·
[`ROADMAP_EVOLUTION_2026-08-18.md`](docs/ROADMAP_EVOLUTION_2026-08-18.md) ·
[`OPEN_SOURCE_STRATEGY.md`](docs/OPEN_SOURCE_STRATEGY.md) ·
[`BUSINESS_MODEL.md`](docs/BUSINESS_MODEL.md) ·
[`GO_TO_MARKET.md`](docs/GO_TO_MARKET.md) ·
[`GOVERNANCE.md`](GOVERNANCE.md) ·
[`CONTRIBUTING.md`](CONTRIBUTING.md) ·
[`SECURITY.md`](SECURITY.md)

**Identification, catalogue, workshop (IDA-V12)**
[`VEHICLE_RESOLUTION.md`](docs/VEHICLE_RESOLUTION.md) ·
[`ANPR.md`](docs/ANPR.md) ·
[`TECDOC.md`](docs/TECDOC.md) ·
[`DATABASE.md`](docs/DATABASE.md) ·
[`API.md`](docs/API.md) ·
[`DEPLOYMENT.md`](docs/DEPLOYMENT.md) ·
[`SECURITY.md` (implementation)](docs/SECURITY.md)

**Operations**
[`TEST_RUNBOOK.md`](ops/runbooks/TEST_RUNBOOK.md) ·
[`STORAGE_RUNBOOK.md`](ops/runbooks/STORAGE_RUNBOOK.md) ·
[`OFF_HOST_BACKUP_GATE.md`](ops/runbooks/OFF_HOST_BACKUP_GATE.md)

**History**
[`AI_HANDOVER.md`](docs/AI_HANDOVER.md) ·
[`IDAUTO_FINAL_AUDIT.md`](docs/IDAUTO_FINAL_AUDIT.md) ·
[`IDAUTO_PRODUCTION_READINESS.md`](docs/IDAUTO_PRODUCTION_READINESS.md) ·
[`MIGRATION_FROM_MYTHOS_PROD.md`](docs/MIGRATION_FROM_MYTHOS_PROD.md) ·
[`STANDALONE_MIGRATION_AUDIT.md`](docs/STANDALONE_MIGRATION_AUDIT.md) ·
[`CHANGELOG.md`](CHANGELOG.md)

---

## Provenance

IDauto was developed inside the Mythos OS monorepo (`othoth77/mythos-prod`,
`projects/idauto/`) from 2026-08-05 and extracted into this standalone repository on
2026-08-18. Stages IDA-0 through IDA-3 were completed there; that history is preserved, not
restarted. The full record is in
[`docs/MIGRATION_FROM_MYTHOS_PROD.md`](docs/MIGRATION_FROM_MYTHOS_PROD.md).

**This repository is canonical as of 2026-08-18.** The migration was verified from a clean
clone of this repository — 13 suites, 601 assertions, 0 failures, against a freshly created
PostgreSQL 16 database. Evidence:
[`docs/STANDALONE_MIGRATION_AUDIT.md`](docs/STANDALONE_MIGRATION_AUDIT.md) §11.

IDauto remains compatible with Mythos ecosystem services, but does not require any of them.

## Licence

Apache-2.0 for the software and the protocol specification — see [`LICENSE`](LICENSE).
The IDauto name and brand are not covered by that licence; see [`GOVERNANCE.md`](GOVERNANCE.md).

## Miniature / Details and cross-system workflow

See [Miniature/Details and Cross-System Workflow](docs/MINIATURE_DETAILS_AND_CROSS_SYSTEM_WORKFLOW.md) for the shared fiche model, one-click create/resolve orchestration, ID ownership, independent numbering, related-card navigation, and retry/recovery rules.


## AutoCatalog integration
AutoCatalog is the canonical parts catalog; IDAUTO remains the authority for vehicle identity and passport. Existing IDAUTO parts/stock functions remain operational/local, not global catalog ownership. See [docs/AUTOCATALOG-INTEGRATION.md](docs/AUTOCATALOG-INTEGRATION.md).
