import { OpenAiLlmAdapter } from "../../../../src/lib/llm/openai.adapter";
import type { LlmRequest } from "../../../../src/lib/llm/types";
import { captureLogs, expectNoSensitiveStrings } from "../../../helpers/log-capture";

const SECRET_INPUT = "SYNTHETIC-COMPLAINT-7731";
const request = (changes: Partial<LlmRequest> = {}): LlmRequest => ({
    instructions: "synthetic instructions", input: JSON.stringify({ complaint: SECRET_INPUT }), schemaName: "complaint_triage",
    schema: { type: "object" }, maxOutputTokens: 500, reasoningEffort: "none", timeoutMs: 1_000, ...changes,
});

const message = (part: Record<string, unknown>): Record<string, unknown> => ({ type: "message", role: "assistant", content: [part] });
const body = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "resp_synthetic", object: "response", status: "completed", model: "synthetic-model-snapshot",
    output: [message({ type: "output_text", text: "{\"a\":1}", annotations: [] })], usage: { input_tokens: 10, output_tokens: 5 }, ...changes,
});
const json = (payload: unknown, status = 200): Response => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", "x-request-id": "req_synthetic" } });

function adapterWith(fetch: typeof globalThis.fetch): OpenAiLlmAdapter {
    return new OpenAiLlmAdapter({ apiKey: "synthetic-key", model: "synthetic-model", fetch });
}
const respond = (payload: unknown, status = 200): jest.Mock => jest.fn(() => Promise.resolve(json(payload, status)));

/** A fetch that never answers until its signal aborts. */
const hanging: typeof globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => { reject(new DOMException("aborted", "AbortError")); });
});

describe("lib/llm openai adapter", () => {
    afterEach(() => { delete process.env.OPENAI_ORG_ID; delete process.env.OPENAI_PROJECT_ID; });

    it("should send store false, a strict schema, the cap and effort to the fixed base URL and ignore organisation variables", async () => {
        process.env.OPENAI_ORG_ID = "SYNTHETIC-ORG";
        process.env.OPENAI_PROJECT_ID = "SYNTHETIC-PROJECT";
        const fetch = respond(body());
        const result = await adapterWith(fetch).generateStructured(request());
        expect(result).toEqual({ ok: true, data: { a: 1 }, model: "synthetic-model-snapshot", usage: { inputTokens: 10, outputTokens: 5 } });
        const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
        expect(String(url)).toBe("https://api.openai.com/v1/responses");
        const sent = JSON.parse(init.body as string) as Record<string, unknown>;
        expect(sent).toEqual({
            model: "synthetic-model", instructions: "synthetic instructions", input: request().input, max_output_tokens: 500,
            reasoning: { effort: "none" }, store: false,
            text: { format: { type: "json_schema", name: "complaint_triage", schema: { type: "object" }, strict: true } },
        });
        const headers = new Headers(init.headers);
        expect(headers.get("openai-organization")).toBeNull();
        expect(headers.get("openai-project")).toBeNull();
    });

    it.each([
        ["a refusal", body({ output: [message({ type: "refusal", refusal: "no" })] }), "refusal"],
        ["text that is not JSON", body({ output: [message({ type: "output_text", text: "not json", annotations: [] })] }), "invalid_output"],
        ["no output text", body({ output: [] }), "invalid_output"],
        ["the output cap", body({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }), "truncated"],
        ["the content filter", body({ status: "incomplete", incomplete_details: { reason: "content_filter" } }), "content_filter"],
        ["another incomplete reason", body({ status: "incomplete", incomplete_details: { reason: "max_messages" } }), "incomplete"],
        ["a missing incomplete reason", body({ status: "incomplete", incomplete_details: null }), "incomplete"],
        ["a failed status", body({ status: "failed" }), "provider_error"],
        ["a missing status", body({ status: undefined }), "provider_error"],
    ])("should report %s", async (_case, payload, code) => {
        expect(await adapterWith(respond(payload)).generateStructured(request())).toMatchObject({ ok: false, code, usage: { inputTokens: 10, outputTokens: 5 } });
    });

    it.each([[400, "bad_request"], [401, "auth"], [403, "auth"], [404, "bad_request"], [409, "bad_request"], [422, "bad_request"], [429, "rate_limited"], [500, "provider_error"], [503, "provider_error"]])(
        "should map HTTP %d to %s without retrying and without logging the echoed input", async (status, code) => {
            const logs = captureLogs();
            const fetch = respond({ error: { message: `rejected input: ${SECRET_INPUT}`, code: "synthetic_code" } }, status);
            try {
                expect(await adapterWith(fetch).generateStructured(request())).toEqual({ ok: false, code, model: "synthetic-model", usage: null });
            } finally {
                logs.restore();
            }
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(logs.lines()).toContainEqual(expect.objectContaining({ message: "llm_request_failed", failureCode: code, status, code: "synthetic_code", providerRequestId: "req_synthetic" }));
            expectNoSensitiveStrings(logs, [SECRET_INPUT, "synthetic-key"]);
        });

    it("should report a connection failure", async () => {
        const fetch = jest.fn(() => Promise.reject(new TypeError("fetch failed")));
        expect(await adapterWith(fetch).generateStructured(request())).toMatchObject({ ok: false, code: "connection" });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("should report a timeout when no response arrives in time", async () => {
        expect(await adapterWith(hanging).generateStructured(request({ timeoutMs: 30 }))).toMatchObject({ ok: false, code: "timeout" });
    });

    it("should report a timeout when the body is slower than the deadline", async () => {
        const slow = jest.fn(() => Promise.resolve(new Response(new ReadableStream({ start() { /* never closes */ } }), { headers: { "content-type": "application/json" } })));
        expect(await adapterWith(slow).generateStructured(request({ timeoutMs: 30 }))).toMatchObject({ ok: false, code: "timeout" });
    });

    it("should report aborted when the caller's signal fires, before or during the call", async () => {
        const controller = new AbortController();
        const pending = adapterWith(hanging).generateStructured(request({ signal: controller.signal }));
        setTimeout(() => { controller.abort(); }, 10);
        expect(await pending).toMatchObject({ ok: false, code: "aborted" });
        const fetch = respond(body());
        expect(await adapterWith(fetch).generateStructured(request({ signal: controller.signal }))).toMatchObject({ ok: false, code: "aborted" });
        expect(fetch).not.toHaveBeenCalled();
    });
});
