import OpenAI, {
    APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError, AuthenticationError, BadRequestError, ConflictError, NotFoundError,
    PermissionDeniedError, RateLimitError, UnprocessableEntityError,
} from "openai";
import { logger } from "../logger/logger";
import { LLM_ERROR_CODE_LOG_LENGTH, OPENAI_API_BASE_URL } from "./constants";
import type { LlmFailureCode, LlmAdapter, LlmRequest, LlmResult, LlmUsage, OpenAiAdapterOptions } from "./types";

function usageOf(response: OpenAI.Responses.Response): LlmUsage | null {
    const input = response.usage?.input_tokens;
    const output = response.usage?.output_tokens;
    return typeof input === "number" && typeof output === "number" ? { inputTokens: input, outputTokens: output } : null;
}

function hasRefusal(response: OpenAI.Responses.Response): boolean {
    return (response.output ?? []).some((item) => item.type === "message" && item.content.some((part) => part.type === "refusal"));
}

/** The outcome table of the spec for a response that arrived. */
function resultOf(response: OpenAI.Responses.Response, configuredModel: string): LlmResult {
    const model = typeof response.model === "string" ? response.model : configuredModel;
    const usage = usageOf(response);
    const failed = (code: LlmFailureCode): LlmResult => ({ ok: false, code, model, usage });
    if (response.status === "completed") {
        if (hasRefusal(response)) return failed("refusal");
        try {
            return { ok: true, data: JSON.parse(response.output_text) as unknown, model, usage };
        } catch {
            return failed("invalid_output");
        }
    }
    if (response.status === "incomplete") {
        const reason = response.incomplete_details?.reason;
        if (reason === "max_output_tokens") return failed("truncated");
        return failed(reason === "content_filter" ? "content_filter" : "incomplete");
    }
    return failed("provider_error");
}

/** Error classes to failure codes; the timeout class is a subclass of the connection class and is tested first. */
function failureCodeOf(error: unknown): LlmFailureCode {
    if (error instanceof APIConnectionTimeoutError) return "timeout";
    if (error instanceof APIConnectionError) return "connection";
    if (error instanceof RateLimitError) return "rate_limited";
    if (error instanceof AuthenticationError || error instanceof PermissionDeniedError) return "auth";
    if (error instanceof BadRequestError || error instanceof NotFoundError || error instanceof ConflictError || error instanceof UnprocessableEntityError) {
        return "bad_request";
    }
    return "provider_error";
}

/** Class name, HTTP status, provider code and request id only: the error object and its message can echo the input. */
function logFailure(failureCode: LlmFailureCode, error: unknown): void {
    const api = error instanceof APIError ? error : undefined;
    logger.warn("llm_request_failed", {
        failureCode,
        errorName: error instanceof Error ? error.constructor.name : "NonError",
        status: api?.status,
        code: typeof api?.code === "string" ? api.code.slice(0, LLM_ERROR_CODE_LOG_LENGTH) : undefined,
        providerRequestId: api?.requestID ?? undefined,
    });
}

/**
 * OpenAI Responses API with structured output (ADR 0033). The only importer of `openai`. No retries (the worker owns them), no
 * SDK logging, `store: false`, a fixed base URL, and no organisation, project or admin key from the environment. Its own
 * deadline aborts the request, so a slow body cannot outlive `timeoutMs`.
 */
export class OpenAiLlmAdapter implements LlmAdapter {
    private readonly client: OpenAI;
    private readonly model: string;

    constructor(options: OpenAiAdapterOptions) {
        this.model = options.model;
        this.client = new OpenAI({
            apiKey: options.apiKey, baseURL: OPENAI_API_BASE_URL, organization: null, project: null, adminAPIKey: null, webhookSecret: null,
            maxRetries: 0, logLevel: "off", ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        });
    }

    canAttempt(): boolean {
        return true;
    }

    async generateStructured(request: LlmRequest): Promise<LlmResult> {
        const failed = (code: LlmFailureCode): LlmResult => ({ ok: false, code, model: this.model, usage: null });
        if (request.signal?.aborted === true) return failed("aborted");
        const controller = new AbortController();
        let timedOut = false;
        let callerAborted = false;
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, request.timeoutMs);
        const onCallerAbort = (): void => { callerAborted = true; controller.abort(); };
        request.signal?.addEventListener("abort", onCallerAbort, { once: true });
        try {
            const response = await this.client.responses.create({
                model: this.model, instructions: request.instructions, input: request.input, max_output_tokens: request.maxOutputTokens,
                reasoning: { effort: request.reasoningEffort },
                text: { format: { type: "json_schema", name: request.schemaName, schema: { ...request.schema }, strict: true } },
                store: false,
            }, { signal: controller.signal, timeout: request.timeoutMs });
            return resultOf(response, this.model);
        } catch (error) {
            // Our deadline wins over whatever class the SDK raised for the abort it caused.
            const code = timedOut ? "timeout" : callerAborted || error instanceof APIUserAbortError ? "aborted" : failureCodeOf(error);
            logFailure(code, error);
            return failed(code);
        } finally {
            clearTimeout(timer);
            request.signal?.removeEventListener("abort", onCallerAbort);
        }
    }
}
