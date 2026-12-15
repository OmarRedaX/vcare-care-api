# Phase-2 LLM integration — resume checkpoint

Started 2026-12-12 via `/develop-feature-e2e`. Request: LLM integration only (no RAG, embeddings or tool calling yet),
for learning; OpenAI **Responses API** with the latest `openai` npm package (7.74.0 on 2026-12-12, Node >= 22).

## Explored (facts)
- PRD §12 LLM-only capabilities: complaint parsing, pre-consultation summary. ICD-10 (embeddings), help assistant (RAG),
  booking agent (tools) are excluded.
- PRD §12, hub `architecture/landscape.md` "Phase 2" and care CLAUDE.md "Out of scope": AI is a **third service**.
- Care docs: `docs/architecture/future.md` §3, `clinical-records.md` "Phase-2 AI boundary" (draft + doctor confirms).
- Care `src/internal-routes.ts` mounts nothing; Identity needs a migration for any new service-client scope.
- Git: care on `feature/livekit-video-adapter` with two unrelated uncommitted files (leave them); branch from `main`.

## Decisions (owner, 2026-12-12)
- **Where:** a module inside care-service (NOT the recorded third service). Needs a care ADR + hub ADR/landscape update.
- **Features:** both — complaint parsing and pre-consultation summary.
- **Run mode:** Checkpoint (pause after spec and after each review round).

## /system-design decisions (all approved by owner, 2026-12-12)
1. Complaint parsing runs at BOTH moments: live patient triage before booking (stores nothing) + worker draft after booking.
2. Summary: doctor requests → 202 → worker generates.
3. Privacy: global switch, off by default; minimum data (no names/ids/DOB; age); last 5 completed records; `store:false`;
   synthetic data only; consent + DPA are pre-GA blockers.
4. Red flags: fixed emergency message + keyword backup + `needs_admin_followup` flag (no clinical text) on booked ones.
5. Drafts: confirm or reject only; AI text immutable; nothing copied into the medical record.
Model facts (official docs): `gpt-6-luna` $0.10/$0.50 per 1M; `text.format` json_schema strict; `store:false` does NOT
remove 30-day abuse-monitoring logs (only ZDR does).

## Owner request (after first design): production hardening + retention
Proposed (awaiting approval): layered injection defences (no model-written text to patients; keyword hit can only RAISE
urgency; data as JSON in `input`; strict schema + class-validator + reject links); caps max_output_tokens 500/700/1200,
summary input <= 16k chars; limits triage 5/min 30/day patient + 10/min IP + 60/min global, summary 10/min 100/day doctor,
3 generations per consultation; `AI_DAILY_TOKEN_BUDGET` (default 2M) in `ai_usage_daily`; circuit breaker; fail closed
on audit failure; retention: unconfirmed draft text 30 days, confirmed 6 years (content nulled, row kept — exception to
soft-delete-only, needs ADR), audit `AUDIT_RETENTION_MONTHS` >= 72 with worker DETACH (never delete); ADR 0036.

## Progress
- 2026-12-12 design APPROVED. Docs written on care `docs/llm-integration` and hub `docs/llm-features-in-care`
  (uncommitted, not pushed). Card synced, hook + freshness pass. Brief + units in docs/ai-assist/.
- Units U1 (port + triage) -> U2 (drafts + worker) -> U3 (retention), serial.

## Spec approved (2026-12-12)
`urgent_review` reason; keyword check at booking with `emergencyMessage` on 201 (in U1); keyword hits skip patient and
global triage limits (60/min per IP only); EN + AR messages, EN drafts. Spec `ready` v0.2.0, contract updated (U1+U2),
hub synced. Branch `feature/ai-assist` (all uncommitted).
Baseline before code: unit 3876 pass; integration all pass except db-roles (22 pool timeouts in the full run, 22/22
alone = flaky). Test containers up (`npm run test:infra:up`).

## U1 DONE (built + tested, 2026-12-12)
typecheck/lint clean, unit 222 suites / 4164 pass, affected integration 279 pass. Uncommitted.
Not verified against real OpenAI (no key). `scripts/ai-eval.ts` (spec 9.2) not written.

## U2 DONE (built + tested, 2026-12-12)
typecheck/lint clean, unit 226 suites / 4235 (one LiveKit test flaky under load, passes alone). Uncommitted.

## U3 DONE (built + tested, 2026-12-12)
typecheck/lint clean, unit 228 suites / 4250, full integration 79 suites / 2376 pass, 3 skipped. Uncommitted.

## Manual QA DONE (268/268 pass, no defects). Note: 503 AiUnavailable logs at error level (noisy when AI off).

## Review candidates so far (for the verifier)
perf (done): lock-step batch in ai-draft-worker.service.ts:46; unconfirmed purge scan/timeout + one failure skips the
others (ai-drafts.repo.ts:170, ai-retention.service.ts:25); queue-age MIN(created_at) unindexed; half-open breaker
writes input_sent audit for jobs never sent. contract-drift (done): 4 docs items only (consultation docs still say
reschedule clears the flag; data-model/api/rbac shards missing AI; "not built" wording) -> /update-docs.
security (done): HIGH red-flag matcher misses plurals/inflections/AR variants/apostrophe look-alikes
(pkg/utils/red-flags.ts); MED parse jobs have no per-patient cap -> one patient can spend the global budget
(ai-draft-queue.service.ts:23); LOW output filter bypass with fullwidth/dashes/bare domains (model-text.ts);
+ flagUrgentReview overwrites doctor_suspended/schedule_blocked reason (consultations.repo.ts:133).
domain (done): MED half-open breaker false input_sent audit rows (worker :96/:137); LOW job can be sent after
cancel/suspension committed between check and recordSend (worker :85 vs :137).
correctness (done): LOW model emergency dropped when another parse field rejected; LOW phone rule rejects year
ranges/dotted dates. All 5 done; verify-findings reviewer dispatched.

## Review written: docs/ai-assist/reviews/review-20261212-1951.md (0 crit, 1 high, 2 med, 5 low, 1 docs; 3 refuted)
CHECKPOINT: waiting for owner approval to fix (spec changes first, then flow-developer --fix-review, then single
re-review, then /update-docs + hub). Proposed: cap 5 parse jobs/patient/24h; restore urgent_review on reschedule.

## 2026-12-13 owner APPROVED fixing (commit NOT approved — do not commit)

## Fixes DONE (8/8 RESOLVED). typecheck/lint clean, unit 229 / 4606, integration 2385 pass 1 flake
(tests/integration/consultations.test.ts:283, Date.now() twice; pre-existing, unchanged).

## Re-review DONE: 7/8 verified; open: NEW Medium (matcher ~470 ms on 4000 x U+FDFA, runs even for 429 requests,
ai-assist/rate-limits.ts:20), re-opened Low (BP set-aside lets "555/123-4567" through, model-text.ts:68), docs item.

## 2026-12-14 owner APPROVED: fix both + bare "نزيف" (keep food poisoning flagged). No commit approval.

## Review CLEAN 2026-12-14 (file deleted; unit 229 / 4632; extra one-regex phone fix, model-text 77 pass).
## Hub: ADR 0001-0004 + two setup docs re-stamped (freshness 90d). Side finding (pre-existing, not fixed):
contract has GET /internal/doctors/{userId}/summary but care has no such route.

## ▶ NEXT STEP (2026-12-14: feature COMPLETE)
Docs + hub updated; final unit 229 suites / 4633, integration 79 suites / 2386 pass 3 skipped. Waiting on the owner:
commit (care feature/ai-assist, hub docs/llm-features-in-care), real OpenAI check with their key.

## History
Review ran: 5 dimension reviewers (candidates) -> ONE flow-code-reviewer `mode: verify-findings` writes
docs/ai-assist/reviews/review-*.md -> CHECKPOINT: show findings before fixing -> fix -> re-review -> update docs
(incl. hub care capacity row: worker pool 6->10, connections 33-53). Do not commit unless the owner asks.
