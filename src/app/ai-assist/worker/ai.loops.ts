import type { TickService, WorkerLoop } from "../../../lib/worker/types";
import { AI_DRAFTS_LOOP_INTERVAL_MS, AI_DRAFTS_LOOP_NAME, AI_RETENTION_INTERVAL_MS, AI_RETENTION_LOOP_NAME } from "../constants";

/** care-worker loop `ai-drafts`: claims due draft jobs and generates them (spec 3.9). It returns at once with `AI_PROVIDER=off`. */
export function buildAiDraftsLoop(deps: { service: TickService }): WorkerLoop {
    return { name: AI_DRAFTS_LOOP_NAME, intervalMs: AI_DRAFTS_LOOP_INTERVAL_MS, tick: (signal) => deps.service.tick(signal) };
}

/** care-worker loop `ai-retention`: daily erasure of expired draft text and old usage counters (spec 3.10). Runs with `AI_PROVIDER=off` too. */
export function buildAiRetentionLoop(deps: { service: TickService }): WorkerLoop {
    return { name: AI_RETENTION_LOOP_NAME, intervalMs: AI_RETENTION_INTERVAL_MS, tick: (signal) => deps.service.tick(signal) };
}
