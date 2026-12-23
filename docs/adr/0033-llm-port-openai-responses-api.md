---
title: "ADR 0033: an LLM port with an OpenAI Responses API adapter (new dependency openai)"
owner: care-team
service: care-service
status: accepted
date: 2026-12-12
diataxis: explanation
last_verified: 2026-12-12
tags: [adr, decision, ai, llm, openai, dependency]
related: [ai-assist, adr-0032-ai-features-inside-care-service]
---

# ADR 0033 — an LLM port with an OpenAI Responses API adapter

- **Status:** Accepted • **Date:** 2026-12-12 • **Deciders:** repository owner

## Context
The owner chose OpenAI and its Responses API. A new runtime dependency needs an ADR. Care already keeps each external
provider behind a port (email, video, storage).

## Decision
- Port `lib/llm`: one operation, structured generation (instructions, input, JSON schema, output cap, reasoning
  effort, timeout, abort signal) returning parsed JSON and token usage, or a typed failure.
- Adapter `openai`: the official `openai` package (7.x, Node ≥ 22), `responses.create` with
  `text.format = { type: "json_schema", strict: true }`, `store: false`, `maxRetries: 0`, fixed base URL. Imported
  only inside `lib/llm`.
- Adapter `fake`: deterministic, the default in tests; refused in production.
- The schema is written as plain JSON Schema and the result is validated with `class-validator`. `zod` stays reserved
  for env validation, so the SDK's zod helpers are not used.
- The model id is configuration (`OPENAI_MODEL`), not code.

## Consequences
- ➕ Swappable and testable without a key or network.
- ➖ Schema and validator DTO must be kept in step by hand (pinned by a test).

## Alternatives considered
- **Call the HTTP API with `undici`** — rejected: the SDK's types and response helpers are worth one dependency.
- **Chat Completions** — rejected: the owner chose the Responses API, which OpenAI recommends for new work.
- **An agent or orchestration framework** — rejected: no tools or multi-step flows in scope.
