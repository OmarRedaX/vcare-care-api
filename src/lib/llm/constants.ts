import type { LlmUsage } from "./types";

/** Calls in flight per process; above it a call is answered `busy` (no queue). */
export const LLM_MAX_IN_FLIGHT = 10;
/** Consecutive transport failures that open the breaker, and how long it stays open before one probe. */
export const LLM_BREAKER_FAILURE_THRESHOLD = 5;
export const LLM_BREAKER_OPEN_MS = 30_000;

/** Fixed: never taken from the environment (ADR 0035). */
export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";
/** Provider error codes are logged; anything longer is cut. */
export const LLM_ERROR_CODE_LOG_LENGTH = 64;

export const FAKE_LLM_MODEL = "fake";
export const FAKE_LLM_USAGE: Readonly<LlmUsage> = { inputTokens: 100, outputTokens: 50 };
