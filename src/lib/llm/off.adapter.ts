import type { LlmAdapter, LlmResult } from "./types";

/** `AI_PROVIDER=off`, the kill switch: nothing ever leaves the process. */
export class OffLlmAdapter implements LlmAdapter {
    canAttempt(): boolean {
        return false;
    }

    generateStructured(): Promise<LlmResult> {
        return Promise.resolve({ ok: false, code: "disabled", model: null, usage: null });
    }
}
