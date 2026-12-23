/** The LLM port (ai-assist spec 3.7, ADR 0033). No provider type leaves `lib/llm`. */

export interface LlmRequest {
    /** A constant: user and doctor text never goes here. */
    instructions: string;
    /** `JSON.stringify` of a data object; the only place user or doctor text appears. */
    input: string;
    schemaName: string;
    schema: Readonly<Record<string, unknown>>;
    maxOutputTokens: number;
    reasoningEffort: "none" | "low";
    timeoutMs: number;
    signal?: AbortSignal;
}

export interface LlmUsage {
    inputTokens: number;
    outputTokens: number;
}

export type LlmFailureCode =
    | "disabled" | "busy" | "circuit_open" | "timeout" | "aborted" | "connection" | "rate_limited" | "provider_error" | "auth" | "bad_request"
    | "refusal" | "truncated" | "content_filter" | "incomplete" | "invalid_output";

export type LlmResult =
    | { ok: true; data: unknown; model: string; usage: LlmUsage | null }
    | { ok: false; code: LlmFailureCode; model: string | null; usage: LlmUsage | null };

/** What a provider adapter implements. */
export interface LlmAdapter {
    /** Read-only: whether a call could go out at all. */
    canAttempt(): boolean;
    /** Never throws for a provider outcome. */
    generateStructured(request: LlmRequest): Promise<LlmResult>;
}

/** A call slot (and, after a cooldown, the half-open probe) held for one call. */
export interface LlmReservation {
    /** The one call of this reservation; never answers `busy` or `circuit_open`. */
    generateStructured(request: LlmRequest): Promise<LlmResult>;
    /** Hands the unused slot and probe back; does nothing once the call started. */
    release(): void;
}

/** The guarded port the application uses. */
export interface LlmPort extends LlmAdapter {
    /**
     * Takes the slot and the probe now, for a caller that commits something before it sends; `undefined` when either is
     * unavailable. Every reservation ends with its call or with `release()`.
     */
    reserve(): LlmReservation | undefined;
}

export interface OpenAiAdapterOptions {
    apiKey: string;
    model: string;
    /** Tests only. */
    fetch?: typeof globalThis.fetch;
}

export interface GuardedLlmPortOptions {
    maxInFlight?: number;
    failureThreshold?: number;
    openMs?: number;
    now?: () => number;
}
