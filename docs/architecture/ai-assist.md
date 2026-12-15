---
title: AI Assist (LLM features)
owner: care-team
service: care-service
status: accepted
diataxis: explanation
last_verified: 2026-12-14
tags: [architecture, ai, llm, openai, prompt-injection, rate-limit, audit, retention]
related: [system-design, clinical-records, resilience, infrastructure, capacity, adr-0032-ai-features-inside-care-service, adr-0033-llm-port-openai-responses-api, adr-0034-ai-drafts-table-and-worker-generation, adr-0035-llm-safety-privacy-and-limits, adr-0036-ai-and-audit-retention]
---

# AI Assist — complaint parsing and pre-consultation summary

**Built 2026-12-12, review fixes 2026-12-13** (module `ai-assist`, [spec](../ai-assist/spec.md)). Tested with the `fake`
provider and a stubbed transport only: **the `openai` adapter has never been run against real OpenAI**. `AI_PROVIDER`
defaults to `off`; synthetic data only (§6). Two of the PRD §12 capabilities, both pure LLM calls. No RAG, embeddings or
tool calling. Platform view: hub `adr/0012-llm-features-inside-care.md` and `architecture/landscape.md`.

| Capability | Who | When |
|---|---|---|
| Complaint triage | patient | before booking, live |
| Complaint parse draft | assigned doctor | after booking, background |
| Pre-consultation summary draft | assigned doctor | on request, background |

**Boundary (PRD §12, non-negotiable):** AI never diagnoses, prescribes or decides treatment; red-flag symptoms
escalate to a human; every AI-produced clinical artifact stored is a **draft the assigned doctor confirms**.

## 1. Shape
- **`lib/llm/`** — port `generateStructured(request)` with two adapters: `openai` (Responses API through the `openai`
  package, imported nowhere else) and `fake` (deterministic; tests and keyless development).
  [ADR 0033](../adr/0033-llm-port-openai-responses-api.md).
- **`app/ai-assist/`** — routes, drafts, worker loops, prompts versioned in code.
- **`pkg/`** — pure red-flag keyword matcher (English and Arabic) and output sanitiser.

| Env | Default | Rule |
|---|---|---|
| `AI_PROVIDER` | `off` | `off` · `fake` · `openai`; production refuses `fake` |
| `OPENAI_API_KEY` | none | required when `openai`; project-scoped key with its own spend limit; never logged |
| `OPENAI_MODEL` | none | required when `openai`; `.env.example` uses `gpt-6-luna` |
| `AI_DAILY_TOKEN_BUDGET` | `2000000` | input + output tokens per UTC day; see [capacity.md](./capacity.md) → AI assist |
| `AI_TRIAGE_GLOBAL_PER_MINUTE` | `60` | all patients together |
| `AUDIT_RETENTION_MONTHS` | `72` | minimum 72 ([ADR 0036](../adr/0036-ai-and-audit-retention.md)) |

The provider base URL is fixed in the adapter. It is not configurable, so configuration cannot redirect clinical text.

## 2. API (live; the contract is the source of truth)
| Route | Roles / ownership | Result |
|---|---|---|
| `POST /api/complaint-triages` | patient, `status=active` | `200 { urgency, suggestedSpecialty, emergencyMessage, disclaimer }`; stores no text |
| `POST /api/consultations` (existing) | unchanged | the `201` gains nullable `emergencyMessage` (§5) |
| `POST /api/consultations/{id}/ai-summaries` | assigned doctor | `202` with the pending draft |
| `GET /api/consultations/{id}/ai-drafts` | assigned doctor | parse and summary drafts |
| `PATCH /api/ai-drafts/{id}/confirm` · `/reject` | assigned doctor | `200`; audited |

- The patient response carries **no model-written text**: `urgency` is `emergency`/`urgent`/`routine`,
  `suggestedSpecialty` is a row of the specialty catalog or `null`, and both messages are fixed server strings.
  Emergency → `suggestedSpecialty: null`.
- Admins: `403` on every route. Patients never read drafts. Non-assigned or suspended doctors: `404`.
- Summary requests need a consultation in `booked`, `waiting` or `in_progress` (else `409 InvalidTransition`).
  While one is pending, a repeat request returns it. At most 3 generations per consultation.
- New code `AiUnavailable` (503): on triage, AI off, daily budget spent or provider failure; on a new summary request,
  AI off or budget spent (the provider is called later, by the worker). `Cache-Control: no-store` everywhere.
- No route here sits behind `idempotency(...)`, so no clinical text is retained in Redis for replay.

## 3. Data and flow
**`ai_drafts`** — job queue and result store in one table: `consultation_id`, `kind`
(`complaint_parse`, `pre_consultation_summary`), `status`, `content JSONB`, `is_red_flag`, `model`,
`prompt_version`, `input_tokens`, `output_tokens`, `attempts`, `output_rejections`, `next_attempt_at`, `locked_until`, `failure_code`,
`requested_by_user_id`, `reviewed_by_user_id`, `reviewed_at`, `content_purged_at`, timestamps.

```
pending ──claim──▶ (leased) ──▶ ready ──▶ confirmed | rejected
   │                    └─────▶ failed            (3 attempts, or output rejected twice)
   └─▶ skipped   (consultation cancelled, doctor suspended or unassigned)
```
One pending row per `(consultation_id, kind)` (partial unique index). The app role gets `SELECT, INSERT, UPDATE`.

**`ai_usage_daily`** — `(usage_date, feature)` → request and token counters. No ids of people, no text.

- **Booking** runs the keyword red-flag check (§5) and, when AI is on, inserts a `complaint_parse` row, both in its
  existing transaction. It never calls the provider, and its 200 ms budget is unchanged. At most 5 parse jobs are queued
  per patient per rolling 24 h; past that the booking succeeds without one.
- **Worker loop `ai-drafts`:** claim with `FOR UPDATE SKIP LOCKED` and a lease; re-check consultation state and doctor;
  load inputs through the owning modules' **services**; reserve the call slot (and the breaker probe); write the audit
  row; commit; call the provider **outside** any transaction; store the result in a second transaction. Up to 5 jobs in
  flight, free slots refilled as they finish. Shutdown aborts calls; the lease expires and the job is retried.
- **History** uses effective record values: the original overlaid with its amendments in order, never a superseded value.
- **Draft content** is advisory. The summary never replaces the patient profile; allergies and conditions are read
  there.

## 4. Safety: prompt injection and output
Layers, none trusted alone ([ADR 0035](../adr/0035-llm-safety-privacy-and-limits.md)):
1. Instructions live in `instructions`; every piece of user- or doctor-written text goes in `input` as a JSON value,
   never concatenated into instructions.
2. Input is normalised: control, zero-width and bidi-override characters are stripped.
3. No tools, no web or file access, no conversation state (`previous_response_id` unused), `store: false`.
4. Strict JSON schema with closed enums (urgency, specialty slug from the catalog).
5. Care re-validates every response with `class-validator`: lengths, item counts, enums. URLs, markup, email addresses
   and phone numbers are rejected, checked on an NFKC form so look-alike characters do not hide them. A refusal or
   truncated response is a failure.
6. **Rules beat the model:** a keyword hit raises urgency to `emergency`; the model can never lower it.
7. Patients see no model-written text; doctors see text labelled as an unverified AI draft that they must confirm.
8. Tests: injection and hostile-output cases in the automated suite. The synthetic evaluation set to run against the
   real model by hand (`scripts/ai-eval.ts`, spec 9.2) is **not written yet**.

## 5. Red flags
- **Triage:** keyword hit or model `emergency` → fixed emergency message. A keyword hit answers `200` even when the
  provider is down, over budget or off.
- **Booking** (whatever `AI_PROVIDER` is): a keyword hit puts the fixed message in the booking response
  (`emergencyMessage`, else `null`) and, in the booking transaction, sets `needs_admin_followup=true` with reason
  `urgent_review` and writes an audit row. Booking is never blocked. A replay returns the same message and writes
  nothing. Other consultation responses carry the flag and reason, not the message.
- **Parse draft:** a model `emergency` with no booking hit sets the same flag and audit row from the worker, also when
  the rest of the answer is rejected (no model text is stored).
- The flag and reason are visible to every viewer and are kept across a reschedule. A reschedule also restores them for a
  red-flagged consultation (keyword match or flagged parse) after a schedule block or suspension replaced the reason, and
  audits it. Admins never see the text.
- Fixed messages are English, plus Arabic when the complaint contains Arabic letters. Drafts are English.
- The keyword list is **not clinically validated**; clinical review is a pre-GA blocker.

## 6. Privacy
| Call | Sent to the provider |
|---|---|
| triage, parse | the complaint text |
| summary | age in years, gender, allergies, chronic conditions, today's complaint, the last 5 completed records (chief complaint, examination notes, diagnosis text and code, treatment plan) |

- Never sent: names, user ids, email, phone, date of birth, blood type, attachments.
- Free text can still contain a name: this is minimisation, not anonymisation.
- `store: false` turns off response storage. The provider still keeps **abuse-monitoring logs for up to 30 days**
  unless the organisation has Zero Data Retention.
- **Synthetic data only.** Pre-GA blockers for real patients: data processing agreement, Zero Data Retention, patient
  consent, clinical review.
- Prompts, inputs and outputs are never logged; the logger redacts their keys as defence in depth.

## 7. Limits and failure handling
| Control | Value |
|---|---|
| `max_output_tokens` | triage 500 · parse 700 · summary 1 200 |
| Reasoning effort | triage and parse `none`, summary `low` |
| Summary input | 16 000 characters; oldest history dropped first and marked `truncated` |
| Triage rate | 5/min and 30/day per patient · 10/min per IP · `AI_TRIAGE_GLOBAL_PER_MINUTE` overall |
| Triage keyword hit | not counted by the limits above; only 60/min per IP |
| Summary requests | 10/min and 100/day per doctor |
| Parse jobs queued by booking | 5 per patient per rolling 24 h; the booking is never refused |
| Draft reads · confirm/reject | 120/min · 30/min per user |
| Redis down | AI limiters use the in-memory fallback, never fail open |
| Timeouts | triage 8 s, no retry · worker 30 s, 3 attempts with backoff (SDK retries disabled) |
| Concurrency | at most 10 provider calls in flight per process |
| Circuit breaker | 5 consecutive provider failures open it for 30 s |
| Daily budget spent | triage and new summary requests `503 AiUnavailable` (keyword warnings still work); queued jobs wait for the next UTC day |

Readiness never depends on the provider. `AI_PROVIDER=off` is the kill switch.

## 8. Audit
Written in the same transaction as the change, with ids, statuses, model and prompt version only.

| Action | When |
|---|---|
| `ai_triage.requested` | before a triage call (entity: the patient) |
| `ai_draft.requested` | doctor asks for a summary; booking queues a parse |
| `ai_draft.input_sent` | before clinical data leaves Care (record ids in metadata) |
| `ai_draft.generated` · `ai_draft.failed` | worker outcome (`failureCode`, never text) |
| `ai_draft.read` · `.confirmed` · `.rejected` | doctor access |
| `ai_draft.purged` | retention erased the text |
| `consultation.urgent_followup_flagged` | keyword hit at booking, a model-only emergency parse, or a reschedule that restores the flag |
| `ai_draft.skipped` | worker drops a job before anything is sent |

**Fail closed:** if the audit row cannot be written, nothing is sent to the provider.

## 9. Retention
Full policy: [ADR 0036](../adr/0036-ai-and-audit-retention.md). Worker loops `ai-retention` and `audit-retention`, daily.

| Data | Keep | Then |
|---|---|---|
| Triage text and result | not stored | — |
| Draft text never confirmed (ready, rejected, failed, skipped) | until 30 days after the consultation's `ends_at` | `content` set to `NULL`, row kept |
| Confirmed draft text | 6 years after confirmation | `content` set to `NULL`, row kept |
| Audit log | `AUDIT_RETENTION_MONTHS` (≥ 72) | monthly partition detached for archiving, never deleted |
| `ai_usage_daily` | 2 years | rows deleted |

## 10. Observability
Metrics (log-derived, ADR 0007): `ai_request{feature,outcome}`, `ai_request_duration_ms`, `ai_tokens{feature,direction}`,
`ai_output_rejected{feature,reason}`, `ai_budget_used_ratio`, `ai_draft_queue_age_seconds`, `ai_circuit_open`,
`ai_red_flag_flagged{source}`, `ai_parse_capped`. Intended alerts (rules are the operator's): provider failure rate, queue
age over 10 minutes, budget at 80 %. Actions, including the kill switch and key rotation:
[runbook.md](../runbook.md) → "AI features".

## 11. Build units (all built)
1. `lib/llm` and complaint triage (with `ai_usage_daily`, limits, red flags), and the red-flag check at booking with
   the `urgent_review` reason.
2. `ai_drafts`, worker, parse at booking, summary, confirm/reject.
3. Retention loops (draft text, usage counters, audit partitions).

## 12. Deferred
RAG help assistant, ICD-10 embeddings, booking agent (may justify a separate service), patient consent, editing drafts,
automated quality evaluation in CI, archiving detached audit partitions to object storage.
