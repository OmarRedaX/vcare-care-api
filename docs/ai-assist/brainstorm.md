---
title: AI Assist — brainstorm brief
owner: care-team
service: care-service
status: accepted
diataxis: explanation
last_verified: 2026-12-12
module: ai-assist
tags: [brainstorm, ai, llm, openai]
related: [ai-assist, adr-0032-ai-features-inside-care-service, adr-0035-llm-safety-privacy-and-limits]
---

# AI Assist — brainstorm brief

Scope was settled in `/system-design` on 2026-12-12: [architecture/ai-assist.md](../architecture/ai-assist.md) and ADRs
0032–0036. This brief only fixes the iteration and what the spec must settle.

## In scope
Complaint triage (patient, live), complaint parse draft (at booking), pre-consultation summary draft (on request),
confirm/reject, limits and budget, injection defences, red flags, audit, retention of draft text and audit partitions.
OpenAI Responses API through the latest `openai` package, with a `fake` adapter for tests. Owner's goal: learn LLM
integration at production quality.

## Out of scope
RAG, embeddings, tool calling, ICD-10, help assistant, booking agent, patient consent, editing drafts, object-storage
archiving of audit partitions, any Identity change.

## The spec must settle
- DTOs and exact output schemas for triage, parse and summary (the summary never suggests a diagnosis or treatment).
- Prompt text and versioning; the red-flag keyword list (English and Arabic) and normalisation.
- `ai_drafts` and `ai_usage_daily` DDL, grants and indexes; the audit-partition detach function.
- Contract operations, `AiUnavailable`, and the error for a fourth summary generation.
- How budget, circuit breaker and concurrency cap behave across processes.
- Which `openai` 7.x calls and error types the adapter uses (verify against the installed package).
