---
title: "ADR 0032: complaint parsing and the pre-consultation summary are built inside care-service"
owner: care-team
service: care-service
status: accepted
date: 2026-12-12
diataxis: explanation
last_verified: 2026-12-12
tags: [adr, decision, ai, llm, boundaries]
related: [ai-assist, future, adr-0035-llm-safety-privacy-and-limits]
---

# ADR 0032 — complaint parsing and the pre-consultation summary are built inside care-service

- **Status:** Accepted • **Date:** 2026-12-12 • **Deciders:** repository owner (care `/system-design`)

## Context
PRD §12 places the Phase-2 AI capabilities in a third service. The owner wants to build only the two LLM capabilities
first, as a learning step, without RAG, embeddings or tool calling. Both work only on Care data and need no vector
store. A third service would first need a new repository and foundation, an Identity service client with new scopes,
and internal read and draft-write endpoints in Care.

## Decision
Build both capabilities in care-service, as module `app/ai-assist` over the port `lib/llm`
([ADR 0033](./0033-llm-port-openai-responses-api.md)). The platform record is hub
`adr/0012-llm-features-inside-care.md`. This decision covers these two capabilities only; RAG, ICD-10 retrieval and
the booking agent are decided later and may still form a separate service.

## Consequences
- ➕ One repository, no new service-to-service surface, no Identity change; drafts live beside the data and its RBAC.
- ➕ Clinical text never crosses an internal network boundary between services.
- ➖ Care now holds a model-provider secret and egress, and its worker's latency profile includes LLM calls.
- ➖ Differs from PRD §12; extracting it later means moving `ai-assist` behind internal endpoints.
- ➖ A provider cost spike is inside Care (contained by the daily budget and rate limits).

## Alternatives considered
- **Third service `vcare-ai-api` now** (as recorded) — rejected for this step: most of the work would be
  scaffolding rather than LLM integration.
- **Separate process from this repository** — rejected: still needs deployment, and gains nothing at this scale.
