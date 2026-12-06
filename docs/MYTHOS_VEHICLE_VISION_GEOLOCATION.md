# MYTHOS Vehicle Vision & Capture Geolocation

**Status:** Proposed capability expansion — recorded for product planning only. This document does not claim that the capability is implemented or deployed.

## Objective

Extend the existing IDauto vehicle capture and identification workflow so that a capture session can collect both:
1. Registration-plate evidence and existing vehicle identity signals.
2. Vehicle photographs and machine-assisted visual observations.
3. Capture-time location and time metadata, when the capture device grants permission and provides a usable location fix.

The result is an evidence-backed vehicle observation linked to the stable IDauto Vehicle ID, not an assumption that every visual attribute is known with certainty.

## Capture workflow

1. Start a capture session and create a unique capture/event ID.
2. Capture one or more images with explicit view labels where available: front, rear, left, right, detail, damage.
3. Run the existing plate/ANPR path and associate plate observations with the capture event, preserving confidence and provenance.
4. Run vehicle-image analysis on the captured images, producing candidate observations.
5. Read geolocation from the capture device/browser only when permission is granted. Record the time at capture, not merely the later upload time.
6. Store original media unchanged; create derived/analysis copies separately and link them to the original by immutable media IDs and hashes.
7. Persist metadata and claims with provenance, confidence, and verification state.
8. Present low-confidence or conflicting observations for human review; never silently convert a model guess into a verified fact.

## Vehicle visual attributes

The vision pipeline may attempt to identify, where image quality and viewing angle support it:

- Exterior colour and colour variants.
- Make / manufacturer.
- Model and possible generation or model-year range.
- Body style (sedan, hatchback, SUV, pickup, van, etc.).
- Visible design cues such as grille, headlights, tail lights, wheels and trim.
- Visible exterior condition: scratches, dents, broken glass, missing parts, corrosion and other observable damage.
- Image quality, blur, occlusion, lighting and viewpoint.
- Multiple images and their view classifications.

Not every attribute is reliably inferable from one photograph. Store candidates, confidence, model/version and evidence references. Distinguish visual observations from registration-document facts, official registry facts and human/professional attestations.

## Geolocation and capture metadata

When the capture device supports location and the user grants permission, record:

- latitude and longitude;
- reported horizontal accuracy in metres;
- capture timestamp in UTC;
- device/capture-source identifier (non-secret, privacy-reviewed);
- capture event ID and image/media IDs;
- location acquisition status and source.

Suggested location states:
- `AVAILABLE`: valid location fix recorded.
- `PERMISSION_DENIED`: user/device denied location permission.
- `UNAVAILABLE`: device/browser provides no location.
- `TIMEOUT`: no fix obtained within the configured window.
- `LOW_ACCURACY`: fix exists but exceeds the configured accuracy threshold.

A desktop USB camera normally does not provide GPS itself; location comes from the computer or paired capture device. Browser/device permission is required, and indoor GPS may be unavailable or imprecise. Never infer capture coordinates from IP address. Do not substitute the vehicle owner's registered address for the vehicle's observed capture location.

## Evidence and data model (proposed)

A capture event should link:
- `capture_id`, `vehicle_id` (nullable until resolved), `captured_at`;
- `media[]`: media ID, original hash, storage reference, view label, dimensions, content type;
- `plate_observations[]`: raw/normalised candidate, confidence, source and review status;
- `visual_observations[]`: attribute, candidate value(s), confidence, model/version, evidence media IDs, provenance and verification status;
- `location`: latitude, longitude, accuracy_m, source, permission/status;
- `device`: pseudonymous device/capture-source ID;
- audit metadata and consent/permission context.

Use the repository's existing evidence, vehicle, media-integrity, provenance and audit conventions. Do not create duplicate vehicle identity or owner identity stores. Owner identity remains owned by CONTACT; IDauto stores only the appropriate contact reference under the existing integration contract.

## Claim and trust rules

- Every extracted attribute is an observation/claim with source, evidence, timestamp, confidence and verification state.
- AI output is not authoritative by itself and does not automatically reach a higher trust tier.
- Preserve conflicting candidates instead of forcing a single value.
- Link each claim to the exact image(s) supporting it.
- Human/professional verification is a separate event and must identify the verifier/issuer.
- Keep plate, visual vehicle attributes, document-derived attributes and location as distinct evidence classes.

## Privacy, security and retention

- Request location permission at the point of capture and explain its purpose.
- Do not collect location in the background or without a capture-linked purpose.
- Apply role-based access, audit access to precise coordinates, and avoid exposing coordinates in public passport views by default.
- Define retention, deletion, redaction and consent rules before production use.
- Keep personal/owner information separate from vehicle evidence and public records.
- Protect original images and location metadata as potentially sensitive evidence; never place secrets or credentials in this schema.

## Integration boundaries

- Reuse the existing IDauto capture, ANPR, media integrity, vehicle resolution, audit and CONTACT boundaries after an implementation audit.
- AutoCatalog may be consulted for candidate/reference data, but catalog matches remain suggestions until supported by evidence.
- Do not assume GPS availability from a camera alone.
- Do not block the existing plate capture workflow if optional visual analysis or geolocation is unavailable.
- Treat this document as a planning specification; implementation requires a separate code audit, data-model review, tests and staged rollout.

## Acceptance criteria for a future implementation

1. Existing ANPR/plate capture still works when location permission is denied.
2. Capture metadata records the actual capture time and explicit location status.
3. Coordinates are stored only when a permitted location fix exists, with accuracy and source.
4. Original images remain byte-identical and verifiable; analysis derivatives are separate.
5. Every visual attribute has evidence media IDs, provenance, confidence and verification status.
6. Low-confidence and contradictory results are reviewable and never silently certified.
7. Public views do not reveal precise capture coordinates by default.
8. Tests cover permission denial, unavailable GPS, timeout, low accuracy, multiple viewpoints, blur/occlusion, conflicting plate/visual outputs and failed image analysis.
9. The feature integrates with existing vehicle identity and CONTACT ownership boundaries without duplicating PII.
