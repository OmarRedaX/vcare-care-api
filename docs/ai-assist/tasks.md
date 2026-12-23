---
title: AI Assist — tasks
owner: care-team
service: care-service
status: draft
diataxis: reference
last_verified: 2026-12-14
module: ai-assist
tags: [tasks, ai, llm]
related: [ai-assist, adr-0032-ai-features-inside-care-service]
---

# AI Assist — tasks

## Units
Serial, in this order: all three share `lib/config/env.ts`, `bootstrap.ts`, the contract and migration ordering, so the
parallel gate does not pass. No cross-service dependency.

| # | Unit | Owns | Depends on |
|---|---|---|---|
| U1 | LLM port and complaint triage | `lib/llm`, `ai_usage_daily`, red-flag and sanitiser code in `pkg/`, `POST /complaint-triages`, limits, budget, booking keyword check | — |
| U2 | Drafts and worker | `ai_drafts`, loop `ai-drafts`, booking hook, summary, list, confirm and reject | U1 |
| U3 | Retention | loops `ai-retention` and `audit-retention`, partition detach function | U2 |

## Legend
- [ ] todo · [~] in progress · [x] done

## U1 tasks
The number is the CLAUDE.md "Build order for a new module" step.

- [x] (0 contract) `createComplaintTriage`, `AiUnavailable`, `BookedConsultation`, `urgent_review` — applied with the spec (11.2)
- [x] (0 dependency) `openai@7.74.0` installed; SDK names of spec 3.7 verified against `node_modules`
- [x] (1 migration) `20261212120000_create_ai_usage_daily`
- [x] (1 migration) `20261212120100_add_followup_reason_urgent_review`
- [x] (pkg) `pkg/utils/model-text.ts` (normalise, unsafe-output detection)
- [x] (pkg) `pkg/utils/red-flags.ts` (matcher, keyword list, fixed emergency strings)
- [x] (lib) `lib/async/circuit-breaker.ts` (moved from `lib/redis/breaker.ts`) and `lib/async/semaphore.ts`
- [x] (lib) env keys (spec 3.12), `AiUnavailable` in `lib/error`, `REDACTED_KEYS` additions, `.env.example`
- [x] (lib) `lib/llm` port: `openai`, `fake`, `off` adapters, `GuardedLlmPort`, `createLlmPort`, DI binding
- [x] (2 enums-errors-types) `app/ai-assist` enums, errors, types, constants, `triage.v1` prompt and schema
- [x] (4/5 dto) `ComplaintTriageRequestDto`, `ComplaintTriageResponseDto`, `TriageOutputDto`
- [x] (6 repository) `ai-usage.repo`; `SpecialtiesService.listActive` and its query
- [x] (7 service) `AiBudgetService`, `ComplaintTriageService` + container registration
- [x] (8 policies) `policies.ts`, `rate-limits.ts`
- [x] (9 controller) `AiAssistController` + container registration
- [x] (10/11 routes, mount) `routes.ts`, `src/routes.ts`, `NO_STORE_PREFIXES`
- [x] (booking) `consultations`: keyword check in `bookOnce`, `urgent_review` flag and audit, reschedule keeps it, `BookedConsultationResponseDto`
- [x] (tests) developer tests; consultations contract tests updated for the new audit actions, enum and response
- [x] (tests) full pass ← /write-tests
- [x] (manual-qa) ← /manual-qa
- [x] (docs) service-card / INDEX / runbook metrics ← /update-docs

## U2 tasks
- [x] (0 contract) `requestAiSummary`, `listAiDrafts`, `confirmAiDraft`, `rejectAiDraft`, `AiDraft` and content schemas — applied with the spec (11.2)
- [x] (1 migration) `20261212130000_create_ai_drafts` (constraints, three commented indexes, grants)
- [x] (2 enums-errors-types) draft kinds, statuses, failure codes, audit actions, errors, types, constants
- [x] (3 entity) `AiDraft`
- [x] (prompts) `complaint-parse.v1`, `pre-consultation-summary.v1`, summary input budget, shared model-call helpers
- [x] (4 request-dto) `ListAiDraftsQueryDto`, `ParseOutputDto`, `SummaryOutputDto`, `IsSafeModelText`
- [x] (5 response-dto) `AiDraftResponseDto` (doctor only)
- [x] (6 repository) `ai-drafts.repo`; `consultations` flag query
- [x] (7 service) `records` `RecordHistoryService`; `doctors` `DoctorStatusReader`; `ConsultationRowsService.flagForRedFlag`
- [x] (7 service) `AiDraftQueueService` + parse queued in the booking transaction
- [x] (7 service) `AiDraftsService` (summary request, list, confirm, reject) + container registration
- [x] (7 service) `AiDraftWorkerService`, loop `ai-drafts`, `WorkerLoopDeps.llm`, `WORKER_POOL_MAX` 10
- [x] (8 policies) resolvers `ai_summary_requester`, `ai_draft_reader`, `ai_draft_reviewer`; rate limits
- [x] (9 controller) draft handlers
- [x] (10/11 routes, mount) four routes, `NO_STORE_PREFIXES` `/api/ai-drafts`
- [x] (tests) developer tests: unit, integration (safety points, RBAC, worker), contract, migrations, db-roles
- [x] (tests) full pass ← /write-tests
- [x] (manual-qa) ← /manual-qa
- [x] (docs) worker pool figure in `architecture/deployment.md`, `infrastructure.md` and `capacity.md`
- [x] (docs) CLAUDE.md status, service-card, INDEX, runbook metrics ← /update-docs

## U3 tasks
No contract change (worker only). U3 tests are written by the developer (no separate test author).

- [x] (1 migration) `20261212140000_add_ai_retention_grants_and_indexes` (`DELETE` on `ai_usage_daily`, two purge indexes)
- [x] (1 migration) `20261212140100_create_audit_logs_detach_partitions` (`SECURITY DEFINER`, floor of 72 months)
- [x] (pkg) `pkg/utils/time.ts`: retention cutoff helper
- [x] (lib) env `AUDIT_RETENTION_MONTHS`, `.env.example`
- [x] (2 enums-errors-types) audit action `ai_draft.purged`, purge rules, constants and types (ai-assist and `lib/audit`)
- [x] (6 repository) `ai-drafts.repo` purge claim and erase; `ai-usage.repo` delete
- [x] (7 service) `AiRetentionService`
- [x] (worker) loops `ai-retention` and `audit-retention` (`lib/audit/retention-loop.ts`), `worker-loops.ts`
- [x] (tests) unit, integration (boundaries, function refusals, app-login abuse, lock timeout, concurrency, migration down and up), existing suites updated
- [x] (tests) typecheck, lint, `npm test`, full integration suite
- [x] (manual-qa) ← /manual-qa
- [x] (docs) runbook (`audit_retention_failed`, archiving detached partitions); loops and `AUDIT_RETENTION_MONTHS` in `architecture/infrastructure.md`
- [x] (docs) service-card, INDEX, data-model (detach function, `DELETE` grant), deployment loop list ← /update-docs

## Review fixes (review-20261212-1951, done 2026-12-13)
- [x] (contract) reschedule description and `x-audit-actions` (no shape change)
- [x] (1 migration) `20261213090000_add_ai_drafts_parse_cap_index`
- [x] (pkg) red-flag list v2 (inflections, intensifiers, dialects, apostrophe look-alikes); output filter on an NFKC check form
- [x] (lib) `LlmPort.reserve()` and `CircuitBreaker.tryReserve()`
- [x] (6 repository) parse cap count and lock, `hasRedFlaggedParse`, bounded unconfirmed purge query
- [x] (7 service) parse cap; reschedule restores `urgent_review`; worker reserves before the send audit, refills free slots, flags a rejected `emergency` parse; retention steps independent
- [x] (tests) unit and integration for each finding; full suites
- [ ] (manual-qa) not re-run after the fixes (`scripts/curl-test-ai-assist.sh` carries `red-flags.v3`)

## Open
- [ ] (tests) `scripts/ai-eval.ts`, the manual evaluation against the real model (spec 9.2), is not written
