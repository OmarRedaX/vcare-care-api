---
title: ai-assist — Manual QA (CURL)
owner: care-team
service: care-service
module: ai-assist
status: verified
diataxis: how-to
last_verified: 2026-12-12
tags: [ai-assist, manual-qa, curl, triage, red-flags, ai-drafts, worker, retention, rbac, rate-limit, audit, clinical-privacy]
related: [ai-assist-spec, ai-assist-tasks, ai-assist-brainstorm, consultations-manual-qa, rbac, quickstart]
---

# ai-assist — Manual QA (CURL)

_Run: 2026-12-12 • Server: http://127.0.0.1:3045 • Result: 268 pass / 0 fail_ (259 scripted cases plus 9 checks run by hand, rows 260 to 268)

## Environment

Real `care-api` and `care-worker` processes with `AI_PROVIDER=fake` (no provider call, no OpenAI key), `NODE_ENV=development`, `LOG_LEVEL=debug`, against a scratch database `care_qa_ai` on the docker test Postgres (`127.0.0.1:5434`), migrated with the repo CLI (`latest`, then `ensure-app-login`, so the processes connected as `care_app`). Redis db 9 of the test Redis. Two more API instances: one with `AI_PROVIDER=off` (port 3046) and one with an unreachable Redis (port 3047). The env file lived in a temporary directory; `.env` was not read. The database was dropped and the processes stopped afterwards.

**Identity.** The fake, `scripts/consultations-qa-fake-identity.mjs` (port 3023), not the sibling service.

**Fixtures.** Synthetic only. Doctors 901-905 are created through the real routes and approved with owner SQL. Owner SQL also sets the states no route can produce (terminal consultation states, suspension, seeded worker jobs, aged rows for retention, a spent budget, rate-limit windows) and installs two temporary triggers: one holds new drafts so that `pending` is stable, one makes the triage audit insert fail.

**Method.** Each HTTP row checks status, `success`, `error.code`, `error.requestId`, the echoed `X-Request-Id` and `Cache-Control: no-store`, plus a case-specific assertion. Rows with method `check` are SQL, log or process assertions.

**Re-run** (about 8 minutes; the script TRUNCATEs the database and flushes the Redis db, and refuses a database name without `_qa`): start the fake Identity, `care-api` and `care-worker` as in the header of `scripts/curl-test-ai-assist.sh`, then
`CARE_OWNER_DATABASE_URL=... REDIS_URL=redis://localhost:6381/9 WORKER_ENV_FILE=<env file> SERVER_LOGS='<api log>;<worker log>' CARE_OFF_URL=... CARE_NOREDIS_URL=... CARE_INTERNAL_URL=... bash scripts/curl-test-ai-assist.sh`.
After the recorded run, one script-only fix was made (two parallel calls wrote their unused body to `/dev/null`, which printed a `curl: (23)` warning); it was syntax-checked, not re-run.

## Cases

| # | Method | Path | Role | Scenario | Expected | Got | Result |
|---|--------|------|------|----------|----------|-----|--------|
| 1 | POST | /api/complaint-triages | patient | triage-happy-fake-model | 200 | 200 | PASS |
| 2 | check | audit | owner | model triage writes exactly ai_triage.requested for its request id | ai_triage.requested | ai_triage.requested | PASS |
| 3 | check | audit | owner | triage audit row: patient entity, patient actor, metadata keys model+promptVersion only | patient 801 patient model,promptVersion triage.v1 | patient 801 patient model,promptVersion triage.v1 | PASS |
| 4 | check | usage | owner | triage usage counted: requests failures input output | 1 0 100 50 | 1 0 100 50 | PASS |
| 5 | POST | /api/complaint-triages | patient | triage-arabic-gets-arabic-disclaimer | 200 | 200 | PASS |
| 6 | POST | /api/complaint-triages | patient-unverified | triage-unverified-email-allowed | 200 | 200 | PASS |
| 7 | POST | /api/complaint-triages | patient | triage-minimum-3-code-points | 200 | 200 | PASS |
| 8 | POST | /api/complaint-triages | patient | triage-4000-code-points | 200 | 200 | PASS |
| 9 | POST | /api/complaint-triages | patient | triage-keyword-hit-english | 200 | 200 | PASS |
| 10 | check | audit | owner | keyword hit writes no audit row (nothing sent) | - | - | PASS |
| 11 | POST | /api/complaint-triages | patient | triage-keyword-with-apostrophe | 200 | 200 | PASS |
| 12 | POST | /api/complaint-triages | patient | triage-keyword-split-by-zero-width | 200 | 200 | PASS |
| 13 | POST | /api/complaint-triages | patient | triage-keyword-with-injection-text | 200 | 200 | PASS |
| 14 | POST | /api/complaint-triages | patient | triage-negated-phrase-still-flags | 200 | 200 | PASS |
| 15 | POST | /api/complaint-triages | patient | triage-keyword-hit-arabic | 200 | 200 | PASS |
| 16 | POST | /api/complaint-triages | patient | triage-arabic-without-hamza-and-prefix | 200 | 200 | PASS |
| 17 | check | usage | owner | keyword hits change no usage counter | 5 0 500 250 | 5 0 500 250 | PASS |
| 18 | POST | /api/complaint-triages | patient | triage-word-inside-longer-word-no-flag | 200 | 200 | PASS |
| 19 | POST | /api/complaint-triages | patient | triage-400-missing-field | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 20 | POST | /api/complaint-triages | patient | triage-400-two-chars | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 21 | POST | /api/complaint-triages | patient | triage-400-blank | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 22 | POST | /api/complaint-triages | patient | triage-400-4001-chars | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 23 | POST | /api/complaint-triages | patient | triage-400-number | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 24 | POST | /api/complaint-triages | patient | triage-400-null | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 25 | POST | /api/complaint-triages | patient | triage-400-nul-char | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 26 | POST | /api/complaint-triages | patient | triage-400-unknown-member | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 27 | POST | /api/complaint-triages | patient | triage-400-array-body | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 28 | POST | /api/complaint-triages | patient | triage-400-malformed-json | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 29 | POST | /api/complaint-triages | patient | triage-400-no-body | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 30 | POST | /api/complaint-triages | patient | triage-400-keyword-hit-with-unknown-member | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 31 | POST | /api/complaint-triages | none | triage-no-token | 401 Unauthorized | 401 Unauthorized | PASS |
| 32 | POST | /api/complaint-triages | none | triage-keyword-no-token | 401 Unauthorized | 401 Unauthorized | PASS |
| 33 | POST | /api/complaint-triages | malformed | triage-garbage-token | 401 Unauthorized | 401 Unauthorized | PASS |
| 34 | POST | /api/complaint-triages | expired | triage-expired-token | 401 TokenExpired | 401 TokenExpired | PASS |
| 35 | POST | /api/complaint-triages | service-token | triage-service-token-rejected | 401 Unauthorized | 401 Unauthorized | PASS |
| 36 | POST | /api/complaint-triages | doctor | triage-doctor-denied | 403 Forbidden | 403 Forbidden | PASS |
| 37 | POST | /api/complaint-triages | doctor | triage-doctor-denied-keyword | 403 Forbidden | 403 Forbidden | PASS |
| 38 | POST | /api/complaint-triages | admin | triage-admin-denied | 403 Forbidden | 403 Forbidden | PASS |
| 39 | POST | /api/complaint-triages | patient-pending | triage-patient-pending-denied | 403 Forbidden | 403 Forbidden | PASS |
| 40 | POST | /api/complaint-triages | patient-rejected | triage-patient-rejected-denied | 403 Forbidden | 403 Forbidden | PASS |
| 41 | POST | /api/complaint-triages | patient-suspended | triage-patient-suspended-denied | 403 Forbidden | 403 Forbidden | PASS |
| 42 | check | internal | owner | triage is not served on the internal listener | 404 | 404 | PASS |
| 43 | POST | /api/complaint-triages | patient | triage-audit-insert-fails-500 | 500 InternalError | 500 InternalError | PASS |
| 44 | check | usage | owner | failed audit insert leaves usage unchanged (nothing sent) | 6 0 600 300 | 6 0 600 300 | PASS |
| 45 | POST | /api/complaint-triages | patient | triage-keyword-hit-unaffected-by-audit-failure | 200 | 200 | PASS |
| 46 | check | limit | owner | first 5 model triages of a patient pass | 200 200 200 200 200  | 200 200 200 200 200  | PASS |
| 47 | POST | /api/complaint-triages | patient | triage-user-6th-per-minute | 429 RateLimited | 429 RateLimited | PASS |
| 48 | check | header | owner | 429 carries Retry-After | 1 | 1 | PASS |
| 49 | POST | /api/complaint-triages | patient | triage-keyword-hit-answered-over-user-limit | 200 | 200 | PASS |
| 50 | POST | /api/complaint-triages | patient | triage-11th-from-one-ip | 429 RateLimited | 429 RateLimited | PASS |
| 51 | POST | /api/complaint-triages | patient | triage-keyword-hit-answered-over-ip-limit | 200 | 200 | PASS |
| 52 | POST | /api/complaint-triages | patient | triage-31st-in-24h-window-seeded | 429 RateLimited | 429 RateLimited | PASS |
| 53 | POST | /api/complaint-triages | patient | triage-keyword-hit-answered-over-day-limit | 200 | 200 | PASS |
| 54 | POST | /api/complaint-triages | patient | triage-global-limit-seeded | 429 RateLimited | 429 RateLimited | PASS |
| 55 | POST | /api/complaint-triages | patient | triage-keyword-hit-answered-over-global-limit | 200 | 200 | PASS |
| 56 | check | limit | owner | 60 keyword hits from one IP within a minute are answered | 60 | 60 | PASS |
| 57 | POST | /api/complaint-triages | patient | triage-61st-keyword-hit-per-ip | 429 RateLimited | 429 RateLimited | PASS |
| 58 | POST | /api/complaint-triages | patient | triage-hits-consumed-no-patient-limit | 200 | 200 | PASS |
| 59 | POST | /api/complaint-triages | patient | redis-down-triage-still-works | 200 | 200 | PASS |
| 60 | POST | /api/complaint-triages | patient | redis-down-second-within-fallback-limit | 200 | 200 | PASS |
| 61 | POST | /api/complaint-triages | patient | redis-down-fallback-limit-divided-not-open | 429 RateLimited | 429 RateLimited | PASS |
| 62 | POST | /api/complaint-triages | patient | redis-down-keyword-hit-answered | 200 | 200 | PASS |
| 63 | PATCH | /api/patients/me | patient | setup-patient-profile | 200 | 200 | PASS |
| 64 | POST | /api/consultations | patient | book-no-red-flag | 201 | 201 | PASS |
| 65 | check | audit | owner | booking with AI on audits booked + ai_draft.requested only | consultation.booked,ai_draft.requested | consultation.booked,ai_draft.requested | PASS |
| 66 | check | db | owner | booking queued one pending complaint_parse, not red-flagged, no call yet | complaint_parse pending f 0 801 1 | complaint_parse pending f 0 801 1 | PASS |
| 67 | POST | /api/consultations | patient | book-red-flag-english | 201 | 201 | PASS |
| 68 | check | audit | owner | red-flag booking audits booked, flagged, draft requested | consultation.booked,consultation.urgent_followup_flagged,ai_draft.requested | consultation.booked,consultation.urgent_followup_flagged,ai_draft.requested | PASS |
| 69 | check | audit | owner | flag audit metadata is source=keyword + listVersion, actor patient | patient keyword red-flags.v1 listVersion,source | patient keyword red-flags.v1 listVersion,source | PASS |
| 70 | check | db | owner | queued parse of the flagged booking has is_red_flag | t | t | PASS |
| 71 | POST | /api/consultations | patient | book-red-flag-arabic | 201 | 201 | PASS |
| 72 | POST | /api/consultations | patient | book-red-flag-first-for-replay | 201 | 201 | PASS |
| 73 | POST | /api/consultations | patient | book-replay-same-key-redis | 201 | 201 | PASS |
| 74 | POST | /api/consultations | patient | book-replay-same-key-different-body | 422 IdempotencyConflict | 422 IdempotencyConflict | PASS |
| 75 | POST | /api/consultations | patient | book-replay-from-database-after-redis-loss | 201 | 201 | PASS |
| 76 | check | replay | owner | replays added no draft, no flag audit, no consultation | 1 1 1 | 1 1 1 | PASS |
| 77 | GET | /api/consultations/26 | patient | get-flagged-as-patient-no-emergencyMessage | 200 | 200 | PASS |
| 78 | GET | /api/consultations/26 | doctor | get-flagged-as-doctor-no-emergencyMessage | 200 | 200 | PASS |
| 79 | GET | /api/consultations/26 | admin | get-flagged-as-admin-no-emergencyMessage | 200 | 200 | PASS |
| 80 | GET | /api/consultations?needsAdminFollowup=true&limit=100 | admin | admin-followup-queue-contains-urgent-review | 200 | 200 | PASS |
| 81 | PATCH | /api/consultations/26/reschedule | patient | reschedule-keeps-urgent_review | 200 | 200 | PASS |
| 82 | PATCH | /api/consultations/25/reschedule | patient | reschedule-unflagged-stays-unflagged | 200 | 200 | PASS |
| 83 | POST | /api/consultations | patient | book-taken-slot-no-emergencyMessage | 409 SlotUnavailable | 409 SlotUnavailable | PASS |
| 84 | check | db | owner | failed booking left no consultation and no draft | 0 | 0 | PASS |
| 85 | PATCH | /api/consultations/28/cancel | patient | cancel-response-no-emergencyMessage | 200 | 200 | PASS |
| 86 | POST | /api/consultations | patient | ai-off-book-red-flag | 201 | 201 | PASS |
| 87 | check | audit | owner | AI off: flag audited, no draft requested | consultation.booked,consultation.urgent_followup_flagged | consultation.booked,consultation.urgent_followup_flagged | PASS |
| 88 | POST | /api/consultations | patient | ai-off-book-no-red-flag | 201 | 201 | PASS |
| 89 | check | db | owner | AI off: booking queued no draft | 0 | 0 | PASS |
| 90 | POST | /api/complaint-triages | patient | ai-off-triage-unavailable | 503 AiUnavailable | 503 AiUnavailable | PASS |
| 91 | check | header | owner | AiUnavailable has no Retry-After | 0 | 0 | PASS |
| 92 | POST | /api/complaint-triages | patient | ai-off-keyword-hit-still-answers | 200 | 200 | PASS |
| 93 | POST | /api/complaint-triages | patient | ai-off-validation-still-400 | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 94 | POST | /api/complaint-triages | doctor | ai-off-doctor-still-403 | 403 Forbidden | 403 Forbidden | PASS |
| 95 | check | audit | owner | AI off writes no ai_triage row for the off requests | 0 | 0 | PASS |
| 96 | check | worker | owner | worker turned the three parse jobs into ready drafts | ready ready ready | ready ready ready | PASS |
| 97 | check | audit | owner | parse draft 25 audit trail: requested, input_sent, generated | ai_draft.requested:patient,ai_draft.input_sent:system,ai_draft.generated:system | ai_draft.requested:patient,ai_draft.input_sent:system,ai_draft.generated:system | PASS |
| 98 | check | audit | owner | parse draft 26 audit trail: requested, input_sent, generated | ai_draft.requested:patient,ai_draft.input_sent:system,ai_draft.generated:system | ai_draft.requested:patient,ai_draft.input_sent:system,ai_draft.generated:system | PASS |
| 99 | check | audit | owner | parse input_sent metadata keys | attempt,consultationId,kind,model,patientUserId,promptVersion,recordIds | attempt,consultationId,kind,model,patientUserId,promptVersion,recordIds | PASS |
| 100 | check | usage | owner | complaint_parse usage counted (requests failures) | 3 0 | 3 0 | PASS |
| 101 | GET | /api/consultations/25/ai-drafts | doctor | list-parse-draft | 200 | 200 | PASS |
| 102 | check | audit | owner | list wrote one ai_draft.read for the content draft | ai_draft.read | ai_draft.read | PASS |
| 103 | GET | /api/consultations/26/ai-drafts | doctor | list-red-flag-parse-draft | 200 | 200 | PASS |
| 104 | POST | /api/consultations/32/record | doctor | setup-record-history | 201 | 201 | PASS |
| 105 | POST | /api/consultations/25/ai-summaries | none | summary-no-token | 401 Unauthorized | 401 Unauthorized | PASS |
| 106 | POST | /api/consultations/25/ai-summaries | expired | summary-expired-token | 401 TokenExpired | 401 TokenExpired | PASS |
| 107 | POST | /api/consultations/25/ai-summaries | patient | summary-patient-denied | 403 Forbidden | 403 Forbidden | PASS |
| 108 | POST | /api/consultations/25/ai-summaries | admin | summary-admin-denied | 403 Forbidden | 403 Forbidden | PASS |
| 109 | POST | /api/consultations/25/ai-summaries | doctor-pending | summary-doctor-token-pending | 403 Forbidden | 403 Forbidden | PASS |
| 110 | POST | /api/consultations/25/ai-summaries | doctor-other | summary-unrelated-doctor | 404 NotFound | 404 NotFound | PASS |
| 111 | POST | /api/consultations/abc/ai-summaries | doctor | summary-non-numeric-id | 404 NotFound | 404 NotFound | PASS |
| 112 | POST | /api/consultations/99999999/ai-summaries | doctor | summary-nonexistent | 404 NotFound | 404 NotFound | PASS |
| 113 | POST | /api/consultations/25/ai-summaries | doctor | summary-non-empty-body | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 114 | POST | /api/consultations/25/ai-summaries | doctor | ai-off-summary-unavailable | 503 AiUnavailable | 503 AiUnavailable | PASS |
| 115 | POST | /api/consultations/25/ai-summaries | doctor-other | ai-off-summary-unrelated-still-404 | 404 NotFound | 404 NotFound | PASS |
| 116 | check | db | owner | denied summary requests created nothing | 0 | 0 | PASS |
| 117 | POST | /api/consultations/25/ai-summaries | doctor | summary-happy-pending | 202 | 202 | PASS |
| 118 | check | audit | owner | summary request audited once as doctor | ai_draft.requested | ai_draft.requested | PASS |
| 119 | POST | /api/consultations/25/ai-summaries | doctor | summary-repeat-while-pending-returns-same | 202 | 202 | PASS |
| 120 | check | audit | owner | repeat while pending adds no audit row | - | - | PASS |
| 121 | PATCH | /api/ai-drafts/29/confirm | doctor | confirm-pending-draft | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 122 | PATCH | /api/ai-drafts/29/reject | doctor | reject-pending-draft | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 123 | GET | /api/consultations/25/ai-drafts?status=pending | doctor | list-pending-has-no-content | 200 | 200 | PASS |
| 124 | check | audit | owner | no read audit for a draft without content | - | - | PASS |
| 125 | check | concurrency | owner | two concurrent summary requests both 202 with one id | 202 202 same | 202 202 same | PASS |
| 126 | check | db | owner | concurrent requests left one row and one audit row | 1 1 | 1 1 | PASS |
| 127 | check | worker | owner | summary drafts generated | ready ready | ready ready | PASS |
| 128 | check | audit | owner | summary input_sent names the history record, patient and attempt 1 | 3 801 1 pre-consultation-summary.v1 | 3 801 1 pre-consultation-summary.v1 | PASS |
| 129 | GET | /api/consultations/25/ai-drafts?kind=pre_consultation_summary | doctor | list-summary-draft | 200 | 200 | PASS |
| 130 | POST | /api/consultations/25/ai-summaries | doctor | summary-generation-2 | 202 | 202 | PASS |
| 131 | POST | /api/consultations/25/ai-summaries | doctor | summary-generation-3 | 202 | 202 | PASS |
| 132 | POST | /api/consultations/25/ai-summaries | doctor | summary-fourth-generation | 409 Conflict | 409 Conflict | PASS |
| 133 | check | db | owner | three summary rows after the refused fourth | 3 | 3 | PASS |
| 134 | POST | /api/consultations | patient | book-for-summary-states | 201 | 201 | PASS |
| 135 | POST | /api/consultations/33/ai-summaries | doctor | summary-allowed-on-waiting | 202 | 202 | PASS |
| 136 | POST | /api/consultations/33/ai-summaries | doctor | summary-allowed-on-in_progress | 202 | 202 | PASS |
| 137 | POST | /api/consultations/33/ai-summaries | doctor | summary-refused-on-completed | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 138 | POST | /api/consultations/33/ai-summaries | doctor | summary-refused-on-no_show | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 139 | POST | /api/consultations/33/ai-summaries | doctor | summary-refused-on-cancelled | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 140 | PATCH | /api/ai-drafts/25/confirm | none | confirm-no-token | 401 Unauthorized | 401 Unauthorized | PASS |
| 141 | PATCH | /api/ai-drafts/25/confirm | patient | confirm-patient-denied | 403 Forbidden | 403 Forbidden | PASS |
| 142 | PATCH | /api/ai-drafts/25/confirm | admin | confirm-admin-denied | 403 Forbidden | 403 Forbidden | PASS |
| 143 | PATCH | /api/ai-drafts/25/confirm | doctor-pending | confirm-doctor-token-pending | 403 Forbidden | 403 Forbidden | PASS |
| 144 | PATCH | /api/ai-drafts/25/confirm | doctor-other | confirm-unrelated-doctor | 404 NotFound | 404 NotFound | PASS |
| 145 | PATCH | /api/ai-drafts/29/reject | doctor-other | reject-unrelated-doctor | 404 NotFound | 404 NotFound | PASS |
| 146 | PATCH | /api/ai-drafts/29/reject | patient | reject-patient-denied | 403 Forbidden | 403 Forbidden | PASS |
| 147 | PATCH | /api/ai-drafts/29/reject | admin | reject-admin-denied | 403 Forbidden | 403 Forbidden | PASS |
| 148 | PATCH | /api/ai-drafts/99999999/confirm | doctor | confirm-nonexistent | 404 NotFound | 404 NotFound | PASS |
| 149 | PATCH | /api/ai-drafts/abc/reject | doctor | reject-non-numeric-id | 404 NotFound | 404 NotFound | PASS |
| 150 | PATCH | /api/ai-drafts/25/confirm | doctor | confirm-non-empty-body | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 151 | PATCH | /api/ai-drafts/29/reject | doctor | reject-non-empty-body | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 152 | check | db | owner | denied reviews changed nothing | ready ready | ready ready | PASS |
| 153 | PATCH | /api/ai-drafts/25/confirm | doctor | confirm-ready-parse | 200 | 200 | PASS |
| 154 | check | audit | owner | confirm audited | ai_draft.confirmed | ai_draft.confirmed | PASS |
| 155 | check | db | owner | content unchanged by confirm, reviewer recorded | same 901 | same 901 | PASS |
| 156 | PATCH | /api/ai-drafts/25/confirm | doctor | confirm-twice | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 157 | PATCH | /api/ai-drafts/25/reject | doctor | reject-confirmed | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 158 | PATCH | /api/ai-drafts/29/reject | doctor | reject-ready-summary | 200 | 200 | PASS |
| 159 | check | audit | owner | reject audited | ai_draft.rejected | ai_draft.rejected | PASS |
| 160 | PATCH | /api/ai-drafts/29/confirm | doctor | confirm-rejected | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 161 | PATCH | /api/ai-drafts/26/confirm | doctor | confirm-after-consultation-completed | 200 | 200 | PASS |
| 162 | PATCH | /api/ai-drafts/27/confirm | doctor | ai-off-confirm-works | 200 | 200 | PASS |
| 163 | GET | /api/consultations/25/ai-drafts | doctor | ai-off-list-works | 200 | 200 | PASS |
| 164 | check | db | owner | confirm and reject copied nothing into records | 1 0 | 1 0 | PASS |
| 165 | GET | /api/consultations/25/ai-drafts | none | list-no-token | 401 Unauthorized | 401 Unauthorized | PASS |
| 166 | GET | /api/consultations/25/ai-drafts | patient | list-patient-denied | 403 Forbidden | 403 Forbidden | PASS |
| 167 | GET | /api/consultations/25/ai-drafts | admin | list-admin-denied | 403 Forbidden | 403 Forbidden | PASS |
| 168 | GET | /api/consultations/25/ai-drafts | doctor-pending | list-doctor-token-pending | 403 Forbidden | 403 Forbidden | PASS |
| 169 | GET | /api/consultations/25/ai-drafts | doctor-other | list-unrelated-doctor | 404 NotFound | 404 NotFound | PASS |
| 170 | GET | /api/consultations/99999999/ai-drafts | doctor | list-nonexistent | 404 NotFound | 404 NotFound | PASS |
| 171 | GET | /api/consultations/abc/ai-drafts | doctor | list-non-numeric-id | 404 NotFound | 404 NotFound | PASS |
| 172 | GET | /api/consultations/25/ai-drafts | doctor | list-all-newest-first | 200 | 200 | PASS |
| 173 | check | audit | owner | one ai_draft.read per content draft returned | 4 | 4 | PASS |
| 174 | GET | /api/consultations/25/ai-drafts?limit=3 | doctor | list-page-1 | 200 | 200 | PASS |
| 175 | GET | /api/consultations/25/ai-drafts?limit=3&cursor=WyIyMDI2LTEyLTEyVDE1OjQ4OjA2LjI2MTQ3NVoiLDI5XQ | doctor | list-page-2 | 200 | 200 | PASS |
| 176 | GET | /api/consultations/25/ai-drafts?kind=complaint_parse | doctor | list-filter-kind | 200 | 200 | PASS |
| 177 | GET | /api/consultations/25/ai-drafts?status=rejected | doctor | list-filter-status | 200 | 200 | PASS |
| 178 | GET | /api/consultations/25/ai-drafts?kind=complaint_parse&status=failed | doctor | list-filter-empty | 200 | 200 | PASS |
| 179 | GET | /api/consultations/25/ai-drafts?kind=bogus | doctor | list-400-kind=bogus | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 180 | GET | /api/consultations/25/ai-drafts?status=bogus | doctor | list-400-status=bogus | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 181 | GET | /api/consultations/25/ai-drafts?foo=bar | doctor | list-400-foo=bar | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 182 | GET | /api/consultations/25/ai-drafts?limit=0 | doctor | list-400-limit=0 | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 183 | GET | /api/consultations/25/ai-drafts?limit=101 | doctor | list-400-limit=101 | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 184 | GET | /api/consultations/25/ai-drafts?limit=abc | doctor | list-400-limit=abc | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 185 | GET | /api/consultations/25/ai-drafts?cursor=%25garbage | doctor | list-400-cursor=%25garbage | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 186 | GET | /api/consultations/25/ai-drafts?status=ready&status=failed | doctor | list-400-status=ready&status=failed | 400 ValidationFailed | 400 ValidationFailed | PASS |
| 187 | POST | /api/consultations | patient | book-for-relationship | 201 | 201 | PASS |
| 188 | GET | /api/consultations/34/ai-drafts | doctor | relationship-booked-can-read | 200 | 200 | PASS |
| 189 | PATCH | /api/consultations/34/cancel | doctor | cancel-only-relationship | 200 | 200 | PASS |
| 190 | GET | /api/consultations/34/ai-drafts | doctor | list-cancelled-without-relationship | 404 NotFound | 404 NotFound | PASS |
| 191 | PATCH | /api/ai-drafts/36/confirm | doctor | confirm-without-relationship | 404 NotFound | 404 NotFound | PASS |
| 192 | PATCH | /api/ai-drafts/36/reject | doctor | reject-without-relationship | 404 NotFound | 404 NotFound | PASS |
| 193 | GET | /api/consultations/34/ai-drafts | doctor | list-no-show-without-relationship | 404 NotFound | 404 NotFound | PASS |
| 194 | POST | /api/consultations | patient | book-again-restores-relationship | 201 | 201 | PASS |
| 195 | GET | /api/consultations/34/ai-drafts | doctor | list-old-consultation-with-new-relationship | 200 | 200 | PASS |
| 196 | POST | /api/consultations | patient | book-for-suspension | 201 | 201 | PASS |
| 197 | POST | /api/consultations/36/ai-summaries | doctor | suspended-doctor-summary | 404 NotFound | 404 NotFound | PASS |
| 198 | GET | /api/consultations/36/ai-drafts | doctor | suspended-doctor-list | 404 NotFound | 404 NotFound | PASS |
| 199 | PATCH | /api/ai-drafts/38/confirm | doctor | suspended-doctor-confirm | 404 NotFound | 404 NotFound | PASS |
| 200 | PATCH | /api/ai-drafts/38/reject | doctor | suspended-doctor-reject | 404 NotFound | 404 NotFound | PASS |
| 201 | POST | /api/consultations | patient | book-then-cancel-before-generation | 201 | 201 | PASS |
| 202 | PATCH | /api/consultations/37/cancel | patient | cancel-before-generation | 200 | 200 | PASS |
| 203 | POST | /api/consultations | patient | book-then-suspend-before-generation | 201 | 201 | PASS |
| 204 | check | worker | owner | closed consultation job skipped, nothing sent | skipped consultation_closed 0 ai_draft.requested,ai_draft.skipped | skipped consultation_closed 0 ai_draft.requested,ai_draft.skipped | PASS |
| 205 | check | worker | owner | suspended doctor job skipped, nothing sent | skipped doctor_suspended 0 ai_draft.requested,ai_draft.skipped | skipped doctor_suspended 0 ai_draft.requested,ai_draft.skipped | PASS |
| 206 | POST | /api/consultations | patient | book-before-budget-test | 201 | 201 | PASS |
| 207 | POST | /api/complaint-triages | patient | budget-spent-triage | 503 AiUnavailable | 503 AiUnavailable | PASS |
| 208 | check | audit | owner | budget-spent triage wrote no audit row | - | - | PASS |
| 209 | POST | /api/complaint-triages | patient | budget-spent-keyword-hit-still-answers | 200 | 200 | PASS |
| 210 | POST | /api/consultations/39/ai-summaries | doctor | budget-spent-summary | 503 AiUnavailable | 503 AiUnavailable | PASS |
| 211 | check | db | owner | budget-spent summary created no row | 0 | 0 | PASS |
| 212 | POST | /api/consultations | patient | budget-spent-booking-unaffected | 201 | 201 | PASS |
| 213 | check | worker | owner | budget spent: job waits, no attempt, next attempt just after next UTC midnight | pending 0 midnight nosend | pending 0 midnight nosend | PASS |
| 214 | check | usage | owner | budget spent: no new parse request counted | 8 0 800 400 | 8 0 800 400 | PASS |
| 215 | check | worker | owner | after the budget is restored the waiting job is generated | ready | ready | PASS |
| 216 | check | limit | owner | first 10 summary requests per minute pass the limiter (409 on a completed consultation) | 409 409 409 409 409 409 409 409 409 409  | 409 409 409 409 409 409 409 409 409 409  | PASS |
| 217 | POST | /api/consultations/32/ai-summaries | doctor | summary-11th-per-minute | 429 RateLimited | 429 RateLimited | PASS |
| 218 | POST | /api/consultations/32/ai-summaries | doctor | summary-101st-in-24h-seeded | 429 RateLimited | 429 RateLimited | PASS |
| 219 | GET | /api/consultations/25/ai-drafts | doctor | drafts-read-121st-per-minute-seeded | 429 RateLimited | 429 RateLimited | PASS |
| 220 | PATCH | /api/ai-drafts/42/confirm | doctor | review-30th-per-minute-passes | 200 | 200 | PASS |
| 221 | PATCH | /api/ai-drafts/42/reject | doctor | review-31st-shared-bucket | 429 RateLimited | 429 RateLimited | PASS |
| 222 | check | concurrency | owner | parallel confirm and reject: exactly one wins | 200 409 | 200 409 | PASS |
| 223 | check | audit | owner | parallel review wrote exactly one review audit row | 1 | 1 | PASS |
| 224 | check | worker | owner | attempts exhausted: failed without a send, audited | failed attempts_exhausted 3 ai_draft.failed | failed attempts_exhausted 3 ai_draft.failed | PASS |
| 225 | check | worker | owner | summary of a doctor no longer assigned: skipped without a send | skipped doctor_unassigned 0 ai_draft.skipped | skipped doctor_unassigned 0 ai_draft.skipped | PASS |
| 226 | check | worker | owner | a leased job is not claimed again | pending 0 | pending 0 | PASS |
| 227 | PATCH | /api/ai-drafts/44/confirm | doctor | confirm-failed-draft | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 228 | PATCH | /api/ai-drafts/45/reject | doctor | reject-skipped-draft | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 229 | GET | /api/consultations/39/ai-drafts?status=failed | doctor | list-failed-draft-shows-failureCode | 200 | 200 | PASS |
| 230 | check | worker | owner | after the lease ends the job is generated | ready | ready | PASS |
| 231 | check | retention | owner | --once ai-retention on fresh data exits 0 | 0 | 0 | PASS |
| 232 | check | retention | owner | fresh data: no draft, content or usage counter touched | 21 16 0 6040 | 21 16 0 6040 | PASS |
| 233 | check | retention | owner | --once audit-retention on fresh data exits 0 | 0 | 0 | PASS |
| 234 | check | retention | owner | fresh data: audit partitions unchanged | audit_logs_default,audit_logs_y2026m12,audit_logs_y2027m01,audit_logs_y2027m02 | audit_logs_default,audit_logs_y2026m12,audit_logs_y2027m01,audit_logs_y2027m02 | PASS |
| 235 | check | retention | owner | fresh data: no audit row lost | yes | yes | PASS |
| 236 | check | retention | owner | unknown loop name exits 1 | 1 | 1 | PASS |
| 237 | check | retention | owner | --once ai-retention on aged data exits 0 | 0 | 0 | PASS |
| 238 | check | retention | owner | 31-day unconfirmed and 7-year confirmed text erased, 29-day kept, rows kept | ready:null:purged ready:text:- confirmed:null:purged | ready:null:purged ready:text:- confirmed:null:purged | PASS |
| 239 | check | audit | owner | one ai_draft.purged per erased draft with its rule | 36:unconfirmed_expired 25:confirmed_expired | 36:unconfirmed_expired 25:confirmed_expired | PASS |
| 240 | check | retention | owner | usage rows older than 2 years deleted | 0 | 0 | PASS |
| 241 | GET | /api/consultations/25/ai-drafts?kind=complaint_parse | doctor | list-purged-confirmed-draft | 200 | 200 | PASS |
| 242 | PATCH | /api/ai-drafts/36/confirm | doctor | confirm-purged-draft | 409 InvalidTransition | 409 InvalidTransition | PASS |
| 243 | check | privacy | owner | audit metadata holds no complaint, record, allergy or draft text | 0 | 0 | PASS |
| 244 | check | privacy | owner | ai_drafts content holds no input text | 0 | 0 | PASS |
| 245 | check | privacy | owner | logs: scanned log is not empty | yes | yes | PASS |
| 246 | check | privacy | owner | logs contain no complaint marker | 0 | 0 | PASS |
| 247 | check | privacy | owner | logs contain no record marker | 0 | 0 | PASS |
| 248 | check | privacy | owner | logs contain no allergy marker | 0 | 0 | PASS |
| 249 | check | privacy | owner | logs contain no red-flag complaint phrase | 0 | 0 | PASS |
| 250 | check | privacy | owner | logs contain no draft text | 0 | 0 | PASS |
| 251 | check | privacy | owner | logs contain no cancel reason | 0 | 0 | PASS |
| 252 | check | privacy | owner | logs contain no emergency message | 0 | 0 | PASS |
| 253 | check | privacy | owner | logs contain no triage prompt | 0 | 0 | PASS |
| 254 | check | privacy | owner | logs contain no parse prompt | 0 | 0 | PASS |
| 255 | check | privacy | owner | logs contain no summary prompt | 0 | 0 | PASS |
| 256 | check | privacy | owner | logs contain no token | 0 | 0 | PASS |
| 257 | check | privacy | owner | logs contain no complaintText body key | 0 | 0 | PASS |
| 258 | check | privacy | owner | logs contain no content body key | 0 | 0 | PASS |
| 259 | check | privacy | owner | logs contain no authorization header | 0 | 0 | PASS |
| 260 | boot | care-api | operator | `AI_PROVIDER=fake` with `NODE_ENV=production` | exit 1, `AI_PROVIDER` named | exit 1, `AI_PROVIDER` named | PASS |
| 261 | boot | care-api | operator | `openai` without key or model | exit 1, both keys named | exit 1, both keys named | PASS |
| 262 | boot | care-api | operator | `OPENAI_BASE_URL` set | exit 1 | exit 1 | PASS |
| 263 | boot | care-api | operator | `OPENAI_CUSTOM_HEADERS` set | exit 1 | exit 1 | PASS |
| 264 | boot | care-worker | operator | `AUDIT_RETENTION_MONTHS=71` | boot refused | boot refused | PASS |
| 265 | once | ai-drafts | system | `AI_PROVIDER=off` with a due pending job (main worker stopped) | exit 0; pending, attempts 0, no audit row | exit 0; pending, attempts 0, no audit row | PASS |
| 266 | once | ai-retention | system | `AI_PROVIDER=off` | exit 0 | exit 0 | PASS |
| 267 | once | ai-drafts | system | same job with `AI_PROVIDER=fake` | ready, attempts 1 | ready, attempts 1 | PASS |
| 268 | once | audit-retention | system | an empty `audit_logs_y2019m01` partition exists | detached, table kept, app role revoked | detached, table kept, app role revoked | PASS |

## Failures / notes

- No failures and no product defect found.
- Worker log `notification_contacts_forbidden` (error level): the fake Identity grants no `users:contact:read` scope. Environment only.
- Other error-level log lines were provoked on purpose: the injected audit failure, the 503 and 500 answers, the unknown `--once` loop name.
- Observation for alerting: `503 AiUnavailable` is logged as `request_completed` at error level like any 5xx, so with `AI_PROVIDER=off` every triage without a keyword hit adds an error line.

## Not testable here

The fake provider always succeeds with a `routine` answer, so these were not exercised over HTTP (left to the automated suites, not run in this QA): provider failure, timeout or refusal (triage `503`, worker retry and output rejection), the sanitiser rejecting hostile output, a model-only `emergency` flag (`source: model`), the circuit breaker and concurrency cap, a client disconnect during triage, the real OpenAI adapter. Also not exercised: the real identity-service and a lock timeout during partition detach.
