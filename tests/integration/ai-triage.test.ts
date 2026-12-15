import { randomUUID } from "node:crypto";
import request from "supertest";
import { AiAssistController } from "../../src/app/ai-assist/controller/ai-assist.controller";
import { AiBudgetService } from "../../src/app/ai-assist/service/ai-budget.service";
import { ComplaintTriageService } from "../../src/app/ai-assist/service/complaint-triage.service";
import { getEnv } from "../../src/lib/config/env";
import { container } from "../../src/lib/di/container";
import { TOKENS } from "../../src/lib/di/tokens";
import type { LlmPort, LlmReservation, LlmRequest, LlmResult } from "../../src/lib/llm/types";
import { EMERGENCY_MESSAGE_EN } from "../../src/pkg/utils/red-flags";
import { buildTestApps } from "../helpers/app";
import { bookingBody, localStart, PATIENT, useConsultationsHarness } from "../helpers/consultations-harness";
import { contractNoStoreValue, expectErrorEnvelope, expectSuccessEnvelope } from "../helpers/contract";
import { ownerDb } from "../helpers/db";
import { captureLogs, expectNoSensitiveStrings } from "../helpers/log-capture";
import { flushByPrefix } from "../helpers/redis";

jest.setTimeout(60_000);

const PATH = "/api/complaint-triages";
const ORDINARY = "SYNTHETIC-TRIAGE-9912 mild headache";
const HIT = "SYNTHETIC-TRIAGE-3301 chest pain";

/** The model is system-external: a scripted stub at `TOKENS.LlmPort`; everything else is the real wiring. */
class StubLlm implements LlmPort {
    calls: LlmRequest[] = [];
    result: LlmResult | undefined;
    onCall: (() => Promise<void>) | undefined;
    canAttempt(): boolean { return true; }
    reserve(): LlmReservation { return { generateStructured: (request) => this.generateStructured(request), release: () => undefined }; }
    async generateStructured(call: LlmRequest): Promise<LlmResult> {
        this.calls.push(call);
        await this.onCall?.();
        return this.result ?? { ok: true, data: { urgency: "urgent", specialtySlug: "synthetic-neurology" }, model: "stub", usage: { inputTokens: 100, outputTokens: 50 } };
    }
}

describe("complaint triage and the booking red-flag check (integration)", () => {
    const h = useConsultationsHarness("ai-triage");
    const llm = new StubLlm();
    const bootEnv = getEnv();
    let specialtyId = 0;

    const useEnv = (changes: Partial<ReturnType<typeof getEnv>>): void => {
        container.registerInstance(TOKENS.Env, { ...bootEnv, ...changes });
        container.registerSingleton(TOKENS.AiBudgetService, AiBudgetService);
        container.registerSingleton(TOKENS.ComplaintTriageService, ComplaintTriageService);
        container.registerSingleton(TOKENS.AiAssistController, AiAssistController);
    };
    let triageApp: ReturnType<typeof buildTestApps>["publicApp"];
    const buildAi = (changes: Partial<ReturnType<typeof getEnv>> = { AI_PROVIDER: "fake" }): void => {
        useEnv(changes);
        triageApp = buildTestApps().publicApp;
    };
    const triage = (complaintText: unknown = ORDINARY, token: string | null = h.tokens.patient) => {
        const test = request(triageApp).post(PATH);
        return (token === null ? test : test.set("Authorization", `Bearer ${token}`)).send({ complaintText });
    };
    const triageAudits = () => h.audits("ai_triage.requested");
    const usage = () => ownerDb("ai_usage_daily").select("*");

    beforeAll(() => { container.registerInstance(TOKENS.LlmPort, llm); });
    beforeEach(async () => {
        llm.calls = []; llm.result = undefined; llm.onCall = undefined;
        const rows = await ownerDb("specialties").insert({ name: "Synthetic Neurology", slug: "synthetic-neurology", is_active: true }).returning("id");
        specialtyId = Number((rows[0] as { id: number }).id);
        buildAi();
    });
    afterAll(() => { container.registerInstance(TOKENS.Env, bootEnv); });

    it("should answer with a catalog specialty after committing the audit row and counter before the call", async () => {
        const seenBeforeCall: number[] = [];
        llm.onCall = async () => { seenBeforeCall.push((await triageAudits()).length, (await usage()).length); };
        const res = await triage();
        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe(contractNoStoreValue());
        expect(expectSuccessEnvelope(res.body)).toEqual({ urgency: "urgent", suggestedSpecialty: { id: specialtyId, slug: "synthetic-neurology", name: "Synthetic Neurology" },
            emergencyMessage: null, disclaimer: expect.stringContaining("not a diagnosis") as string });
        expect(seenBeforeCall).toEqual([1, 1]);
        const [audit] = await triageAudits();
        expect(audit).toMatchObject({ actor_role: "patient", entity_type: "patient", metadata: { model: "fake", promptVersion: "triage.v1" } });
        expect(Number(audit?.entity_id)).toBe(PATIENT);
        const [row] = await usage();
        expect(row).toMatchObject({ feature: "triage" });
        expect([Number(row?.requests), Number(row?.failures), Number(row?.input_tokens), Number(row?.output_tokens)]).toEqual([1, 0, 100, 50]);
    });

    it("should refuse no token, a doctor, an admin, a pending patient and an invalid body", async () => {
        const unauthenticated = await triage(ORDINARY, null);
        expect(unauthenticated.status).toBe(401);
        for (const token of [h.tokens.doctor, h.tokens.admin, await h.signFor(150, "patient", "pending")]) {
            const res = await triage(ORDINARY, token);
            expect(res.status).toBe(403);
            expectErrorEnvelope(res.body, "Forbidden", res.headers["x-request-id"]);
        }
        for (const body of ["ab", "   ", 7]) expect((await triage(body)).status).toBe(400);
        const extra = await request(triageApp).post(PATH).set("Authorization", `Bearer ${h.tokens.patient}`).send({ complaintText: ORDINARY, specialtyId: 1 });
        expect(extra.status).toBe(400);
        expect(llm.calls).toHaveLength(0);
    });

    it("should answer 503 AiUnavailable with AI off, a spent budget or a failing provider, and still answer a keyword hit", async () => {
        for (const env of [{ AI_PROVIDER: "off" as const }, { AI_PROVIDER: "fake" as const, AI_DAILY_TOKEN_BUDGET: 0 }, { AI_PROVIDER: "fake" as const }]) {
            llm.result = { ok: false, code: "provider_error", model: null, usage: null };
            await h.resetRateLimits();
            buildAi(env);
            const failed = await triage();
            expect(failed.status).toBe(503);
            expectErrorEnvelope(failed.body, "AiUnavailable", failed.headers["x-request-id"]);
            expect(failed.headers["retry-after"]).toBeUndefined();
            const hit = await triage(HIT);
            expect(hit.status).toBe(200);
            expect(hit.body.data).toMatchObject({ urgency: "emergency", suggestedSpecialty: null, emergencyMessage: EMERGENCY_MESSAGE_EN });
        }
        // Only the last configuration reached the provider.
        expect(llm.calls).toHaveLength(1);
        const [row] = await usage();
        expect([Number(row?.requests), Number(row?.failures)]).toEqual([1, 1]);
    });

    it("should limit ordinary requests per patient minute and still answer a hit until the per-IP hit limit", async () => {
        for (let index = 0; index < 5; index += 1) expect((await triage()).status).toBe(200);
        const limited = await triage();
        expect(limited.status).toBe(429);
        expectErrorEnvelope(limited.body, "RateLimited", limited.headers["x-request-id"]);
        for (let index = 0; index < 60; index += 1) expect((await triage(HIT)).status).toBe(200);
        expect((await triage(HIT)).status).toBe(429);
    });

    it("should limit ordinary requests per IP and across patients by the global limit", async () => {
        const tokens = await Promise.all([601, 602, 603].map((id) => h.signFor(id)));
        for (let index = 0; index < 10; index += 1) expect((await triage(ORDINARY, tokens[index % 3])).status).toBe(200);
        expect((await triage(ORDINARY, tokens[2])).status).toBe(429);
        await h.resetRateLimits();
        buildAi({ AI_PROVIDER: "fake", AI_TRIAGE_GLOBAL_PER_MINUTE: 1 });
        expect((await triage(ORDINARY, tokens[0])).status).toBe(200);
        expect((await triage(ORDINARY, tokens[1])).status).toBe(429);
    });

    it("should keep complaint text out of the logs, audit rows and usage rows", async () => {
        const logs = captureLogs();
        try {
            await triage();
            await triage(HIT);
        } finally {
            logs.restore();
        }
        expectNoSensitiveStrings(logs, [ORDINARY, HIT, "SYNTHETIC-TRIAGE"]);
        expect(JSON.stringify([await triageAudits(), await usage()])).not.toContain("SYNTHETIC-TRIAGE");
    });

    it("should flag a booking with a red flag, repeat the message on both replays and keep the flag on reschedule", async () => {
        const key = randomUUID();
        const payload = bookingBody({ complaintText: HIT });
        const booked = await h.book("patient", payload, key);
        expect(booked.status).toBe(201);
        expect(booked.body.data).toMatchObject({ status: "booked", needsAdminFollowup: true, followupReason: "urgent_review", emergencyMessage: EMERGENCY_MESSAGE_EN });
        const id = booked.body.data.id as number;

        const redisReplay = await h.book("patient", payload, key);
        expect(redisReplay.body.data).toEqual(booked.body.data);
        await flushByPrefix(["idem:"]);
        const databaseReplay = await h.book("patient", payload, key);
        expect(databaseReplay.status).toBe(201);
        expect(databaseReplay.body.data).toMatchObject({ id, emergencyMessage: EMERGENCY_MESSAGE_EN });
        const audits = await h.audits("consultation.booked", "consultation.urgent_followup_flagged");
        expect(audits.map((row) => row.action)).toEqual(["consultation.booked", "consultation.urgent_followup_flagged"]);
        expect(audits[1]).toMatchObject({ actor_role: "patient", metadata: { source: "keyword", listVersion: "red-flags.v3" } });

        const moved = await h.reschedule(id, "patient", { startsAt: localStart(5, "12:00") });
        expect(moved.status).toBe(200);
        expect(moved.body.data).toMatchObject({ needsAdminFollowup: true, followupReason: "urgent_review" });
        expect(moved.body.data).not.toHaveProperty("emergencyMessage");
        expect((await h.consultationRows())[0]).toMatchObject({ needs_admin_followup: true, followup_reason: "urgent_review" });
    });

    it("should not flag an ordinary booking and should still clear another follow-up reason on reschedule", async () => {
        const booked = await h.book("patient", bookingBody({ complaintText: ORDINARY }));
        expect(booked.body.data).toMatchObject({ needsAdminFollowup: false, followupReason: null, emergencyMessage: null });
        await ownerDb("consultations").where({ id: booked.body.data.id }).update({ needs_admin_followup: true, followup_reason: "schedule_blocked" });
        const moved = await h.reschedule(booked.body.data.id as number, "patient", { startsAt: localStart(5, "12:00") });
        expect(moved.body.data).toMatchObject({ needsAdminFollowup: false, followupReason: null });
    });
});
