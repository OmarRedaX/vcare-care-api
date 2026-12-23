/**
 * What triage and the drafts worker share around one model call: the model name recorded before a send, re-validation of the answer,
 * and the metrics. Labels are bounded: never ids or text.
 */
import type { ClassConstructor } from "class-transformer";
import type { Env } from "../../lib/config/types";
import { isAppError } from "../../lib/error/AppError";
import { FAKE_LLM_MODEL } from "../../lib/llm/constants";
import type { LlmFailureCode, LlmResult } from "../../lib/llm/types";
import type { Logger } from "../../lib/logger/logger";
import { validateBody } from "../../lib/validation/validate";
import type { AiFeature } from "./enums";

/** The provider answered, but with something Care cannot use. */
export const OUTPUT_FAILURE_CODES: ReadonlySet<LlmFailureCode> = new Set(["refusal", "truncated", "content_filter", "incomplete", "invalid_output"]);

/** The model name written to the audit row before anything is sent. */
export function configuredModel(env: Env): string | null {
    return env.AI_PROVIDER === "openai" ? env.OPENAI_MODEL ?? null : FAKE_LLM_MODEL;
}

/** `null` when the answer is not exactly the DTO (unknown members, wrong types, unsafe text). */
export async function readModelOutput<T extends object>(dto: ClassConstructor<T>, data: unknown): Promise<T | null> {
    try {
        return await validateBody(dto, data);
    } catch (error) {
        if (isAppError(error)) return null;
        throw error;
    }
}

export function observeLlmCall(logger: Logger, feature: AiFeature, result: LlmResult, accepted: boolean, durationMs: number): void {
    const outcome = result.ok ? (accepted ? "ok" : "invalid_output") : result.code;
    logger.metric("ai_request", 1, { feature, outcome });
    logger.metric("ai_request_duration_ms", durationMs, { feature });
    if (!accepted && (result.ok || OUTPUT_FAILURE_CODES.has(result.code))) logger.metric("ai_output_rejected", 1, { feature, reason: outcome });
}
