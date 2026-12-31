# vcare-care-api — Care Service

Part of the **[Vcare Virtual Care Platform](https://github.com/OmarRedaX/Vcare)** — start there for the
PRD, architecture, service catalog, and cross-service contracts.

Owns **the medical marketplace**: doctor profiles and verification, specialties, schedules and computed
availability, consultations and the video session lifecycle, patient profiles, medical records, the help
center, and the audit log.

> **Status: all planned modules are built.** Specialties, doctor onboarding and verification, admin
> suspend/reinstate, schedules, search and computed slots, booking and the consultation lifecycle, video sessions,
> patient profiles, medical records and attachments, notifications, the help center, the audit log, and LLM
> complaint triage and pre-consultation summaries (`ai-assist`).
>
> **Verified 2026-12-23:** `npm test` 229 suites / 4633 tests pass, typecheck and lint clean. Integration tests run
> in CI and were not re-run locally for this update.
>
> **Not built:** `GET /internal/doctors/{userId}/summary` and `GET /internal/help-articles`, both designed for the
> Phase-2 AI service.
>
> **Verified locally 2026-12-31** (synthetic data, `main` code): the verification suite against the real Identity and
> real MinIO (255 pass, outage section skipped), then one journey: registration, doctor approval, search, booking,
> a two-participant video call in a browser through self-hosted LiveKit, medical record with attachment, access
> refusals, and suspension and reinstatement.
>
> **Providers, 2026-12-31:** one booking confirmation sent through Resend's test sender arrived in the inbox. An OpenAI triage
> call reached the API and was refused for lack of account credit, and Care answered `503 AiUnavailable`.
>
> **Not yet proven:** nothing is deployed, no verified email sender domain exists, video has only been tried on one
> machine (no TURN, no client app), and the LLM features have never had a real model response
> (`AI_PROVIDER=off` by default, synthetic data only).

## Stack

Node.js 24 · TypeScript 5.9 · Express 5 · tsyringe (DI) · Knex + PostgreSQL 17 (`btree_gist`) ·
ioredis + Redis 7 · zod (env schema) · class-validator / class-transformer (DTOs) · jose (JWT verification) ·
luxon · undici · AWS SDK v3 (S3) · self-hosted LiveKit (video) · Resend (email) · OpenAI (off by default) · Jest + supertest · ESLint 9.

One image, two processes: **care-api** (`src/server.ts` — public `:3001` under `/api`, internal `:3101`
under `/internal`) and **care-worker** (`src/worker.ts` — [ADR 0008](./docs/adr/0008-care-worker-component.md)).
Ports sit one above identity-service so both stacks run side by side.

## Run it locally

```bash
npm install
cp .env.example .env                      # synthetic local values; .env is gitignored
docker compose up -d postgres redis minio minio-setup   # Postgres 5433, Redis 6380, MinIO 9002
npm run migrate                           # apply migrations (rollback / status also available)
npm run migrate:ensure-app-login          # create the care_app login the service connects as
npm run dev                               # public :3001, internal :3101
npm run dev:worker                        # care-worker background loops
```

Authenticated routes need a running [identity-service](https://github.com/OmarRedaX/vcare-identity-api) on
`:3000` / `:3100` with a service client registered for Care.

Check both listeners:

```bash
curl -s http://localhost:3001/api/health/ready
curl -s http://localhost:3101/internal/health/ready
```

`docker compose up -d --build` instead brings up the whole stack (Postgres, Redis, MinIO, LiveKit, migrate,
care-api, care-worker) from the image. See [`docs/quickstart.md`](./docs/quickstart.md) for the full walkthrough.

## Test and check

```bash
npm run lint
npm run typecheck
npm test                      # unit
npm run test:infra:up         # Postgres 5434 + Redis 6381 (tmpfs, hermetic)
npm run test:integration      # reads .env.test (cp .env.test.example .env.test to reset it)
npm run test:infra:down
```

## Docs

| Read | For |
|---|---|
| [CLAUDE.md](./CLAUDE.md) | binding rules: stack, layering, security, clinical rules, workflow |
| [docs/INDEX.md](./docs/INDEX.md) | service docs router (architecture, runbook, quickstart, ADRs) |
| [contracts/openapi.yaml](./contracts/openapi.yaml) | the HTTP API — source of truth |
| [docs/architecture/](./docs/architecture/) | overview, api, data-model, rbac, availability, scheduling-slots, consultation-lifecycle, clinical-records, file-handling, help-articles, ai-assist, integration, resilience, infrastructure, deployment, capacity |
| [docs/adr/](./docs/adr/) | service-level decisions (0001–0036) |
| `docs/<module>/` | per-module brainstorm, spec, task list, and manual QA, for example [docs/consultations/](./docs/consultations/) |

Platform-wide docs (overview, deployment, capacity, integration, data ownership) live only in the hub —
see hub [ADR 0008](https://github.com/OmarRedaX/Vcare/blob/main/adr/0008-doc-placement-by-scope.md).

**Related repos:** [Vcare (docs hub)](https://github.com/OmarRedaX/Vcare) ·
[vcare-identity-api](https://github.com/OmarRedaX/vcare-identity-api)
