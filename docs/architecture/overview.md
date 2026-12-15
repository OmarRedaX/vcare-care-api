---
title: Architecture Overview
owner: care-team
service: care-service
status: draft
diataxis: explanation
last_verified: 2026-12-14
tags: [architecture, overview, modules, layering]
related: [system-design, help-articles, help-articles-spec, record-attachments-spec, data-model, api, integration, infrastructure, foundation-spec, specialties-spec, doctors-spec, adr-0017-generic-helpers-and-transaction-scoping, availability, adr-0024-next-available-rank-index-free-map-and-sweep, ai-assist]
---

# Architecture Overview — care-service

Care is one deployable Node.js service with **two HTTP listeners**, its own PostgreSQL database, Redis, and
four outbound ports (identity-client, video, email, llm) plus object storage. It is a modular monolith: one module
per bounded context, strict layering, no shared database with any other service. This is Care's own container
view; the platform C4 views, deployment topology, and capacity model live in the hub
(`../vcare-hub/architecture/overview.md`, `deployment.md`, `capacity.md`).

## Containers (C4 level 2)

```mermaid
flowchart LR
    subgraph clients[Clients]
        P[Patient web]
        D[Doctor web]
        A[Admin console]
    end
    subgraph care[care-service]
        PUB["Public listener :3001<br/>/api/*"]
        INT["Internal listener :3101<br/>/internal/*"]
        CORE["Modules<br/>(specialties … audit)"]
        AUTH["lib/auth<br/>(JWKS cache)"]
        IC["lib/identity-client"]
        VID["lib/video port"]
        MAIL["lib/email port (async)"]
        STO["lib/storage port"]
        LLM["lib/llm port"]
    end
    PG[("PostgreSQL 17<br/>care DB + btree_gist")]
    R[("Redis 7")]
    OBJ[("Object storage<br/>private bucket")]
    IDP["identity-service<br/>:3000 JWKS · :3100 internal"]
    VP["Video room provider"]
    EP["Email provider"]
    AIP["LLM provider (OpenAI)<br/>off by default"]
    TOOL["Admin tooling / future ai-service"]

    P & D & A -->|Bearer user JWT| PUB
    TOOL -->|service JWT, doctors:read| INT
    PUB --> CORE
    INT --> CORE
    CORE --> PG
    CORE --> R
    CORE --> IC
    PUB --> AUTH
    AUTH -->|JWKS fetch every 5 min,<br/>public listener| IDP
    CORE --> VID
    CORE --> MAIL
    CORE --> STO
    CORE --> LLM
    LLM --> AIP
    IC -->|token exchange,<br/>Cases 1-4| IDP
    VID --> VP
    MAIL --> EP
    STO --> OBJ
```

| Container | Role |
|---|---|
| Public listener (`PORT=3001`) | `/api/*` — every user-facing route and `/api/health/live`, `/api/health/ready`. Behind the public ingress. |
| Internal listener (`INTERNAL_PORT=3101`) | `/internal/*` — `/internal/health/live|ready` today; `GET /internal/doctors/:userId/summary` is designed in the contract, not built. Binds to the private interface; the ingress never routes `/internal`. |
| `care-worker` (separate component, same image) | Identity-sync retrier (built), upload-intent purge (built), audit partitions (built), notification outbox (built), reminder scan (built), outbox purge (built), `availability-refresh` and `availability-sweep` (built 2026-10-23; the worker now also holds its own Redis connection; [availability.md](./availability.md)), `ai-drafts`, `ai-retention` and `audit-retention` (built 2026-12-12; [ai-assist.md](./ai-assist.md)) ([ADR 0008](../adr/0008-care-worker-component.md), [deployment.md](./deployment.md)). |
| PostgreSQL | System of record for everything Care owns. `btree_gist` for the non-overlap exclusion constraint. `TIMESTAMPTZ`, UTC sessions. |
| Redis | Derived caches (`slots:*` with `slots-ver:*`, `next-available:index`, `free-map:*`, the `next-available:refresh` set and `next-available:swept-at`, and, since slice 3, `name-index` with its `name-index:building` side key and `name-index:built-at` stamp, all built; `identity:user:*`), idempotency records (24 h), rate-limit windows. Never a source of truth. |
| Object storage | Verification documents and record attachments under random keys; uploaded directly by browsers with presigned POSTs and turned into rows only after `complete` verifies the bytes; opened through on-demand, audited 60 s presigned GETs ([file-handling.md](./file-handling.md)). |
| auth (`lib/auth`) | User-token verification: Identity's JWKS cached in memory (`JwksCache`: 5-minute refresh, demand fetch on an unknown `kid` at most once per minute, keys trusted ≤ 1 h after the last success), `UserTokenVerifier` (jose `jwtVerify`), `userGuard()`. The JWKS fetch is a public-key read on Identity's public listener, not an integration case, so it does not go through identity-client. |
| identity-client (`lib/identity-client`, built for Cases 1 and 2; Cases 3, 4 and contacts planned) | The only code that calls identity-service's internal API: service-token cache, batch hydration (Case 2), status changes (Cases 1, 3, 4). |
| Video port (`lib/video`) | Creates rooms and issues short-lived per-participant join tokens from a third-party provider. |
| Email port (`lib/email`) | Sends notifications asynchronously; failure never affects the triggering write. |
| LLM port (`lib/llm`) | Structured model calls behind a concurrency cap and circuit breaker; adapters `off` (default), `fake`, `openai`. The only importer of `openai`. |

## Module map

| Module | Owns | Key tables | Talks to |
|---|---|---|---|
| `specialties` | specialty catalog | `specialties` | — |
| `doctors` | **Built:** own-profile onboarding, languages and specialty links, accepting toggle, local suspension check, and the read side `availability` consumes (`DoctorDiscoveryReader`: bookable candidate, page and view queries; `DoctorsService.findPublicViews`; the `DoctorChangeListener` port). The search and profile routes live in `availability` | `doctor_profiles`, `doctor_specialties`, `doctor_languages` (built) | `SpecialtiesService` for linked specialty validation; identity-client (Case 2/3); `availability` reads it through `DoctorDiscoveryReader` |
| `verification` | documents, application states, decisions | `verification_documents` (**built**, 2026-10-08; `upload_intents` is owned by `upload-intents` since 2026-10-19 and `identity_sync_jobs` by `identity-sync`) | identity-client (Cases 1, 2), `upload-intents` service, storage (download URLs) |
| `admin-doctors` (built 2026-10-09) | admin suspend (Case 3) and reinstate (Case 4) of an approved doctor; writes `doctor_profiles.suspended_*` and the sync status they imply; consultation flag behind the `SuspensionImpactProvider` port (no-op until `consultations`) | none of its own (reuses `doctor_profiles`, `identity_sync_jobs`) | `identity-sync` service, `access` (`AuditRecorder`), `doctors` (profile mapper) |
| `upload-intents` (built 2026-10-19, extracted from `verification`; ADR 0022) | the shared upload-intent lifecycle: intent creation, per-intent advisory lock (1101), the callback-based verify-and-promote `complete` flow, purge primitives and the `upload-intent-purge` worker loop (singleton lock 1103, every kind); no routes | `upload_intents` | storage; called by `verification`, `record-attachments` and the worker |
| `identity-sync` (built 2026-10-09, extracted from `verification`; ADR 0021) | the Identity status-sync engine: durable jobs, per-doctor advisory lock, kind policies, the `identity-sync` worker loop; no routes | `identity_sync_jobs` | identity-client (Cases 1, 3, 4); called by `verification`, `admin-doctors` and the worker |
| `schedules` (built 2026-10-09) | working hours, exceptions, consultation types, conflict detection (behind the `ScheduleImpactProvider` port; no-op until `consultations`) | `working_hours`, `schedule_exceptions`, `consultation_types` | `consultations` (conflict lookup), `availability` (cache invalidation) |
| `availability` (designed 2026-10-21; **slice 1 built 2026-10-21**: `GET /api/doctors/{id}/slots`, the `slots:` cache, the three real change-listener bindings; **slice 2 built 2026-10-23**: `GET /api/doctors`, `GET /api/doctors/{id}`, rank index, free-map, the `availability-refresh` and `availability-sweep` loops, Redis-down degradation; **slice 3 built 2026-10-23**: the name index (`NameIndexBuilder` step of the sweep) and the index-backed `name` filter; [availability.md](./availability.md)) | `GET /api/doctors`, `GET /api/doctors/{id}`, `GET /api/doctors/{id}/slots`: slot computation, the slots cache, the Redis rank index and free-map, the name index, the refresh and sweep worker loops; the real `ScheduleChangeListener` / `ConsultationChangeListener` bindings (no tables) | — (reads schedules + consultations + doctors; Redis) | `pkg/slots`, `schedules`/`consultations`/`doctors` (loader reads and listener ports), identity-client (Case 2 hydration, name index) |
| `consultations` | booking, reschedule, cancel, no-show, lists, calendar; `hasRecord` and the follow-up link via `records` (2026-10-18) | `consultations` | `availability`, `doctors` (bookability), `records` (`RecordLinksService`), email, identity-client (Case 2) |
| `sessions` | waiting room, calendar, join/start/complete/no-show, room tokens (built 2026-10-15) | `consultations` (session columns, via `ConsultationRowsService`) | video, notifications (`doctor_joined` outbox), identity-client (Case 2) |
| `patients` (built: profile 2026-10-11, doctor read 2026-10-12; timeline route lives in `records`) | patient profile (`GET/PATCH /api/patients/me`, `GET /api/patients/{patientUserId}`); `PatientsService.findProfile` serves the records timeline | `patient_profiles` | `consultations` (relationship check) |
| `records` (built 2026-10-18; attachment metadata plugged in 2026-10-20) | medical records, amendments, the patient timeline (`GET /api/patients/{patientUserId}/records`), `Consultation.hasRecord` and the follow-up link through `RecordLinksService`; reads `RecordAttachmentLinksService` for `MedicalRecord.attachments` | `medical_records`, `medical_record_amendments` | `consultations` (parties lookup, relationship port), `doctors` (suspension), `patients` (profile), `record-attachments` (metadata list), `audit`. No Identity call, no storage call |
| `record-attachments` (built 2026-10-20) | files on a medical record: upload intent, verified `complete`, audited 60 s `download-url`, soft `DELETE` before the 24 h lock, the cap of 20; the record views' attachment metadata (`RecordAttachmentLinksService`, database only); author-only writes, admin denied | `record_attachments` (plus `upload_intents` rows of kind `record_attachment`, operated by `upload-intents`) | `upload-intents` (shared `complete` flow), `records` (`RecordLinksService.findAccessRow` / `lockForNoKeyUpdate`, the exported `record_reader` resolver), `doctors` (suspension, also re-checked inside `complete`), `patients` (relationship port), `audit`, storage (`presignDownload`). No Identity call |
| `help-articles` (built 2026-10-29; [shard](./help-articles.md), [spec](../help-articles/spec.md)) | the help center and the Phase-2 corpus: `GET /api/help-articles` (summaries, keyset), `GET /api/help-articles/{id}`, admin `POST`, `PATCH`, `DELETE` (soft); audit actions `help_article.created`, `.updated`, `.deleted` (admin-action class); every response `private, no-cache`; not clinical data. `GET /internal/help-articles` for the Phase-2 assistant is designed (ADR 0028), not built | `help_articles` | `audit` (`AuditRecorder`), `lib/http/pagination`; no Identity call, no Redis cache, no worker loop |
| `audit` (read API built 2026-10-09) | append-only audit log (written through `lib/audit`) and `GET /api/audit-logs`: admin-only, time-bounded `[from, to)`, keyset page with a signed cursor; no table of its own beyond three read indexes, no audit row for the read | `audit_logs` | — (written by every module through `lib/audit`; the read module calls nothing) |
| `ai-assist` (built 2026-12-12; [shard](./ai-assist.md), [spec](../ai-assist/spec.md)) | complaint triage, parse and summary drafts, confirm or reject, token budget, draft-text retention | `ai_drafts`, `ai_usage_daily` | `lib/llm`, `consultations`, `doctors`, `patients`, `records` (history), `specialties`. No Identity call |
| `identity-client` (lib) | outbound Identity calls and their policies | — | identity-service |

Cross-module calls go through **services**, never another module's repository.

## Layering

```
src/app/<module>/   controller → service → repository     may import lib/, pkg/
src/lib/            built (foundation): config, di, error, logger, request-id, http (response, no-store,
                      pagination, cors, client-ip, route-pattern), validation, knex, redis, idempotency,
                      rate-limit, lifecycle, worker, async (`settle-within`, `single-flight`, `yield-to-event-loop`), types
                    built (access, 2026-10-02): auth (JWKS cache, verifier, userGuard), rbac (authorize,
                      boot route assertion, markers), audit (AuditRecorder, audit-partitions loop),
                      knex/app-login, redis/breaker
                    built (specialties, 2026-10-04): auth/require-auth, knex/pg-errors (23505 → constraint),
                      http/pagination text + µs timestamp cursors, validation/transforms (ToInt, ToBoolean),
                      validation/string-decorators (CodePointLength, NoControlCharacters)
                    built (verification, 2026-10-08): identity-client (service token, setUserStatus, getUsersBatch),
                      storage (S3 port + adapter), knex/session-advisory-lock, http/pagination signed-cursor
                    built (sessions, 2026-10-15): video (room-provider port, self-hosted LiveKit adapter since 2026-11-15 and a deterministic fake for tests,
                      factory refusing the fake in production), identity-client/hydrate
                    built (help-articles, 2026-10-29): http/private-no-cache (`privateNoCache()`, `Cache-Control: private, no-cache`),
                      http/pagination kind-tagged timestamp cursor (`decodeKindedTimestampCursor`)
                    planned: email
                    may import pkg/; never app/<module>
src/pkg/            pure functions: utils/time.ts, utils/canonical-json.ts, utils/uuid.ts, utils/id.ts (built);
                      slots/, utils/interval.ts (planned) — no env, no I/O, no clock (now is passed in)
```

- Controllers validate DTOs and call one service method; no business logic.
- Services own transactions, domain rules, audit calls, and the choice of identity-client policy.
- Repositories are exported functions with explicit column lists over Knex (see [ADR 0001](../adr/0001-no-orm-knex-raw-sql.md)).
- `pkg/slots` holds the whole availability algorithm so the slot endpoint and booking re-validation share one implementation. Built so far: the open-interval resolution (`resolveOpenIntervals`, DST, `24:00`), shipped by `schedules`; busy subtraction, slicing, window clipping and `computeSlots` (plus the free-map functions `toFreeMap`, `testFreeMap`, `baseBucketOf`, consumed by the rank index since slice 2), shipped by `availability` slices 1 and 2 (2026-10-21, 2026-10-23) ([scheduling-slots.md](./scheduling-slots.md)).

## Request pipeline (public listener)

```mermaid
sequenceDiagram
    participant C as Client
    participant RID as request-id
    participant H as helmet + CORS
    participant RL as rate-limit
    participant UG as user-guard
    participant AZ as authorize(policy)
    participant IDEM as idempotency
    participant CT as controller
    participant SV as service
    participant EH as errorHandler
    C->>RID: HTTP request (+X-Request-Id?)
    RID->>H: req.requestId set
    H->>RL: security headers
    RL->>UG: Redis sliding window
    UG->>AZ: verify JWT via cached JWKS, req.auth
    AZ->>IDEM: role, account state, email, checks, ownership (DB)
    IDEM->>CT: required on booking writes; replay or continue
    CT->>SV: validated DTO
    SV-->>CT: result (transaction + audit committed)
    CT-->>C: {success:true,data,meta} + X-Request-Id
    Note over EH: any thrown AppError / unknown error → one ErrorEnvelope
```

1. **request-id** — adopt a valid UUID `X-Request-Id` (lower-cased) or generate one; echo it; open the
   `AsyncLocalStorage` request context, so every log line written anywhere downstream (services, repositories,
   promise continuations) carries `requestId` without passing a logger around.
2. **helmet** (+ CORS allowlist in local development only — production is a single origin, hub ADR 0005); `Cache-Control: no-store` on clinical and consultation routes, `private, no-cache` on `/api/help-articles` (per-audience, non-clinical).
3. **rate-limit** — search/slots 60/min per IP and 120/min per user; booking writes 10/min per user; uploads 20/h per user.
4. **user-guard** — verifies the EdDSA token locally against Identity's JWKS; no network call per request.
5. **authorize(policy)** — deny by default, in this order: role → token status (onboarding: `pending|active|rejected`; everything else: `active`; `suspended` never) → `emailVerified` (booking) → policy checks (practising doctors: not locally suspended) → ownership resolved from the database ([rbac.md](./rbac.md) → Principles).
6. **idempotency** — required on book, reschedule, cancel.
7. **controller → service** — the service re-checks invariants inside its transaction and writes audit rows.
8. **errorHandler** — the single producer of the error envelope.

The internal listener runs request-id → service-guard (service token, `aud` contains `vcare-care`, scope) →
authorize → controller. It makes no outbound calls on its request path.

**As built by the foundation (2026-09-28).** Both listeners start with request-id → in-flight counter (graceful
drain) → request logger → `helmet()`; the public listener adds the dev-only CORS allowlist; then any `OPTIONS` not
answered as an allowed preflight → `404 NotFound`; `express.json` (100 kB); the health router and the module routers;
`notFound`; `errorHandler`. Rate-limit, guard, `authorize`, and idempotency are mounted **per router** by each module
(step order above), not globally. At the foundation only the health routes existed
([infrastructure.md](./infrastructure.md) → HTTP hardening, Health).

**As built by `access` (2026-10-02).** After mounting health and the module routers, both apps call
`assertRoutesAuthorized(app.router)`: a route without `authorize`, or without a guard before it, stops the process at
boot (health is exempt by marker; test-only routers are mounted after the check). `server.ts` starts the JWKS cache
(one background fetch + the 5-minute interval) and stops it first on shutdown. `care-worker` has its own Postgres pool
(`care-worker`, 10 connections, as `care_app`) and runs the loops listed in [infrastructure.md](./infrastructure.md) → Boot and shutdown. `care-api` and `care-worker` log in
as `care_app` (member of `vcare_app`); only `care-migrate` holds the owner credential
([ADR 0018](../adr/0018-db-role-split-explicit-grants-partition-function.md)).

**As built by `specialties` (2026-10-04).** The first business router: `src/routes.ts` mounts
`buildSpecialtiesRouter()` on the public listener with the full step order — `GET /api/specialties` runs
rate-limit (per IP) → user-guard → authorize → rate-limit (per user) → controller; `POST` adds optional idempotency;
`PATCH /api/specialties/:id` is guard → authorize → controller. No call to Identity, storage, or the worker
([specialties spec](../specialties/spec.md)).
