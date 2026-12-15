---
title: "ADR 0036: retention for AI draft text, AI usage counters and audit partitions"
owner: care-team
service: care-service
status: accepted
date: 2026-12-12
diataxis: explanation
last_verified: 2026-12-12
tags: [adr, decision, retention, audit, ai, privacy, partitioning]
related: [ai-assist, data-model, adr-0009-audit-logs-monthly-partitions, adr-0018-db-role-split-explicit-grants-partition-function]
---

# ADR 0036 — retention for AI draft text, usage counters and audit partitions

- **Status:** Accepted • **Date:** 2026-12-12 • **Deciders:** repository owner
- **Extends:** ADR 0009 (which sets audit retention ≥ 6 years and leaves the procedure manual).

## Context
AI drafts are derived clinical text that should not live longer than it is useful. The audit log grows without bound.
Care's rule is "soft delete only", and the app role cannot alter `audit_logs`.

## Decision
- **Draft text never confirmed** is erased 30 days after the consultation's `ends_at` (counting from creation would
  erase drafts of consultations booked up to 60 days ahead before they happen).
- **Confirmed draft text** is erased 6 years after confirmation.
- Erasing sets `content = NULL` and `content_purged_at`; the row, provenance and reviewer stay. Audited as
  `ai_draft.purged`. **This is an exception to soft delete only**, limited to `ai_drafts.content`.
- **`ai_usage_daily`** rows older than 2 years are deleted (counters only; second exception, `DELETE` grant).
- **Audit partitions:** loop `audit-retention` detaches monthly partitions older than `AUDIT_RETENTION_MONTHS`
  (default and minimum 72) through an owner-defined `SECURITY DEFINER` function, as partition creation already works
  (ADR 0018). The function **itself refuses a value under 72**, so a compromised app login cannot detach recent
  history. It revokes the app role's access to the detached table and never drops it; archiving stays an ops step.

## Consequences
- ➕ Bounded clinical-text lifetime and a live audit table that stops growing, without deleting audit history.
- ➖ Plain `DETACH` (`CONCURRENTLY` is not allowed with a `DEFAULT` partition) briefly locks `audit_logs`; it runs
  with a lock timeout and retries the next day.
- ➖ The periods are engineering defaults, **not legal advice**; check local medical-records law before real patients.

## Alternatives considered
- **Delete old audit partitions** — rejected: medical audit trails must be retained.
- **Keep detaching manual** — rejected: the owner asked for an enforced policy.
- **Keep draft text forever** — rejected: no reason to retain unconfirmed AI text.
