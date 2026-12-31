---
title: Resilience
owner: care-team
service: care-service
status: draft
diataxis: explanation
last_verified: 2026-12-31
tags: [resilience, retries, timeouts, idempotency, alerting, durable-jobs, outbox, postgres, redis]
related: [integration, runbook, scheduling-slots, infrastructure, deployment, foundation-spec, adr-0004-cross-service-failure-policies, adr-0006-health-split-redis-tier-2, adr-0008-care-worker-component, adr-0011-notification-outbox-and-reminders, adr-0012-doctor-reinstatement, adr-0021-identity-sync-engine-module, adr-0026-discovery-degradation-when-redis-is-down, availability, admin-doctors-spec, ai-assist]
---

# Resilience

How care-service behaves when dependencies are slow or down, and how it keeps writes exactly-once.

## Timeouts
| Call | Timeout | Notes |
|---|---|---|
| Identity internal calls (token, users, status) | 2 s per attempt, connect + response (`IDENTITY_TIMEOUT_MS=2000`) | `undici` keep-alive pool |
| JWKS fetch (`lib/auth`, `undici`) | 2 s for connect + headers + body; body ≤ 64 KiB; no redirects | refresh every 5 min (Identity's `max-age`); a demand fetch (unknown `kid`, stale or no keys) at most once per 60 s across all triggers, single-flight; on failure the previous key set is kept and trusted for at most **1 h** after the last successful fetch, then no key is (every user token → 401, never a skipped verification). `identityJwks: down` in readiness; never 5xx |
| Video provider (room, join token) | 2 s (`VIDEO_CALL_TIMEOUT_MS`), no retry inside the request | `503 VideoUnavailable`. Never inside a transaction: failure before commit leaves state unchanged; failure after commit (token issue) leaves a valid `waiting`/`in_progress` state and repeating `join` returns a token (sessions SS-R12) |
| Object storage from `care-api` (`complete`: `HEAD`, 16-byte `GET`, `DELETE` 2 s; `COPY` 10 s) | per ADR 0015 | `complete` fails, no row inserted, intent stays open for a retry until it expires |
| Email provider | outside the request | async |
| Postgres connect | 2 s (`connectionTimeoutMillis`, also the pool create timeout) | a connect that never completes fails instead of hanging |
| Postgres pool acquire | 1 s for `care-api`/`care-worker`, 60 s for `care-migrate` | fast-fail when the pool is exhausted |
| Postgres statement | 2 s server-side `statement_timeout` (none for `care-migrate`); hot paths are budgeted far lower | startup parameter, set per pool |
| Postgres query (client side) | 3 s `query_timeout` (statement timeout + 1 s) | fires only when the server cannot answer (partition, failover without a TCP reset); the connection is then discarded (below) |
| Postgres TCP keepalive | first probe after 10 s idle | detects a dead peer long before kernel retransmission gives up (~15 min) |
| Readiness probes | 500 ms each (Postgres `SELECT 1` on the dedicated probe pool, Redis `PING`), run concurrently | a probe that rejects or times out reports `down` |
| Redis TCP keepalive | first probe after 10 s idle (`keepAlive: 10000`) | detects a dead idle peer |
| Redis connect / command / socket | 2 s / **500 ms** / **2 s** (`socketTimeout`: a connection with commands outstanding and no byte for 2 s is destroyed and redialled — a half-open socket after an un-RST failover recovers in seconds, not ~15 min); no offline queue; 1 retry per request; reconnect `min(n × 200, 2000)` ms forever | cache-miss / fallback path on timeout. A Redis that stalls while still connected opens the per-client breaker after 3 consecutive failures for 5 s (one half-open probe then decides): at most 3 × 500 ms per 5 s per process on the idempotency and rate-limit paths (fixed [#10](https://github.com/OmarRedaX/vcare-care-api/issues/10)) |
| HTTP server | `requestTimeout` 30 s, `headersTimeout` 66 s, `keepAliveTimeout` 65 s | |
| Graceful shutdown | `SHUTDOWN_TIMEOUT_MS` (10 s) for drain **and** resource close | [infrastructure.md](./infrastructure.md) → Boot and shutdown |

## Postgres failure modes
- **Timed-out connections are discarded.** pg keeps a query whose client-side `query_timeout` fired after it was
  sent as the connection's active query and does not destroy the socket. The pool's `validate`
  (`lib/knex/pg-connection-state.ts`) therefore rejects any free connection that still has an active, queued, or
  unanswered query, and the next acquire opens a fresh one. After a failover without a TCP reset each pool pays at
  most one timed-out query per dead connection, instead of every later query on it timing out until the kernel drops
  the socket.
- **Readiness recovers on its own.** The probe pool has one connection: a probe stuck on a black-holed connection
  reports `down` after 500 ms, and later probes report `down` while that query holds the connection. Once the query
  reaches its 3 s `query_timeout`, the connection is discarded and the next probe reports `database: up` as soon as
  the new primary accepts connections — at most one timed-out probe query (≤ 3 s), with no restart.
- **The request pool cannot fail readiness.** Readiness never borrows a request-pool connection, so a saturated but
  healthy task stays in the load balancer.
- **Connection poolers.** `TimeZone=UTC` and `statement_timeout` travel as startup parameters. A pooler (PgBouncer,
  RDS Proxy) must forward them or the settings move back to a pool `afterCreate` (infrastructure.md → Database
  connection); verify this before adopting one.

## Retries, backoff, jitter
- Only on network errors, timeouts, `429`, `502`, `503`, `504`, plus one token refresh on `401`. Never on other `4xx`.
- Backoff `200 ms · 2^attempt` with ±20 % jitter; respect `Retry-After`.
- Retried writes are idempotent on the provider (Identity's status PATCH is).
- `X-Request-Id` is forwarded on every attempt (jobs store the original request id).
- Every response body is validated through DTOs; a malformed body is a failure.

| Case | Inline attempts | After |
|---|---|---|
| 1 | 3 | durable job, alert after 15 min unsynced |
| 2 | 2 (1 retry) | degrade |
| 3 | 3 (about 6 s worst case, 2 s per attempt) | durable job, no attempt cap, backoff capped at 60 s, alert after 3 consecutive failures |
| 4 (reinstatement) | 3 | durable job (`kind='reinstatement'`), alert `IdentityReinstatementSyncPending` after 15 min unsynced ([ADR 0012](../adr/0012-doctor-reinstatement.md)); built 2026-10-09 |
| contacts lookup (notifications, Case 5) | 1 attempt per chunk of up to 100 ids, one call per claimed batch, 2 s timeout | rows stay `pending`, **attempt not consumed**, backoff 30 s doubling per consecutive failed **tick** (cap 30 min; a failed batch ends the tick) — delivery delayed only; visible through `notification_outbox_oldest_pending_age_seconds` and, for 401/403/missing scope, `notification_contacts_forbidden`; built 2026-10-12, reviewed 2026-10-15 |

**Non-retryable answers:** Identity `409 InvalidStatusTransition`, and also `400`, `403` and `422` (the request itself is
refused; `last_error_code=HTTP_<n>`), stop the retries of every kind immediately, set `identity_sync_status='failed'` (and
the job `status='failed'`), and raise `IdentitySyncTransitionRejected` (a page for Case 3). `404`, `429`, `5xx`, network
errors, a `401` after the one token refresh and a malformed `200` stay transient ([ADR 0021](../adr/0021-identity-sync-engine-module.md)). Retrying cannot fix drift; an operator reconciles and requeues ([runbook.md](../runbook.md)).

## Case 2 — cache and degrade
- Read-through Redis `identity:user:<id>`, TTL 300 s (`HYDRATION_CACHE_TTL_SECONDS`); only misses call Identity.
- On failure: serve hits; misses render `displayName: null`, `avatarUrl: null`, `profileHydrated: false`;
  emit `identity_hydration_degraded`. The endpoint still returns 200.
- Redis down: every id is a miss; one batched Identity call per page still bounds load; if both are down, the
  response still renders without names.
- An **applied** status change (Cases 1, 3 and 4) deletes that user's `identity:user:<id>` entry, so the next read sees
  the new status. If Redis refuses the delete, the sync still succeeds and the TTL bounds the stale entry. A read that was
  already in flight can still write the old status back for one TTL.
- Hydration never runs on the booking path.

## Cases 1, 3 and 4 — durable retry jobs (`identity_sync_jobs`)
- **All three kinds (Case 1 built 2026-10-08; Cases 3 and 4 built 2026-10-09):** the job row is inserted in the decision
  transaction itself (including when the inline attempt then succeeds), so there is no crash window and no sweeper. One
  engine (`identity-sync` module, [ADR 0021](../adr/0021-identity-sync-engine-module.md)) and one worker loop serve all
  kinds; the loop does not branch on kind, the per-kind rules live in `sync-policy.ts`.
- The retrier loop runs in `care-worker` ([ADR 0008](../adr/0008-care-worker-component.md)) and polls `status='pending' AND next_attempt_at <= now` (the engine's injected clock), `suspension` jobs first so a slow tick never queues the security-critical kind behind the others. It is a plain read: a session-scoped per-doctor advisory lock (shared with the inline path) plus a re-check of
  the job and its `next_attempt_at` inside the lock mean two workers never send for one doctor at once and never retry
  before a backoff elapses (a double-send would be harmless anyway, Identity's PATCH is idempotent). Worker retries make one attempt per job per tick and build no response view.
- On success: job `succeeded`, `doctor_profiles.identity_sync_status='synced'`, audit `identity_sync.synced`
  (actor role `system`), caches invalidated (a newly synced approved doctor becomes searchable).
- On transient failure: `attempts++`, `consecutive_failures++`, `next_attempt_at = now + min(backoff, cap)`
  (`IDENTITY_SYNC_RETRY_CAP_SECONDS=60`, all kinds). `attempts` counts the Identity calls actually made. Suspension has no attempt cap and no time-based alert; verification and reinstatement raise a ticket once after `IDENTITY_SYNC_ALERT_AFTER_SECONDS` (900 s).
- The Identity-bound `reason` is clamped to 500 code points and is never blank (DTO `NotBlank`; the engine falls back to the job kind).
- A newer decision for the same doctor supersedes the open job (`superseded`) in the same transaction.
- Jobs survive restarts because they live in Postgres, not in memory.

## Alerting thresholds
| Alert | Threshold | Severity |
|---|---|---|
| `IdentitySuspensionSyncFailing` | a Case 3 job with `consecutive_failures >= 3` | page |
| `IdentitySyncTransitionRejected` | any job moved to `failed` (Identity 409, 400, 403 or 422) | page |
| `IdentityApprovalSyncPending` | a Case 1 job pending > 15 min | ticket |
| `IdentityReinstatementSyncPending` | a Case 4 job pending > 15 min | ticket |
| `IdentityHydrationDegraded` | degraded outcomes > 5 % of hydration calls over 10 min | ticket |
| `SlotComputationLatencyHigh` | slots p95 > 300 ms for 10 min | ticket |
| `SearchLatencyHigh` | search p95 > 400 ms for 10 min | ticket |
| `ExclusionViolationSpike` | `23P01` > 20/min | ticket |
| `AuditWriteFailures` | any audit insert failure | page |
| `HealthCheckFailing` | `/api/health/ready` 503 for 2 min | page |

**As built for Case 1 (verification, 2026-10-08):** `IdentitySyncTransitionRejected` is an `error` log line (`IdentitySyncTransitionRejected`, with `jobId` and `profileId`, no reason or body) written when the job and profile move to `failed`; `IdentityApprovalSyncPending` is an `error` log line written once, by the first retry attempt that crosses `IDENTITY_SYNC_ALERT_AFTER_SECONDS` (900 s) after the job was created. **Admin-doctors (2026-10-09)** reuses the engine: every alert line now carries `kind`; `IdentityReinstatementSyncPending` follows the Case 1 rule; `IdentitySuspensionSyncFailing` (`error` log `{ kind, jobId, profileId, consecutiveFailures, lastErrorCode }`) is written when `consecutive_failures` reaches 3 and again at 13, 23, ... (one engine attempt = one count; with the 10 s poll the first page lands about 20-30 s after the suspension). The declared `503 IdentityUnavailable` response is logged as `warn handled_error` (status and code, no stack), never `unhandled_error`, so it does not trip `unhandled_error` rules. Alert rules match those log events; a metric is not emitted (the counters `doctor_suspension_total{outcome}` and `doctor_reinstatement_total{outcome}` exist for dashboards). `UploadVerificationFailureSpike` is described in [file-handling.md](./file-handling.md) and [deployment.md](./deployment.md).

Runtime alerts added 2026-09-15 (`OutboxLagHigh`, `OutboxDeadJobs`, `DbReplicaLagHigh`, `WorkerHeartbeatStale`,
`AuditPartitionMissing`, `IdentityReinstatementSyncPending`, `RateLimiterDegraded`, `AvailabilityBudgetBurn`):
[deployment.md](./deployment.md) → Observability.

Actions for each: [runbook.md](../runbook.md).

## Idempotency
| Layer | Mechanism |
|---|---|
| HTTP | `Idempotency-Key` UUID **required** on book, reschedule, cancel (missing → `400 ValidationFailed`); optional on other writes |
| Redis | key `idem:<METHOD path>:<principal>:<key>` → `{state, bodyHash, status, body}` for 24 h. Before the handler an "in progress" marker (with a per-attempt owner nonce) is set with `SET NX`, TTL 60 s; a concurrent duplicate with the same body gets an **immediate `409 Conflict` with `Retry-After: 1`** (no waiting) and its retry receives the replay. The result is stored as soon as the handler completes the response, even if the client already disconnected; a 5xx or 429 releases the marker so the client may retry. A marker is only ever released by compare-and-delete of its own owner nonce, including after a `SET NX` that timed out client-side but may still land |
| Replay | same key + same body hash → original status and body (a stored error's `error.requestId` is replaced by the current request's id); different body → `422 IdempotencyConflict` |
| Redis down or breaker open | idempotency is skipped (`warn idempotency_skipped` + metric, `reason: redis_not_ready \| redis_breaker_open \| redis_error`), never a 5xx; the database key below still protects booking. A malformed stored record (e.g. a record-shape change during a rolling deploy, or unparsable JSON) is shape-checked, removed by compare-and-delete, logged `warn idempotency_record_invalid`, and the handler runs (`reason: invalid_record`); every async path ends in a terminal catch, so nothing can crash the process (fixed [#11](https://github.com/OmarRedaX/vcare-care-api/issues/11)). Not yet fixed for `records`: on a clinical route the stored body would keep clinical fields in Redis for 24 h and a replay would skip the audit ([#14](https://github.com/OmarRedaX/vcare-care-api/issues/14), needs a spec decision before `records`). **Decided for `consultations` (2026-10-12, review item 6):** the stored success bodies of book, reschedule and cancel contain `complaintText` / `cancelReason`, so that text lives in Redis for up to 24 h beyond the database row; accepted (TTL-bound, same trust zone, per-principal key, never logged), the middleware is unchanged and a test pins the stored value and the TTL ([clinical-records.md](./clinical-records.md)). A replay writes no second audit row because the original write already audited |
| Database (booking) | `idempotency_key` and `request_hash` on the consultation row, `uq_consultations_idempotency (patient_user_id, idempotency_key)`. If Redis lost the record, the insert collides; the service loads the existing row and replays (same hash) or returns 422 (different hash). A Redis loss cannot double-book. |
| Reschedule / cancel | Redis record only (no database key); on Redis loss, a replay is still safe: reschedule to the same start is a `200` no-op (no write, audit or outbox), and a second cancel with a new key is rejected as `409 InvalidTransition` without side effects (built 2026-10-12) |

## Exclusion-violation handling
- The booking and reschedule `INSERT`/`UPDATE` run inside the transaction; SQLSTATE `23P01` rolls back and maps to
  `409 SlotUnavailable`. The raw database error is never surfaced.
- Two concurrent bookings for one slot → exactly one 201 and one 409 (mandatory integration test).
- No retry on `23P01`: the slot is genuinely taken; the client refreshes slots.
- The slot cache is invalidated after every committed booking so a stale list is visible for at most the
  invalidation lag, and never allows a double booking.

## Notifications never block writes
Emails use a **transactional outbox** ([ADR 0011](../adr/0011-notification-outbox-and-reminders.md)): the
`notification_outbox` row is inserted in the same transaction as the write, and `care-worker` delivers it outside
the request. As built (2026-10-12): the claim is one autocommit statement that selects due rows `FOR UPDATE SKIP LOCKED` and leases them (`next_attempt_at = now + 300 s`, `attempts + 1`), so no transaction is open during the contacts call or a send; each result is written at once with the guard `status='pending' AND attempts = <claim number>` (a worker that lost its lease writes nothing, `notification_lease_lost`). A send is bounded at 5 s; failures retry with `30 s · 2^(n-1)` ≤ 30 min (±20 %) and a row is `dead` after 8 attempts, immediately on a permanent provider answer, or `lease_expired` if it keeps being re-claimed after crashes. Delivery is at-least-once: a crash between send and mark may duplicate one email. Recipient emails come from
Identity's `GET /internal/users/contacts` at send time and are never cached, stored, or logged; a contacts failure (network, timeout, 5xx, 429, 401 after one refresh, 400/403 including a client without the scope, malformed 200) is delay only. Unknown or non-active recipients are `skipped`; a reminder for a consultation that was cancelled, rescheduled, deleted or has started is dropped at claim time. A provider or
Identity outage delays emails but never fails, delays, or rolls back a booking, reschedule, cancellation, or session
action. Reminders are produced by a 1-minute worker scan over `consultations` (`FOR UPDATE OF c SKIP LOCKED`; enqueue and stamp in one transaction, fixed statement count) for the patient and the doctor, and only the 1 h reminder is sent when a consultation is already within 1 h. Rows older than the retention are purged hourly (`sent` only). Production sends nothing until a real email adapter replaces the log-only one.

## Degradation summary
| Dependency down | Effect |
|---|---|
| Identity (internal) | search/lists without names (Case 2); the worker's name-index rebuild stops at the first degraded chunk and keeps the previous build until its 15-minute TTL, then the `name` filter is headline-only (`meta.degraded: ["nameFilter"]`); approvals 202 pending (Case 1); suspensions 503 with local effect applied (Case 3); bookings unaffected |
| Identity JWKS only | cached keys keep working for up to 1 h after the last successful fetch (`identityJwks: down`, `jwks_refresh_failed`); a rotated unknown `kid` → one gated refetch per minute, else 401; after 1 h every user token → 401 (`jwks_keys_expired`, alert `IdentityJwksStale` pages at 30 min) |
| Redis (Tier 2) | no caches (slower reads), per-instance fallback rate limits, idempotency falls back to the DB key for booking; readiness reports `degraded`, never 503. Discovery ([ADR 0026](../adr/0026-discovery-degradation-when-redis-is-down.md), [availability.md](./availability.md)), **built**: `/slots` computes from Postgres (2026-10-21: a Redis failure skips the cache read, the cache write and the version bump, and logs `availability_cache_unavailable` / `availability_listener_skipped`, throttled; the write that triggered an invalidation is never affected); search (2026-10-23) still answers `200`, `sort=earliest_availability` served in price order with up to `AVAILABILITY_INLINE_MISS_CAP` positions computed inline, a window filter ignored, each named in `meta.degraded` (`sort`, `availabilityFilter`), and (slice 3, 2026-10-23) a `name` filter whose `name-index` is missing, expired or unreadable matches headlines only and says `nameFilter` (set only on a real fallback); a Redis command that fails in the middle of a request reruns it on the degraded plan, so an `earliest` cursor then answers `400` (restart the list). The profile route computes its preview from Postgres. Never a 5xx. The `care-worker` loops `availability-refresh` / `availability-sweep` report `"incomplete"` while Redis is unreachable (`--once` exits 1) and resume by themselves |
| `care-worker` | sync retries, emails, reminders, the outbox purge, and cache refreshes delayed; requests unaffected; `WorkerHeartbeatStale` pages. For discovery: the rank index is no longer refreshed or swept, so search ordering degrades gradually (a change still removes the doctor's member at once; unknown doctors are computed inline up to the cap, the rest rank last with `nextAvailableAt: null`) and `AvailabilitySweepStale` (ticket) fires after 10 minutes; correctness is unaffected because booking re-validates against Postgres |
| Postgres | service unavailable; health 503 |
| Video provider | join/start answer `503 VideoUnavailable` (`video_provider_failed` warn, code only); consultations remain in a valid state, repeating `join` repairs it; complete, no-show and cancel still work |
| Email provider | notifications delayed only (outbox retries) |
| LLM provider | triage and new summary requests `503 AiUnavailable` (keyword red-flag warnings still work); draft jobs retry then fail; booking, search and records unaffected; readiness never depends on it; `AI_PROVIDER=off` is the kill switch ([ai-assist.md](./ai-assist.md) §7) |
| Object storage | direct uploads, `complete`, and downloads can fail; records' text remains readable (reading a record, including its attachment metadata, makes no storage call; intent creation and `download-url` sign locally and do not touch storage). A storage failure before commit leaves the intent open for retry; a short-transaction rollback also retains its quarantine bytes (ADR 0023). A failed post-commit quarantine delete is logged and the response succeeds; the 24 h lifecycle cleans it up. |
