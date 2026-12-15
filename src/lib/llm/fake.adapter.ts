import { FAKE_LLM_MODEL, FAKE_LLM_USAGE } from "./constants";
import type { LlmAdapter, LlmRequest, LlmResult } from "./types";

/** Schema-valid synthetic content per `schemaName`. */
const FAKE_OUTPUT: Readonly<Record<string, unknown>> = {
    complaint_triage: { urgency: "routine", specialtySlug: "_none" },
    complaint_parse: { chiefComplaint: "Synthetic draft", symptoms: [], mentionedBackground: [], urgency: "routine" },
    pre_consultation_summary: { overview: "Synthetic draft", currentComplaint: "Synthetic draft", history: [], openPoints: [] },
};

/** Deterministic adapter for tests and local runs; refused when `NODE_ENV=production`. It sends nothing anywhere. */
export class FakeLlmAdapter implements LlmAdapter {
    canAttempt(): boolean {
        return true;
    }

    generateStructured(request: LlmRequest): Promise<LlmResult> {
        const output = FAKE_OUTPUT[request.schemaName];
        const usage = { ...FAKE_LLM_USAGE };
        return Promise.resolve(output === undefined
            ? { ok: false, code: "invalid_output", model: FAKE_LLM_MODEL, usage }
            : { ok: true, data: structuredClone(output), model: FAKE_LLM_MODEL, usage });
    }
}
