---
title: Care Service — System Design
owner: care-team
service: care-service
status: draft
diataxis: explanation
last_verified: 2026-12-14
tags: [system-design, architecture, router, care]
related: [overview, data-model, adr-0021-identity-sync-engine-module, adr-0022-upload-intents-module, adr-0023-complete-deletes-quarantine-after-commit, adr-0024-next-available-rank-index-free-map-and-sweep, adr-0025-derived-name-index, adr-0026-discovery-degradation-when-redis-is-down, adr-0027-help-articles-shape-and-access, adr-0028-help-corpus-read-path-for-phase-2, help-articles, api, scheduling-slots, availability, consultation-lifecycle, clinical-records, rbac, integration, resilience, infrastructure, future]
---

# System Design — care-service

This page is the **router**. The design is sharded — one document per concern. Load only the shard you need.
Seeded from the PRD (`../vcare-hub/product/prd.md`) and `CLAUDE.md`; `/system-design <topic>` refines it.

| Shard | Read it when you need to… | Lens |
|---|---|---|
| [architecture/overview.md](./architecture/overview.md) | see containers, module map, layering, request pipeline | explanation |
| [architecture/data-model.md](./architecture/data-model.md) | look up tables, constraints, indexes, ERD (as-built DDL for `medical_records`, `medical_record_amendments` and `record_attachments` included) | reference |
| [architecture/api.md](./architecture/api.md) | look up routes with roles, ownership, audit | reference |
| [architecture/scheduling-slots.md](./architecture/scheduling-slots.md) | understand availability, timezones, booking re-validation, caches | explanation |
| [architecture/availability.md](./architecture/availability.md) | understand doctor search, the profile preview and the slots endpoint: the Redis rank index and free-map, freshness (remove-on-change, refresh, sweep), the name index, Redis-down degradation, worker loops, contract changes (slices 1 to 3 built 2026-10-21 and 2026-10-23, the name index included) | explanation |
| [architecture/help-articles.md](./architecture/help-articles.md) | understand the help center (built 2026-10-29): Markdown body, in-place edits, summary list, read access by account status, and the future internal Phase-2 corpus endpoint | explanation |
| [architecture/consultation-lifecycle.md](./architecture/consultation-lifecycle.md) | understand statuses, transitions, windows, flows D/E/F | explanation |
| [architecture/clinical-records.md](./architecture/clinical-records.md) | understand records (built with `records`, 2026-10-18: creation gate, 24 h lock, amendments, timeline, `hasRecord`, follow-up link), attachments on a record (built with `record-attachments`, 2026-10-20: author-only writes, cap of 20, audited download, removal only before the lock), and the AI boundary | explanation |
| [architecture/rbac.md](./architecture/rbac.md) | check permissions, per-route policies, viewer-aware DTOs | reference |
| [architecture/integration.md](./architecture/integration.md) | understand service tokens and Integration Cases 1–4 (Cases 1 and 2 built with verification; Cases 3 and 4 built with admin-doctors) | explanation |
| [architecture/resilience.md](./architecture/resilience.md) | understand timeouts, retries, durable jobs, idempotency, alerts | explanation |
| [architecture/infrastructure.md](./architecture/infrastructure.md) | look up env vars, connection settings, logging, errors, health, boot and shutdown | reference |
| [architecture/deployment.md](./architecture/deployment.md) | understand components (`care-api`, `care-worker`), availability/RPO/RTO, release smoke, bottlenecks, metrics and alerts | explanation |
| [architecture/capacity.md](./architecture/capacity.md) | check Care's load, compute, database, storage, and Redis sizing and its 10× check | explanation |
| [architecture/file-handling.md](./architecture/file-handling.md) | understand uploads (intent → S3 → verified complete), on-demand download URLs, bucket rules, contract changes, and the as-built verification and record-attachment specifics (§4a, §4b) | explanation |
| [architecture/ai-assist.md](./architecture/ai-assist.md) | understand the LLM features (built 2026-12-12; off by default, never run against real OpenAI): complaint triage and parse, pre-consultation summary, prompt-injection defences, limits, audit, retention | explanation |
| [architecture/future.md](./architecture/future.md) | see what is deferred and why | explanation |

## Key decisions
| ADR | Decision |
|---|---|
| [0001](./adr/0001-no-orm-knex-raw-sql.md) | No ORM — Knex + raw-SQL migrations |
| [0002](./adr/0002-slots-never-stored.md) | Slots are computed, never stored |
| [0003](./adr/0003-db-exclusion-constraint.md) | Non-overlap guaranteed by a `btree_gist` exclusion constraint |
| [0004](./adr/0004-cross-service-failure-policies.md) | Per-case failure policies for identity-service calls |
| [0005](./adr/0005-availability-and-recovery-targets.md) | 99.9 % availability, async replica, RPO/RTO targets |
| [0006](./adr/0006-health-split-redis-tier-2.md) | Redis Tier 2; health split into liveness and readiness |
| [0007](./adr/0007-log-derived-metrics.md) | Log-derived metrics (embedded metric format) |
| [0008](./adr/0008-care-worker-component.md) | Background work in a separate `care-worker` |
| [0009](./adr/0009-audit-logs-monthly-partitions.md) | `audit_logs` monthly range partitions, ≥ 6-year retention |
| [0010](./adr/0010-next-available-lazy-cache-worker-refresh.md) | `next-available` lazy cache + worker refresh (superseded by 0024) |
| [0011](./adr/0011-notification-outbox-and-reminders.md) | Notifications via transactional outbox; reminders via worker scan |
| [0012](./adr/0012-doctor-reinstatement.md) | Admin doctor reinstatement, retry-report-pending (Case 4) |
| [0013](./adr/0013-verified-direct-upload-lifecycle.md) | Direct-to-S3 uploads via temporary intent; row only after verified `complete` |
| [0014](./adr/0014-on-demand-download-urls.md) | On-demand, audited, 60 s presigned download URLs |
| [0015](./adr/0015-aws-sdk-storage-adapter.md) | AWS SDK v3 modular packages behind `lib/storage` |
| [0016](./adr/0016-foundation-runtime-dependencies.md) | Foundation runtime dependencies (`reflect-metadata`, in-house dev CORS, no `uuid`/`dotenv`) |
| [0017](./adr/0017-generic-helpers-and-transaction-scoping.md) | Generic helpers live in `lib/`/`pkg/`; transactions use Knex's handler form |
| [0018](./adr/0018-db-role-split-explicit-grants-partition-function.md) | Owner/app database roles and explicit grants; audit partition maintenance |
| [0019](./adr/0019-luxon-for-doctor-timezone-validation.md) | `luxon` validates doctor IANA timezones; canonical spelling is stored |
| [0020](./adr/0020-local-s3-emulator-image.md) | Local/test S3 emulator: digest-pinned frozen community MinIO build |
| [0021](./adr/0021-identity-sync-engine-module.md) | Identity-sync engine as its own module shared by verification, suspension and reinstatement (kind policies, injected clock, reason clamp, permanent Identity rejections) |
| [0022](./adr/0022-upload-intents-module.md) | Upload-intent lifecycle as its own `upload-intents` module shared by verification and record attachments (callback-based `complete`, unchanged lock namespaces and loop name, purge covers every kind) |
| [0023](./adr/0023-complete-deletes-quarantine-after-commit.md) | `complete` deletes quarantine after commit, retaining bytes for retry when its short transaction rolls back (K1) |
| [0024](./adr/0024-next-available-rank-index-free-map-and-sweep.md) | `next-available` as a Redis rank index with a 15-minute free-slot map, remove-on-change + refresh + sweep freshness, versioned slot-list keys (supersedes 0010) |
| [0025](./adr/0025-derived-name-index.md) | TTL-bound derived name index in Redis for the doctor name filter, headline-only fallback |
| [0026](./adr/0026-discovery-degradation-when-redis-is-down.md) | Doctor search degrades to price order with `meta.degraded` when Redis is down |
| [0027](./adr/0027-help-articles-shape-and-access.md) | Help articles are verbatim Markdown, edited in place, listed as summaries, readable by onboarding doctors |
| [0028](./adr/0028-help-corpus-read-path-for-phase-2.md) | The Phase-2 AI service reads help articles through a future internal endpoint (`help:read`) |
| [0032](./adr/0032-ai-features-inside-care-service.md) | Complaint parsing and the pre-consultation summary are built inside care-service |
| [0033](./adr/0033-llm-port-openai-responses-api.md) | LLM port with an OpenAI Responses API adapter (new dependency `openai`) |
| [0034](./adr/0034-ai-drafts-table-and-worker-generation.md) | AI drafts: one table for job and result, generated by `care-worker`, confirm or reject only |
| [0035](./adr/0035-llm-safety-privacy-and-limits.md) | LLM safety: data minimisation, injection defences, red flags, limits and daily budget |
| [0036](./adr/0036-ai-and-audit-retention.md) | Retention for AI draft text, usage counters and audit partitions |

`/system-design` 2026-09-15 (Care runtime, capacity, notifications, reinstatement) also produced hub ADR 0009
(doctor reinstatement via Care) and hub ADR 0010 (notification contact lookup). The file-handling session
(ADRs 0013–0015) produced hub ADR 0011 (browsers reach private object storage through presigned URLs).

Platform decisions that constrain Care (hub, 2026-09-15): ADR 0005 single public origin with edge path routing
(CORS dev-only) · ADR 0006 doctor account status changes only through Care (closes the known gap in
[integration.md](./architecture/integration.md)) · ADR 0007 managed container platform. This repo's `CLAUDE.md`
(Security rules → CORS; Cross-service integration → doctor account status) was aligned on 2026-09-15.

## Source of truth
**The API source of truth is [`contracts/openapi.yaml`](../contracts/openapi.yaml).** `architecture/api.md` and
module specs mirror it; on disagreement the contract wins and the prose is stale.

Platform-scope architecture lives **only** in the hub (hub ADR 0008), starting at `../vcare-hub/INDEX.md`: the
platform overview and C4 views (`architecture/overview.md`), deployment topology and availability roll-up
(`deployment.md`), shared capacity assumptions and sizing roll-up (`capacity.md`), integration cases
(`landscape.md`), data ownership, and Identity's synced contract. Care's capacity derivation and availability
targets are authored here ([capacity.md](./architecture/capacity.md), [deployment.md](./architecture/deployment.md))
and rolled up in the hub. The service summary the hub aggregates is [service-card.md](./service-card.md).
Start at [INDEX.md](./INDEX.md).
