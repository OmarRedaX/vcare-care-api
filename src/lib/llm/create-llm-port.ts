import type { Env } from "../config/types";
import { FakeLlmAdapter } from "./fake.adapter";
import { GuardedLlmPort } from "./guarded-llm.port";
import { OffLlmAdapter } from "./off.adapter";
import { OpenAiLlmAdapter } from "./openai.adapter";
import type { LlmAdapter, LlmPort } from "./types";

function adapterFor(env: Env): LlmAdapter {
    if (env.AI_PROVIDER === "off") return new OffLlmAdapter();
    if (env.AI_PROVIDER === "fake") {
        if (env.NODE_ENV === "production") throw new Error("llm_fake_refused_in_production");
        return new FakeLlmAdapter();
    }
    // `lib/config/env.ts` requires both for `openai`; checked again so a hand-built env cannot reach the SDK's own fallbacks.
    if (env.OPENAI_API_KEY === undefined || env.OPENAI_MODEL === undefined) throw new Error("llm_openai_not_configured");
    return new OpenAiLlmAdapter({ apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL });
}

export function createLlmPort(env: Env): LlmPort {
    return new GuardedLlmPort(adapterFor(env));
}
