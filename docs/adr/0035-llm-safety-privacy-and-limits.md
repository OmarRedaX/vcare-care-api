---
title: "ADR 0035: LLM safety, data minimisation, limits and budget"
owner: care-team
service: care-service
status: accepted
date: 2026-12-12
diataxis: explanation
last_verified: 2026-12-13
tags: [adr, decision, ai, security, privacy, prompt-injection, rate-limit]
related: [ai-assist, clinical-records, rbac, adr-0036-ai-and-audit-retention]
---

# ADR 0035 — LLM safety, data minimisation, limits and budget

- **Status:** Accepted • **Date:** 2026-12-12 • **Deciders:** repository owner

## Context
Untrusted patient text and clinical history are sent to an external model that can be manipulated, can be wrong and
costs money per call.

## Decision
- AI is behind one switch, `AI_PROVIDER`, **off by default**. Only the fields in
  [ai-assist.md](../architecture/ai-assist.md) → Privacy are sent; no names, ids, contact details or date of birth.
- Injection defence is layered and assumes the model can be steered: data as JSON in `input`, no tools, strict schema,
  server-side re-validation, closed enums, and **no model-written text shown to patients**.
- A keyword match can raise urgency and the model cannot lower it. Emergency → fixed message, and on a booked
  consultation a follow-up flag (`urgent_review`, kept across reschedule and restored by it for a red-flagged
  consultation). A rejected parse that says emergency still flags, storing no model text.
- The keyword check is not behind the switch: booking runs it whatever `AI_PROVIDER` is, returns the fixed message and
  sets the flag in its own transaction, without blocking. A triage keyword hit is answered even over the patient or
  global limits; only a loose per-IP limit applies to it.
- Output caps, per-user, per-IP and global rate limits, a concurrency cap, a circuit breaker and a daily token budget;
  values in [ai-assist.md](../architecture/ai-assist.md) → Limits. AI limiters fall back to memory when Redis is down.
  Booking queues at most 5 parse jobs per patient per rolling 24 h, so one account cannot spend the shared budget; the
  booking itself is never refused (owner, 2026-12-13).
- Every send and every draft access is audited; no send without its audit row.

## Consequences
- ➕ A successful injection can at worst distort a suggestion or a draft a doctor reviews.
- ➖ Patients get less detail than the model produced.
- ➖ Keyword lists give false alarms and misses and are not clinically validated.
- ➖ Real patient data is not allowed until a data agreement, Zero Data Retention, consent and clinical review exist.

## Alternatives considered
- **Per-patient consent now** — deferred: more contract and data work; required before real patients.
- **Structured fields only, no free text** — rejected: the summary would be too thin to be useful.
- **Block booking on a red flag** — rejected: a false alarm would deny care.
- **A second model as an injection classifier** — rejected: more cost and another thing that can be steered.
