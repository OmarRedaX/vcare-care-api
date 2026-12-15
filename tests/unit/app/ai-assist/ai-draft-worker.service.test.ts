import "reflect-metadata";
import type { Knex } from "knex";
import { AiDraft } from "../../../../src/app/ai-assist/entity/ai-draft.entity";
import { AiDraftKind, AiDraftStatus } from "../../../../src/app/ai-assist/enums";
import * as repo from "../../../../src/app/ai-assist/repository/ai-drafts.repo";
import { AiDraftWorkerService } from "../../../../src/app/ai-assist/service/ai-draft-worker.service";
import type { AiDraftWorkerDeps } from "../../../../src/app/ai-assist/types";
import { Consultation } from "../../../../src/app/consultations/entity/consultation.entity";
import { ConsultationStatus } from "../../../../src/app/consultations/enums";
import type { Env } from "../../../../src/lib/config/types";
import { GuardedLlmPort } from "../../../../src/lib/llm/guarded-llm.port";
import type { LlmPort, LlmRequest, LlmReservation, LlmResult } from "../../../../src/lib/llm/types";

const NOW = Date.parse("2030-01-01T23:00:00Z");
const COMPLAINT = "SYNTHETIC-COMPLAINT-4471 mild headache";
const signal = (): AbortSignal => new AbortController().signal;

const job = (changes: Partial<AiDraft> = {}): AiDraft => new AiDraft({
    id: 11, consultationId: 7, kind: AiDraftKind.ComplaintParse, status: AiDraftStatus.Pending, content: null, isRedFlag: false,
    attempts: 0, outputRejections: 0, requestedByUserId: 101, ...changes,
});
const consultation = (changes: Partial<Consultation> = {}): Consultation => new Consultation({
    id: 7, doctorUserId: 202, patientUserId: 101, status: ConsultationStatus.Booked, complaintText: COMPLAINT,
    startsAt: new Date(NOW + 86_400_000), ...changes,
});
const parse = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
    chiefComplaint: "Headache.", symptoms: [{ name: "headache", duration: null, severity: "mild" }], mentionedBackground: [], urgency: "routine", ...changes,
});
const ok = (data: unknown = parse()): LlmResult => ({ ok: true, data, model: "stub", usage: { inputTokens: 100, outputTokens: 50 } });
const failed = (code: Extract<LlmResult, { ok: false }>["code"]): LlmResult => ({ ok: false, code, model: "stub", usage: null });

function setup(options: { job?: AiDraft; result?: LlmResult; env?: Partial<Env>; port?: LlmPort; now?: () => number } = {}) {
    const events: string[] = [];
    let open = 0;
    const trx = { id: "trx" } as unknown as Knex.Transaction;
    const db = {
        transaction: jest.fn(async (callback: (conn: Knex.Transaction) => Promise<unknown>) => {
            open += 1;
            try { const value = await callback(trx); events.push("commit"); return value; } finally { open -= 1; }
        }),
    } as unknown as Knex;
    const audits: Array<{ action: string; entityId: number; metadata: Record<string, unknown> }> = [];
    const audit = { record: jest.fn((_trx: unknown, entry: { action: string; entityId: number; metadata: Record<string, unknown> }) => {
        audits.push(entry); return Promise.resolve();
    }) };
    const llm = {
        canAttempt: jest.fn(() => true),
        generateStructured: jest.fn((_request: LlmRequest) => { events.push(`call:open=${open}`); return Promise.resolve(options.result ?? ok()); }),
        release: jest.fn(),
        reserve: jest.fn((): LlmReservation | undefined => ({ generateStructured: (request) => llm.generateStructured(request), release: llm.release })),
    };
    const budget = { isSpent: jest.fn().mockResolvedValue(false), recordRequest: jest.fn().mockResolvedValue(undefined), recordOutcome: jest.fn().mockResolvedValue(undefined) };
    const consultations = {
        find: jest.fn().mockResolvedValue(consultation()), lockForUpdate: jest.fn().mockResolvedValue(consultation()),
        flagForRedFlag: jest.fn().mockResolvedValue(true),
    };
    const doctors = { isLocallySuspended: jest.fn().mockResolvedValue(false) };
    const logger = { metric: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() };
    const deps = {
        db, env: { AI_PROVIDER: "fake", ...options.env } as Env, audit, logger, llm: options.port ?? llm, budget, consultations, doctors,
        patients: { findProfile: jest.fn().mockResolvedValue(undefined) },
        history: { listEffective: jest.fn().mockResolvedValue({ records: [], hasMore: false }) },
        timing: { now: options.now ?? (() => NOW), random: () => 0.5 },
    } as unknown as AiDraftWorkerDeps;
    const mocks = {
        age: jest.spyOn(repo, "oldestPendingAgeSeconds").mockResolvedValue(0),
        claim: jest.spyOn(repo, "claimDueDrafts").mockResolvedValue([]).mockResolvedValueOnce([options.job ?? job()]),
        start: jest.spyOn(repo, "startAttempt").mockResolvedValue(true),
        release: jest.spyOn(repo, "releaseDraft").mockResolvedValue(true),
        skip: jest.spyOn(repo, "skipDraft").mockResolvedValue(true),
        fail: jest.spyOn(repo, "failAttempt").mockResolvedValue(true),
        ready: jest.spyOn(repo, "storeReadyDraft").mockResolvedValue(true),
    };
    return { service: new AiDraftWorkerService(deps), events, audits, audit, llm, budget, consultations, doctors, logger, mocks };
}

const actions = (audits: ReadonlyArray<{ action: string }>): string[] => audits.map((entry) => entry.action);

afterEach(() => { jest.restoreAllMocks(); });

describe("AiDraftWorkerService", () => {
    it("should claim nothing when AI is off", async () => {
        const { service, mocks } = setup({ env: { AI_PROVIDER: "off" } });
        await expect(service.tick(signal())).resolves.toBe("done");
        expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("should commit the send audit row first and call the provider outside any transaction", async () => {
        const { service, events, audits, mocks } = setup();
        await service.tick(signal());
        expect(events).toEqual(["commit", "call:open=0", "commit"]);
        expect(actions(audits)).toEqual(["ai_draft.input_sent", "ai_draft.generated"]);
        expect(audits[0]?.metadata).toEqual({ consultationId: 7, patientUserId: 101, kind: "complaint_parse", recordIds: "", model: "fake",
            promptVersion: "complaint-parse.v1", attempt: 1 });
        expect(mocks.ready).toHaveBeenCalledWith(11, 1, expect.objectContaining({ isRedFlag: false, model: "stub" }), expect.anything());
    });

    it("should send nothing when the audit row cannot be written, and consume the attempt", async () => {
        const { service, audit, llm, mocks } = setup();
        audit.record.mockRejectedValueOnce(new Error("audit down"));
        await expect(service.tick(signal())).resolves.toBe("incomplete");
        expect(llm.generateStructured).not.toHaveBeenCalled();
        expect(mocks.fail).toHaveBeenCalledWith(11, 0, 1, expect.objectContaining({ failureCode: "internal_error", final: false }), expect.anything());
    });

    it("should send nothing when another claim advanced the attempts before the send", async () => {
        const { service, llm, audits, mocks } = setup();
        mocks.start.mockResolvedValue(false);
        await service.tick(signal());
        expect(llm.generateStructured).not.toHaveBeenCalled();
        expect(audits).toHaveLength(0);
    });

    it.each([
        ["cancelled consultation", { status: ConsultationStatus.Cancelled }, false, job(), "consultation_closed"],
        ["completed consultation", { status: ConsultationStatus.Completed }, false, job(), "consultation_closed"],
        ["suspended doctor", {}, true, job(), "doctor_suspended"],
        ["unassigned summary requester", {}, false, job({ kind: AiDraftKind.PreConsultationSummary, requestedByUserId: 999 }), "doctor_unassigned"],
    ])("should skip before sending for a %s", async (_name, changes, suspended, claimed, failureCode) => {
        const { service, consultations, doctors, llm, audits, mocks } = setup({ job: claimed });
        consultations.find.mockResolvedValue(consultation(changes));
        doctors.isLocallySuspended.mockResolvedValue(suspended);
        await service.tick(signal());
        expect(mocks.skip).toHaveBeenCalledWith(11, 0, failureCode, expect.anything());
        expect(actions(audits)).toEqual(["ai_draft.skipped"]);
        expect(llm.generateStructured).not.toHaveBeenCalled();
    });

    it("should fail a job that already used three attempts without sending", async () => {
        const { service, llm, audits, mocks } = setup({ job: job({ attempts: 3 }) });
        await service.tick(signal());
        expect(mocks.fail).toHaveBeenCalledWith(11, 3, 3, expect.objectContaining({ failureCode: "attempts_exhausted", final: true }), expect.anything());
        expect(actions(audits)).toEqual(["ai_draft.failed"]);
        expect(llm.generateStructured).not.toHaveBeenCalled();
    });

    it("should release without an attempt for 30 seconds when the breaker is open", async () => {
        const { service, llm, audits, mocks } = setup();
        llm.canAttempt.mockReturnValue(false);
        await service.tick(signal());
        expect(mocks.release).toHaveBeenCalledWith(11, 0, 0, 30_000, expect.anything());
        expect(audits).toHaveLength(0);
    });

    it("should wait for the next UTC day plus jitter when the budget is spent", async () => {
        const { service, budget, llm, mocks } = setup();
        budget.isSpent.mockResolvedValue(true);
        await service.tick(signal());
        expect(mocks.release).toHaveBeenCalledWith(11, 0, 0, 3_600_000 + 150_000, expect.anything());
        expect(llm.generateStructured).not.toHaveBeenCalled();
    });

    it("should keep the booking red flag and store emergency when the model answers routine", async () => {
        const { service, consultations, mocks } = setup({ job: job({ isRedFlag: true }) });
        await service.tick(signal());
        expect(mocks.ready).toHaveBeenCalledWith(11, 1, expect.objectContaining({ isRedFlag: true, content: expect.objectContaining({ urgency: "emergency" }) as unknown }),
            expect.anything());
        expect(consultations.flagForRedFlag).not.toHaveBeenCalled();
    });

    it("should flag the consultation once, consultation row locked first, when only the model says emergency", async () => {
        const { service, consultations, audits, mocks } = setup({ result: ok(parse({ urgency: "emergency" })) });
        await service.tick(signal());
        expect(consultations.lockForUpdate.mock.invocationCallOrder[0]).toBeLessThan(mocks.ready.mock.invocationCallOrder[0] ?? 0);
        expect(actions(audits)).toEqual(["ai_draft.input_sent", "ai_draft.generated", "consultation.urgent_followup_flagged"]);
        expect(audits[2]).toMatchObject({ entityId: 7, metadata: { source: "model", draftId: 11 } });
    });

    it("should write no flag audit when the consultation is already flagged", async () => {
        const { service, consultations, audits } = setup({ result: ok(parse({ urgency: "emergency" })) });
        consultations.flagForRedFlag.mockResolvedValue(false);
        await service.tick(signal());
        expect(actions(audits)).toEqual(["ai_draft.input_sent", "ai_draft.generated"]);
    });

    it.each(["timeout", "connection", "rate_limited", "provider_error", "auth", "bad_request"] as const)(
        "should retry after %s with backoff and fail at the third attempt", async (code) => {
            const first = setup({ result: failed(code) });
            await first.service.tick(signal());
            expect(first.mocks.fail).toHaveBeenCalledWith(11, 1, 1, expect.objectContaining({ failureCode: code, final: false, retryDelayMs: 30_000, outputRejections: 0 }),
                expect.anything());
            jest.restoreAllMocks();
            const last = setup({ job: job({ attempts: 2 }), result: failed(code) });
            await last.service.tick(signal());
            expect(last.mocks.fail).toHaveBeenCalledWith(11, 3, 3, expect.objectContaining({ failureCode: code, final: true }), expect.anything());
            expect(actions(last.audits)).toEqual(["ai_draft.input_sent", "ai_draft.failed"]);
        });

    it.each(["refusal", "truncated", "content_filter", "incomplete", "invalid_output"] as const)(
        "should count %s as an output rejection and fail on the second", async (code) => {
            const first = setup({ result: failed(code) });
            await first.service.tick(signal());
            expect(first.mocks.fail).toHaveBeenCalledWith(11, 1, 1, expect.objectContaining({ outputRejections: 1, final: false }), expect.anything());
            jest.restoreAllMocks();
            const second = setup({ job: job({ attempts: 1, outputRejections: 1 }), result: failed(code) });
            await second.service.tick(signal());
            expect(second.mocks.fail).toHaveBeenCalledWith(11, 2, 2, expect.objectContaining({ outputRejections: 2, final: true }), expect.anything());
        });

    it.each([
        ["an extra property", parse({ note: "x" })],
        ["an unknown enum", parse({ urgency: "critical" })],
        ["a link", parse({ chiefComplaint: "See https://example.test now." })],
        ["a markdown image", parse({ mentionedBackground: ["![x](y)"] })],
        ["a script tag", parse({ chiefComplaint: "<script>x</script>" })],
        ["an email address", parse({ mentionedBackground: ["write to a@example.test"] })],
        ["a phone number", parse({ chiefComplaint: "Call 0100 123 4567." })],
        ["a null symptom", parse({ symptoms: [null] })],
        ["an extra symptom member", parse({ symptoms: [{ name: "a", duration: null, severity: "mild", advice: "rest" }] })],
        ["a missing duration", parse({ symptoms: [{ name: "a", severity: "mild" }] })],
        ["a non-object", "routine"],
    ])("should not store an answer with %s", async (_name, data) => {
        const { service, mocks } = setup({ result: ok(data) });
        await service.tick(signal());
        expect(mocks.ready).not.toHaveBeenCalled();
        expect(mocks.fail).toHaveBeenCalledWith(11, 1, 1, expect.objectContaining({ failureCode: "invalid_output", outputRejections: 1 }), expect.anything());
    });

    it("should reject a summary that names a visit which was not sent", async () => {
        const summary = { overview: "Synthetic.", currentComplaint: "Synthetic.", history: [{ visit: 1, points: ["a"] }], openPoints: [] };
        const { service, mocks } = setup({ job: job({ kind: AiDraftKind.PreConsultationSummary, requestedByUserId: 202 }), result: ok(summary) });
        await service.tick(signal());
        expect(mocks.ready).not.toHaveBeenCalled();
    });

    it("should write nothing after an aborted call", async () => {
        const { service, mocks, budget, audits } = setup({ result: failed("aborted") });
        await service.tick(signal());
        expect(mocks.fail).not.toHaveBeenCalled();
        expect(mocks.ready).not.toHaveBeenCalled();
        expect(mocks.release).not.toHaveBeenCalled();
        expect(budget.recordOutcome).not.toHaveBeenCalled();
        expect(actions(audits)).toEqual(["ai_draft.input_sent"]);
    });

    it("should release the job without an attempt, audit row or usage count when no slot can be reserved", async () => {
        const { service, llm, budget, audits, mocks } = setup();
        llm.reserve.mockReturnValue(undefined);
        await service.tick(signal());
        expect(mocks.release).toHaveBeenCalledWith(11, 0, 0, 30_000, expect.anything());
        expect(mocks.start).not.toHaveBeenCalled();
        expect(budget.recordRequest).not.toHaveBeenCalled();
        expect(audits).toHaveLength(0);
    });

    it("should reserve the slot before the send audit row is written", async () => {
        const { service, llm, audit } = setup();
        await service.tick(signal());
        expect(llm.reserve.mock.invocationCallOrder[0]).toBeLessThan(audit.record.mock.invocationCallOrder[0] ?? 0);
        expect(llm.release).not.toHaveBeenCalled();
    });

    it.each(["the audit row fails", "another claim advanced the attempts"])("should release the reservation when %s", async (cause) => {
        const { service, llm, audit, mocks } = setup();
        if (cause === "the audit row fails") audit.record.mockRejectedValueOnce(new Error("audit down"));
        else mocks.start.mockResolvedValue(false);
        await service.tick(signal());
        expect(llm.release).toHaveBeenCalledTimes(1);
        expect(llm.generateStructured).not.toHaveBeenCalled();
    });

    it("should write exactly one input_sent row for five due jobs on a half-open breaker", async () => {
        let now = 0;
        const answers: Array<(result: LlmResult) => void> = [];
        let respond = (): Promise<LlmResult> => Promise.resolve(failed("timeout"));
        const port = new GuardedLlmPort({ canAttempt: () => true, generateStructured: () => respond() }, { now: () => now });
        for (let index = 0; index < 5; index += 1) await port.generateStructured({} as LlmRequest);
        now = 30_000;
        respond = () => new Promise((resolve) => { answers.push(resolve); });
        const { service, audits, budget, mocks } = setup({ port });
        mocks.claim.mockReset().mockResolvedValue([]).mockResolvedValueOnce([11, 12, 13, 14, 15].map((id) => job({ id })));

        const ticking = service.tick(signal());
        while (mocks.release.mock.calls.length < 4 || answers.length < 1) await new Promise((resolve) => { setImmediate(resolve); });
        answers[0]?.(ok());
        await ticking;

        expect(actions(audits).filter((action) => action === "ai_draft.input_sent")).toHaveLength(1);
        expect(budget.recordRequest).toHaveBeenCalledTimes(1);
        expect(mocks.start).toHaveBeenCalledTimes(1);
        expect(mocks.release.mock.calls.every((call) => call[1] === 0 && call[2] === 0)).toBe(true);
    });

    it("should discard a result whose draft another attempt advanced, without a generated or flag audit", async () => {
        const { service, consultations, audits, mocks } = setup({ result: ok(parse({ urgency: "emergency" })) });
        mocks.ready.mockResolvedValue(false);
        await service.tick(signal());
        expect(actions(audits)).toEqual(["ai_draft.input_sent"]);
        expect(consultations.flagForRedFlag).not.toHaveBeenCalled();
    });

    it.each(["consultation lookup", "budget check", "doctor lookup"])("should consume an attempt and send nothing when the %s fails", async (source) => {
        const { service, consultations, budget, doctors, llm, mocks } = setup({ job: job({ attempts: 2 }) });
        const down = new Error("db down");
        if (source === "consultation lookup") consultations.find.mockRejectedValue(down);
        if (source === "budget check") budget.isSpent.mockRejectedValue(down);
        if (source === "doctor lookup") doctors.isLocallySuspended.mockRejectedValue(down);
        await expect(service.tick(signal())).resolves.toBe("incomplete");
        expect(llm.generateStructured).not.toHaveBeenCalled();
        expect(mocks.fail).toHaveBeenCalledWith(11, 2, 3, expect.objectContaining({ failureCode: "internal_error", final: true }), expect.anything());
    });

    it("should consume the attempt it sent when the port throws", async () => {
        const { service, llm, mocks } = setup();
        llm.generateStructured.mockRejectedValue(new Error("unexpected"));
        await expect(service.tick(signal())).resolves.toBe("incomplete");
        expect(mocks.fail).toHaveBeenCalledWith(11, 1, 1, expect.objectContaining({ failureCode: "internal_error", final: false }), expect.anything());
    });

    it("should finish the other jobs of the batch when one of them fails", async () => {
        const { service, consultations, mocks } = setup();
        mocks.claim.mockReset().mockResolvedValue([]).mockResolvedValueOnce([job(), job({ id: 12, consultationId: 8 })]);
        consultations.find.mockImplementation((id: number) => (id === 7 ? Promise.reject(new Error("db down")) : Promise.resolve(consultation({ id }))));
        await expect(service.tick(signal())).resolves.toBe("incomplete");
        expect(mocks.ready).toHaveBeenCalledTimes(1);
        expect(mocks.ready).toHaveBeenCalledWith(12, 1, expect.anything(), expect.anything());
    });

    it("should claim nothing once the loop is stopping", async () => {
        const stopping = new AbortController();
        stopping.abort();
        const { service, mocks } = setup();
        await expect(service.tick(stopping.signal)).resolves.toBe("done");
        expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("should neither count an attempt nor send when the loop stops while the inputs are read", async () => {
        const stopping = new AbortController();
        const { service, llm, audits, mocks } = setup();
        mocks.claim.mockReset().mockImplementation(() => { stopping.abort(); return Promise.resolve([job()]); });
        await service.tick(stopping.signal);
        expect(mocks.start).not.toHaveBeenCalled();
        expect(llm.generateStructured).not.toHaveBeenCalled();
        expect(audits).toHaveLength(0);
    });

    describe("refilling free slots", () => {
        const slow = () => {
            const answers: Array<(result: LlmResult) => void> = [];
            const built = setup();
            built.llm.generateStructured.mockImplementationOnce(() => new Promise<LlmResult>((resolve) => { answers.push(resolve); }));
            return { ...built, answers };
        };
        const spin = async (done: () => boolean): Promise<void> => {
            while (!done()) await new Promise((resolve) => { setImmediate(resolve); });
        };

        it("should claim a due job into a free slot while another is still in flight", async () => {
            const { service, mocks, answers } = slow();
            mocks.claim.mockReset().mockResolvedValue([])
                .mockResolvedValueOnce([job(), job({ id: 12 })]).mockResolvedValueOnce([job({ id: 13 })]);
            const ticking = service.tick(signal());
            await spin(() => mocks.ready.mock.calls.some((call) => call[0] === 13));
            expect(mocks.ready.mock.calls.some((call) => call[0] === 11)).toBe(false);
            expect(mocks.claim.mock.calls[1]?.[0]).toBe(4);
            answers[0]?.(ok());
            await expect(ticking).resolves.toBe("done");
            expect(mocks.ready).toHaveBeenCalledTimes(3);
        });

        it.each(["the breaker is not available", "the refill window has passed", "the loop is stopping"])("should stop refilling when %s", async (cause) => {
            let now = NOW;
            const stopping = new AbortController();
            const answers: Array<(result: LlmResult) => void> = [];
            const built = setup({ now: () => now });
            built.llm.generateStructured.mockImplementation(() => new Promise<LlmResult>((resolve) => { answers.push(resolve); }));
            built.mocks.claim.mockReset().mockResolvedValue([]).mockResolvedValueOnce([job(), job({ id: 12 })]);
            const ticking = built.service.tick(stopping.signal);
            await spin(() => answers.length === 2);
            // Set while both jobs are in flight; then one finishes and wakes the loop with a free slot and a job still running.
            if (cause === "the breaker is not available") built.llm.canAttempt.mockReturnValue(false);
            if (cause === "the refill window has passed") now = NOW + 30_000;
            if (cause === "the loop is stopping") stopping.abort();
            answers[0]?.(ok());
            await spin(() => built.mocks.ready.mock.calls.length === 1);
            await new Promise((resolve) => { setImmediate(resolve); });
            expect(built.mocks.claim).toHaveBeenCalledTimes(1);
            answers[1]?.(ok());
            await ticking;
            expect(built.mocks.claim).toHaveBeenCalledTimes(1);
        });

        it("should await the jobs in flight and report incomplete when a refill claim fails", async () => {
            const { service, mocks, answers, logger } = slow();
            mocks.claim.mockReset().mockResolvedValueOnce([job(), job({ id: 12 })]).mockRejectedValue(new Error("db down"));
            const ticking = service.tick(signal());
            await spin(() => logger.error.mock.calls.length === 1);
            answers[0]?.(ok());
            await expect(ticking).resolves.toBe("incomplete");
            expect(mocks.ready).toHaveBeenCalledTimes(2);
        });
    });

    describe("a rejected parse that says emergency", () => {
        const rejected = ok(parse({ urgency: "emergency", chiefComplaint: "Call 0100 123 4567." }));

        it("should mark the draft, flag the consultation and audit once, storing no answer text", async () => {
            const { service, consultations, audits, mocks } = setup({ result: rejected });
            await service.tick(signal());
            expect(mocks.ready).not.toHaveBeenCalled();
            expect(mocks.fail).toHaveBeenCalledWith(11, 1, 1, expect.objectContaining({ failureCode: "invalid_output", isRedFlag: true, final: false }),
                expect.anything());
            expect(consultations.lockForUpdate.mock.invocationCallOrder[0]).toBeLessThan(mocks.fail.mock.invocationCallOrder[0] ?? 0);
            expect(actions(audits)).toEqual(["ai_draft.input_sent", "consultation.urgent_followup_flagged"]);
            expect(audits[1]).toMatchObject({ entityId: 7, metadata: { source: "model", draftId: 11 } });
            expect(JSON.stringify([audits, mocks.fail.mock.calls.map((call) => call[3])])).not.toContain("0100");
        });

        it("should audit the failure and the flag when the rejection is the final one", async () => {
            const { service, audits } = setup({ job: job({ attempts: 1, outputRejections: 1 }), result: rejected });
            await service.tick(signal());
            expect(actions(audits)).toEqual(["ai_draft.input_sent", "ai_draft.failed", "consultation.urgent_followup_flagged"]);
        });

        it.each([
            ["already flagged at booking", job({ isRedFlag: true }), rejected],
            ["for another urgency", job(), ok(parse({ urgency: "Emergency" }))],
            ["for a summary", job({ kind: AiDraftKind.PreConsultationSummary, requestedByUserId: 202 }), ok({ urgency: "emergency" })],
            ["without an answer", job(), failed("refusal")],
        ])("should not flag %s", async (_name, claimed, result) => {
            const { service, consultations, mocks } = setup({ job: claimed, result });
            await service.tick(signal());
            expect(consultations.flagForRedFlag).not.toHaveBeenCalled();
            expect(mocks.fail.mock.calls[0]?.[3]).not.toHaveProperty("isRedFlag");
        });
    });

    it("should never log the complaint or the answer", async () => {
        const { service, logger } = setup({ result: ok(parse({ chiefComplaint: "SYNTHETIC-ANSWER-9914 https://x.test" })) });
        await service.tick(signal());
        const logged = JSON.stringify([logger.metric.mock.calls, logger.warn.mock.calls, logger.error.mock.calls, logger.info.mock.calls]);
        expect(logged).not.toContain("SYNTHETIC-COMPLAINT");
        expect(logged).not.toContain("SYNTHETIC-ANSWER");
    });
});
