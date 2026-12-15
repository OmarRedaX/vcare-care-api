import { createLlmPort } from "../../../../src/lib/llm/create-llm-port";
import { GuardedLlmPort } from "../../../../src/lib/llm/guarded-llm.port";
import type { LlmAdapter, LlmFailureCode, LlmRequest, LlmResult } from "../../../../src/lib/llm/types";
import type { Env } from "../../../../src/lib/config/types";

const request: LlmRequest = { instructions: "i", input: "{}", schemaName: "complaint_triage", schema: {}, maxOutputTokens: 1, reasoningEffort: "none", timeoutMs: 10 };
const ok: LlmResult = { ok: true, data: {}, model: "stub", usage: null };
const failure = (code: LlmFailureCode): LlmResult => ({ ok: false, code, model: null, usage: null });

function setup(result: LlmResult = ok) {
    const clock = { t: 0 };
    const generate = jest.fn((): Promise<LlmResult> => Promise.resolve(result));
    const inner: LlmAdapter = { canAttempt: () => true, generateStructured: generate };
    return { clock, generate, port: new GuardedLlmPort(inner, { now: () => clock.t }) };
}

describe("lib/llm guarded port", () => {
    it("should answer busy on the 11th call in flight and free the slot afterwards", async () => {
        const resolvers: Array<(value: LlmResult) => void> = [];
        const inner: LlmAdapter = { canAttempt: () => true, generateStructured: () => new Promise((resolve) => { resolvers.push(resolve); }) };
        const port = new GuardedLlmPort(inner);
        const running = Array.from({ length: 10 }, () => port.generateStructured(request));
        expect(port.canAttempt()).toBe(false);
        expect(await port.generateStructured(request)).toMatchObject({ ok: false, code: "busy" });
        for (const resolve of resolvers) resolve(ok);
        await Promise.all(running);
        expect(port.canAttempt()).toBe(true);
    });

    it.each(["timeout", "connection", "rate_limited", "provider_error", "auth", "bad_request"] as const)(
        "should open after 5 consecutive %s results and admit one probe after 30 s", async (code) => {
            const { port, generate, clock } = setup(failure(code));
            for (let index = 0; index < 5; index += 1) await port.generateStructured(request);
            expect(port.canAttempt()).toBe(false);
            expect(await port.generateStructured(request)).toMatchObject({ code: "circuit_open" });
            expect(generate).toHaveBeenCalledTimes(5);
            clock.t = 30_000;
            // The read-only pre-check does not use the probe up.
            expect(port.canAttempt()).toBe(true);
            expect(port.canAttempt()).toBe(true);
            generate.mockResolvedValueOnce(ok);
            expect(await port.generateStructured(request)).toMatchObject({ ok: true });
            expect(port.canAttempt()).toBe(true);
        });

    it.each(["refusal", "truncated", "content_filter", "incomplete", "invalid_output", "aborted"] as const)(
        "should not open on %s results", async (code) => {
            const { port } = setup(failure(code));
            for (let index = 0; index < 8; index += 1) await port.generateStructured(request);
            expect(port.canAttempt()).toBe(true);
        });

    it("should send nothing and refuse the pre-check when AI is off", async () => {
        const port = createLlmPort({ AI_PROVIDER: "off" } as Env);
        expect(port.canAttempt()).toBe(false);
        expect(await port.generateStructured(request)).toMatchObject({ ok: false, code: "disabled" });
    });

    it("should refuse the fake adapter in production and answer schema-shaped synthetic content elsewhere", async () => {
        expect(() => createLlmPort({ AI_PROVIDER: "fake", NODE_ENV: "production" } as Env)).toThrow("llm_fake_refused_in_production");
        const result = await createLlmPort({ AI_PROVIDER: "fake", NODE_ENV: "test" } as Env).generateStructured(request);
        expect(result).toEqual({ ok: true, data: { urgency: "routine", specialtySlug: "_none" }, model: "fake", usage: { inputTokens: 100, outputTokens: 50 } });
    });
});

describe("lib/llm guarded port half-open probe", () => {
    async function opened() {
        const built = setup(failure("timeout"));
        for (let index = 0; index < 5; index += 1) await built.port.generateStructured(request);
        built.clock.t = 30_000;
        return built;
    }

    it("should admit exactly one probe while it is in flight", async () => {
        const { port, generate } = await opened();
        let finish: (value: LlmResult) => void = () => undefined;
        generate.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
        const probe = port.generateStructured(request);
        expect(port.canAttempt()).toBe(false);
        expect(await port.generateStructured(request)).toMatchObject({ code: "circuit_open" });
        expect(generate).toHaveBeenCalledTimes(6);
        finish(ok);
        expect(await probe).toMatchObject({ ok: true });
        expect(port.canAttempt()).toBe(true);
    });

    it("should open again for another 30 s when the probe fails", async () => {
        const { port, generate, clock } = await opened();
        expect(await port.generateStructured(request)).toMatchObject({ code: "timeout" });
        clock.t = 59_999;
        expect(port.canAttempt()).toBe(false);
        expect(await port.generateStructured(request)).toMatchObject({ code: "circuit_open" });
        expect(generate).toHaveBeenCalledTimes(6);
        clock.t = 60_000;
        expect(port.canAttempt()).toBe(true);
    });
});

describe("lib/llm guarded port reservation", () => {
    async function opened() {
        const built = setup(failure("timeout"));
        for (let index = 0; index < 5; index += 1) await built.port.generateStructured(request);
        built.clock.t = 30_000;
        built.generate.mockResolvedValue(ok);
        return built;
    }

    it("should hold the half-open probe for one caller from the moment it reserves", async () => {
        const { port, generate } = await opened();
        const reservation = port.reserve();
        expect(reservation).toBeDefined();
        expect(port.reserve()).toBeUndefined();
        expect(port.canAttempt()).toBe(false);
        expect(await port.generateStructured(request)).toMatchObject({ code: "circuit_open" });
        expect(generate).toHaveBeenCalledTimes(5);
        expect(await reservation?.generateStructured(request)).toMatchObject({ ok: true });
        expect(port.canAttempt()).toBe(true);
    });

    it("should hand an unused probe back so the next caller takes it at once", async () => {
        const { port } = await opened();
        const first = port.reserve();
        first?.release();
        first?.release();
        const second = port.reserve();
        expect(second).toBeDefined();
        expect(await second?.generateStructured(request)).toMatchObject({ ok: true });
    });

    it("should free the slot of a released reservation and make one call per reservation", async () => {
        const port = new GuardedLlmPort({ canAttempt: () => true, generateStructured: () => Promise.resolve(ok) }, { maxInFlight: 1 });
        const held = port.reserve();
        expect(port.reserve()).toBeUndefined();
        expect(await port.generateStructured(request)).toMatchObject({ code: "busy" });
        held?.release();
        const used = port.reserve();
        await used?.generateStructured(request);
        await expect(used?.generateStructured(request)).rejects.toThrow("llm_reservation_spent");
        used?.release();
        expect(port.canAttempt()).toBe(true);
    });

    it("should reserve nothing when AI is off", () => {
        expect(createLlmPort({ AI_PROVIDER: "off" } as Env).reserve()).toBeUndefined();
    });
});
