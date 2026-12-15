import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { AiAssistController } from "../../src/app/ai-assist/controller/ai-assist.controller";
import { claimDueDraftsQuery, listDraftsQuery, recentParseJobsQuery } from "../../src/app/ai-assist/repository/ai-drafts.repo";
import { AiBudgetService } from "../../src/app/ai-assist/service/ai-budget.service";
import { AiDraftQueueService } from "../../src/app/ai-assist/service/ai-draft-queue.service";
import { AiDraftsService } from "../../src/app/ai-assist/service/ai-drafts.service";
import { ConsultationsController } from "../../src/app/consultations/controller/consultations.controller";
import { ConsultationsService } from "../../src/app/consultations/service/consultations.service";
import { getEnv } from "../../src/lib/config/env";
import type { Env } from "../../src/lib/config/types";
import { container } from "../../src/lib/di/container";
import { TOKENS } from "../../src/lib/di/tokens";
import { db } from "../../src/lib/knex/knex";
import type { LlmPort, LlmReservation, LlmRequest, LlmResult } from "../../src/lib/llm/types";
import { logger } from "../../src/lib/logger/logger";
import type { WorkerLoop } from "../../src/lib/worker/types";
import { buildWorkerLoops } from "../../src/worker-loops";
import { buildTestApps } from "../helpers/app";
import { bookingBody, DAY, DOCTOR, HOUR, localStart, OTHER_DOCTOR, PATIENT, useConsultationsHarness } from "../helpers/consultations-harness";
import type { Actor } from "../helpers/consultations-harness";
import { contractNoStoreValue, expectErrorEnvelope, expectPaginationMeta, inlineLists, schemaBlock } from "../helpers/contract";
import { ownerDb } from "../helpers/db";
import { captureLogs, expectNoSensitiveStrings } from "../helpers/log-capture";
import { insertRecordRow, seedCompleted, withFailingAudit } from "../helpers/records-fixtures";
import { flushByPrefix } from "../helpers/redis";

jest.setTimeout(120_000);

const COMPLAINT = "SYNTHETIC-COMPLAINT-8101 mild headache";
const ANSWER = "SYNTHETIC-ANSWER-8102";
const OLD_DX = "SYNTHETIC-OLDDX-8103";
const NEW_DX = "SYNTHETIC-NEWDX-8104";
const ALLERGEN = "SYNTHETIC-ALLERGEN-8105";
const PARSE = { chiefComplaint: ANSWER, symptoms: [{ name: "headache", duration: null, severity: "mild" }], mentionedBackground: [], urgency: "routine" };
const SUMMARY = { overview: ANSWER, currentComplaint: ANSWER, history: [{ visit: 1, points: ["Synthetic point"] }], openPoints: [] };

/** The model is system-external: a scripted stub at `TOKENS.LlmPort` and in the worker deps; everything else is the real wiring. */
class StubLlm implements LlmPort {
    calls: LlmRequest[] = [];
    data: ((call: LlmRequest) => unknown) | undefined;
    onCall: ((call: LlmRequest) => Promise<void>) | undefined;
    canAttempt(): boolean { return true; }
    reserve(): LlmReservation { return { generateStructured: (request) => this.generateStructured(request), release: () => undefined }; }
    async generateStructured(call: LlmRequest): Promise<LlmResult> {
        this.calls.push(call);
        await this.onCall?.(call);
        const data = this.data?.(call) ?? (call.schemaName === "complaint_parse" ? PARSE : SUMMARY);
        return { ok: true, data, model: "stub-model", usage: { inputTokens: 100, outputTokens: 50 } };
    }
}

const requiredOf = (schema: string): string[] => [...(inlineLists(schemaBlock(schema), "required")[0] ?? [])].sort();

describe("AI drafts: booking queue, worker, summary, list, confirm and reject (integration)", () => {
    const h = useConsultationsHarness("ai-drafts");
    const llm = new StubLlm();
    const bootEnv = getEnv();
    let app: Express;

    const appWith = (changes: Partial<Env>): Express => {
        container.registerInstance(TOKENS.Env, { ...bootEnv, ...changes });
        container.registerSingleton(TOKENS.AiBudgetService, AiBudgetService);
        container.registerSingleton(TOKENS.AiDraftQueueService, AiDraftQueueService);
        container.registerSingleton(TOKENS.AiDraftsService, AiDraftsService);
        container.registerSingleton(TOKENS.AiAssistController, AiAssistController);
        container.registerSingleton(TOKENS.ConsultationsService, ConsultationsService);
        container.registerSingleton(TOKENS.ConsultationsController, ConsultationsController);
        return buildTestApps().publicApp;
    };
    const loop = (changes: Partial<Env> = {}): WorkerLoop => {
        const found = buildWorkerLoops({ env: { ...bootEnv, AI_PROVIDER: "fake", ...changes }, db, redis: {} as never, logger, storage: {} as never,
            identity: {} as never, llm }).find((candidate) => candidate.name === "ai-drafts");
        if (found === undefined) throw new Error("ai-drafts loop missing");
        return found;
    };
    const tick = (changes: Partial<Env> = {}) => loop(changes).tick(new AbortController().signal);

    const send = (verb: "get" | "post" | "patch", path: string, actor: Actor | null = "doctor", payload?: object, target: Express = app) => {
        let test = request(target)[verb](path);
        if (actor !== null) test = test.set("Authorization", `Bearer ${h.tokens[actor]}`);
        if (verb === "post" && path === "/api/consultations") test = test.set("Idempotency-Key", randomUUID());
        return payload === undefined ? test : test.send(payload);
    };
    const summaries = (id: number, actor: Actor | null = "doctor", target: Express = app) => send("post", `/api/consultations/${id}/ai-summaries`, actor, undefined, target);
    const list = (id: number, query = "", actor: Actor | null = "doctor") => send("get", `/api/consultations/${id}/ai-drafts${query}`, actor);
    const confirm = (id: number, actor: Actor | null = "doctor") => send("patch", `/api/ai-drafts/${id}/confirm`, actor);
    const reject = (id: number, actor: Actor | null = "doctor") => send("patch", `/api/ai-drafts/${id}/reject`, actor);

    const drafts = (): Promise<Array<Record<string, any>>> => ownerDb("ai_drafts").select("*").orderBy("id"); // eslint-disable-line @typescript-eslint/no-explicit-any
    const aiAudits = () => h.audits("ai_draft.requested", "ai_draft.input_sent", "ai_draft.generated", "ai_draft.failed", "ai_draft.skipped",
        "ai_draft.read", "ai_draft.confirmed", "ai_draft.rejected");
    const actions = async (): Promise<string[]> => (await aiAudits()).map((row) => row.action as string);

    async function book(complaintText = COMPLAINT): Promise<number> {
        const res = await send("post", "/api/consultations", "patient", bookingBody({ complaintText }));
        if (res.status !== 201) throw new Error(`booking failed: ${res.status} ${JSON.stringify(res.body)}`);
        return res.body.data.id as number;
    }
    /** A live consultation of the default pair with a `ready` parse draft. */
    async function readyParse(complaintText = COMPLAINT): Promise<{ consultationId: number; draftId: number }> {
        const consultationId = await book(complaintText);
        await tick();
        const [draft] = await drafts();
        return { consultationId, draftId: draft?.id as number };
    }

    beforeAll(() => { container.registerInstance(TOKENS.LlmPort, llm); });
    beforeEach(async () => {
        llm.calls = []; llm.data = undefined; llm.onCall = undefined;
        await flushByPrefix(["rl:"]);
        app = appWith({ AI_PROVIDER: "fake" });
    });
    afterAll(() => { container.registerInstance(TOKENS.Env, bootEnv); });

    describe("parse queued at booking", () => {
        it("should queue exactly one job with its audit row and no provider call, and none on replay or with AI off", async () => {
            const key = randomUUID();
            const payload = bookingBody({ complaintText: COMPLAINT });
            const post = (target: Express, idempotencyKey: string, body: object = payload) =>
                request(target).post("/api/consultations").set("Authorization", `Bearer ${h.tokens.patient}`).set("Idempotency-Key", idempotencyKey).send(body);
            const first = await post(app, key);
            expect(first.status).toBe(201);
            await flushByPrefix(["idem:"]);
            expect((await post(app, key)).status).toBe(201);
            const rows = await drafts();
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ consultation_id: first.body.data.id, kind: "complaint_parse", status: "pending", is_red_flag: false, content: null,
                attempts: 0, requested_by_user_id: PATIENT });
            const audits = await aiAudits();
            expect(audits.map((row) => [row.action, row.actor_role, row.metadata])).toEqual([
                ["ai_draft.requested", "patient", { consultationId: first.body.data.id, kind: "complaint_parse" }]]);
            expect(llm.calls).toHaveLength(0);

            const off = appWith({ AI_PROVIDER: "off" });
            const second = await post(off, randomUUID(), bookingBody({ startsAt: localStart(3, "11:00") }));
            expect(second.status).toBe(201);
            expect(await h.consultationRows()).toHaveLength(2);
            expect(await drafts()).toHaveLength(1);
        });

        it("should queue at most five jobs a day for a patient who books and cancels, never refusing a booking or losing the flag", async () => {
            const bookAndCancel = async (complaintText = COMPLAINT): Promise<number> => {
                await flushByPrefix(["rl:"]);
                const id = await book(complaintText);
                expect((await h.cancel(id, "patient")).status).toBe(200);
                return id;
            };
            for (let index = 0; index < 5; index += 1) await bookAndCancel();
            const capture = captureLogs();
            let sixth = 0;
            const level = logger as unknown as { level: string };
            const previous = level.level;
            level.level = "debug";
            try {
                sixth = await bookAndCancel("SYNTHETIC chest pain");
                expect(capture.lines()).toContainEqual(expect.objectContaining({ message: "metric", metric: "ai_parse_capped" }));
            } finally {
                capture.restore();
                level.level = previous;
            }
            expect(await drafts()).toHaveLength(5);
            expect(await actions()).toEqual(Array.from({ length: 5 }, () => "ai_draft.requested"));
            expect((await ownerDb("consultations").where("id", sixth).first())).toMatchObject({ needs_admin_followup: true, followup_reason: "urgent_review" });
            expect(await h.audits("consultation.urgent_followup_flagged")).toHaveLength(1);

            // A job older than 24 h no longer counts.
            await ownerDb("ai_drafts").where("id", (await drafts())[0]?.id as number).update({ created_at: new Date(Date.now() - 25 * HOUR) });
            await bookAndCancel();
            expect(await drafts()).toHaveLength(6);
        });

        it("should let only one of two concurrent bookings take the last place under the cap", async () => {
            for (let index = 0; index < 4; index += 1) {
                await flushByPrefix(["rl:"]);
                expect((await h.cancel(await book(), "patient")).status).toBe(200);
            }
            await flushByPrefix(["rl:"]);
            const results = await Promise.all(["11:00", "12:00"].map((time) =>
                send("post", "/api/consultations", "patient", bookingBody({ startsAt: localStart(3, time), complaintText: COMPLAINT }))));
            expect(results.map((res) => res.status)).toEqual([201, 201]);
            expect(await drafts()).toHaveLength(5);
        });

        it("should roll the booking back when the queue audit row cannot be written", async () => {
            await withFailingAudit("ai_draft.requested", async () => {
                const res = await send("post", "/api/consultations", "patient", bookingBody({ complaintText: COMPLAINT }));
                expect(res.status).toBe(500);
                expect(await h.consultationRows()).toHaveLength(0);
                expect(await drafts()).toHaveLength(0);
            });
        });
    });

    describe("worker", () => {
        it("should store a ready parse, having committed the audit row before a call made outside any transaction", async () => {
            const consultationId = await book();
            const seen: Array<{ audits: string[]; requests: number; attempts: number }> = [];
            llm.onCall = async () => {
                // Both succeed only when no transaction of the worker still holds a row lock.
                await ownerDb.raw("SELECT id FROM ai_drafts FOR UPDATE NOWAIT");
                await ownerDb.raw("SELECT id FROM consultations FOR UPDATE NOWAIT");
                const [usage] = await ownerDb("ai_usage_daily").where("feature", "complaint_parse").select("requests");
                seen.push({ audits: await actions(), requests: Number(usage?.requests), attempts: (await drafts())[0]?.attempts as number });
            };
            const capture = captureLogs();
            try {
                await expect(tick()).resolves.toBe("done");
                expectNoSensitiveStrings(capture, [COMPLAINT, ANSWER]);
            } finally { capture.restore(); }
            expect(seen).toEqual([{ audits: ["ai_draft.requested", "ai_draft.input_sent"], requests: 1, attempts: 1 }]);
            expect(JSON.parse(llm.calls[0]?.input ?? "")).toEqual({ complaint: COMPLAINT });
            const [draft] = await drafts();
            expect(draft).toMatchObject({ status: "ready", attempts: 1, model: "stub-model", prompt_version: "complaint-parse.v1", input_tokens: 100,
                output_tokens: 50, locked_until: null, failure_code: null, content: PARSE });
            const audits = await aiAudits();
            expect(audits[1]?.metadata).toEqual({ consultationId, patientUserId: PATIENT, kind: "complaint_parse", recordIds: "", model: "fake",
                promptVersion: "complaint-parse.v1", attempt: 1 });
            expect(audits.map((row) => row.action)).toEqual(["ai_draft.requested", "ai_draft.input_sent", "ai_draft.generated"]);
            expect(JSON.stringify(await ownerDb("audit_logs").select("*"))).not.toContain(ANSWER);
            const [usage] = await ownerDb("ai_usage_daily").where("feature", "complaint_parse");
            expect([Number(usage?.requests), Number(usage?.failures), Number(usage?.input_tokens)]).toEqual([1, 0, 100]);
            await tick();
            expect(llm.calls).toHaveLength(1);
        });

        it("should send nothing when the send audit row cannot be written", async () => {
            await book();
            await withFailingAudit("ai_draft.input_sent", async () => { await expect(tick()).resolves.toBe("incomplete"); });
            expect(llm.calls).toHaveLength(0);
            expect((await drafts())[0]).toMatchObject({ status: "pending", attempts: 1, failure_code: "internal_error" });
            expect(await ownerDb("ai_usage_daily").select("*")).toHaveLength(0);
        });

        it("should skip a cancelled consultation and a suspended doctor before anything is sent", async () => {
            const cancelled = await book();
            await ownerDb("consultations").where("id", cancelled).update({ status: "cancelled", cancelled_at: new Date(), cancelled_by: "admin" });
            await tick();
            expect((await drafts())[0]).toMatchObject({ status: "skipped", failure_code: "consultation_closed", content: null });
            const live = await h.seedConsultation();
            await ownerDb("ai_drafts").insert({ consultation_id: live, kind: "complaint_parse", status: "pending", is_red_flag: false, attempts: 0,
                output_rejections: 0, next_attempt_at: new Date(Date.now() - 1_000), requested_by_user_id: PATIENT });
            await ownerDb("doctor_profiles").where("user_id", DOCTOR).update({ suspended_at: new Date(), suspension_reason: "SYNTHETIC" });
            await tick();
            expect((await drafts())[1]).toMatchObject({ status: "skipped", failure_code: "doctor_suspended" });
            expect(llm.calls).toHaveLength(0);
        });

        it("should retry a rejected answer once and fail on the second rejection, storing no content", async () => {
            await book();
            llm.data = () => ({ ...PARSE, chiefComplaint: "See www.example.test" });
            await tick();
            const [first] = await drafts();
            expect(first).toMatchObject({ status: "pending", attempts: 1, output_rejections: 1, failure_code: "invalid_output", content: null });
            expect((first?.next_attempt_at as Date).getTime()).toBeGreaterThan(Date.now() + 20_000);
            await ownerDb("ai_drafts").update({ next_attempt_at: new Date(Date.now() - 1_000) });
            await tick();
            expect((await drafts())[0]).toMatchObject({ status: "failed", attempts: 2, output_rejections: 2, content: null });
            expect(await actions()).toEqual(["ai_draft.requested", "ai_draft.input_sent", "ai_draft.input_sent", "ai_draft.failed"]);
            const [usage] = await ownerDb("ai_usage_daily").where("feature", "complaint_parse");
            expect([Number(usage?.requests), Number(usage?.failures)]).toEqual([2, 2]);
        });

        it("should wait for the next UTC day when the budget is spent, and do nothing with AI off", async () => {
            await book();
            await tick({ AI_PROVIDER: "off" });
            expect((await drafts())[0]?.locked_until).toBeNull();
            await tick({ AI_DAILY_TOKEN_BUDGET: 0 });
            const [draft] = await drafts();
            expect(draft).toMatchObject({ status: "pending", attempts: 0, locked_until: null });
            const next = draft?.next_attempt_at as Date;
            expect(next.getTime()).toBeGreaterThan(Date.now());
            expect(next.getUTCHours()).toBe(0);
            expect(next.getUTCMinutes()).toBeLessThanOrEqual(5);
            expect(llm.calls).toHaveLength(0);
        });

        it("should flag the consultation once when only the model says emergency, and keep the flag on reschedule", async () => {
            const consultationId = await book();
            llm.data = () => ({ ...PARSE, urgency: "emergency" });
            await tick();
            const [row] = await h.consultationRows();
            expect(row).toMatchObject({ needs_admin_followup: true, followup_reason: "urgent_review" });
            expect((await drafts())[0]).toMatchObject({ is_red_flag: true });
            const flagged = await h.audits("consultation.urgent_followup_flagged");
            expect(flagged.map((audit) => [audit.actor_role, Number(audit.entity_id), audit.metadata])).toEqual([
                ["system", consultationId, { source: "model", draftId: (await drafts())[0]?.id as number }]]);
            const moved = await h.reschedule(consultationId, "patient", { startsAt: bookingBody({}).startsAt });
            expect(moved.status).toBe(200);
            expect((await h.consultationRows())[0]).toMatchObject({ followup_reason: "urgent_review" });
        });

        it("should keep emergency when the booking flagged the complaint and the model answers routine, without a second flag audit", async () => {
            await book("SYNTHETIC chest pain");
            await tick();
            const [draft] = await drafts();
            expect(draft).toMatchObject({ is_red_flag: true, status: "ready", content: { urgency: "emergency" } });
            expect(await h.audits("consultation.urgent_followup_flagged")).toHaveLength(1);
        });
    });

    describe("summary request", () => {
        it("should answer 202 once per pending summary, also under concurrency, cap three generations and refuse a closed consultation", async () => {
            const consultationId = await h.seedConsultation();
            const both = await Promise.all([summaries(consultationId), summaries(consultationId)]);
            expect(both.map((res) => res.status)).toEqual([202, 202]);
            expect(both[0]?.body.data.id).toBe(both[1]?.body.data.id);
            const [first] = both;
            expect(first?.headers["cache-control"]).toBe(contractNoStoreValue());
            expect(Object.keys(first?.body.data as object).sort()).toEqual(requiredOf("AiDraft"));
            expect(first?.body.data).toMatchObject({ kind: "pre_consultation_summary", status: "pending", content: null, isRedFlag: false, consultationId });
            expect(await actions()).toEqual(["ai_draft.requested"]);
            for (const expected of [202, 202]) {
                await ownerDb("ai_drafts").where("status", "pending").update({ status: "failed" });
                expect((await summaries(consultationId)).status).toBe(expected);
            }
            await ownerDb("ai_drafts").where("status", "pending").update({ status: "failed" });
            const capped = await summaries(consultationId);
            expect(capped.status).toBe(409);
            expectErrorEnvelope(capped.body, "Conflict", capped.headers["x-request-id"]);
            // A skipped job does not count.
            await ownerDb("ai_drafts").where("id", first?.body.data.id as number).update({ status: "skipped" });
            expect((await summaries(consultationId)).status).toBe(202);
            await ownerDb("consultations").where("id", consultationId).update({ status: "completed", completed_at: new Date() });
            const closed = await summaries(consultationId);
            expect(closed.status).toBe(409);
            expectErrorEnvelope(closed.body, "InvalidTransition", closed.headers["x-request-id"]);
        });

        it("should answer 503 with AI off or the budget spent, 400 for a body, and write nothing", async () => {
            const consultationId = await h.seedConsultation();
            for (const changes of [{ AI_PROVIDER: "off" as const }, { AI_PROVIDER: "fake" as const, AI_DAILY_TOKEN_BUDGET: 0 }]) {
                const res = await summaries(consultationId, "doctor", appWith(changes));
                expect(res.status).toBe(503);
                expectErrorEnvelope(res.body, "AiUnavailable", res.headers["x-request-id"]);
            }
            const body = await send("post", `/api/consultations/${consultationId}/ai-summaries`, "doctor", { note: "x" }, appWith({ AI_PROVIDER: "fake" }));
            expect(body.status).toBe(400);
            expect(await drafts()).toHaveLength(0);
            expect(await actions()).toHaveLength(0);
        });

        it("should send effective record values and no identifying field, and store record ids and dates the model never wrote", async () => {
            await ownerDb("patient_profiles").insert({ user_id: PATIENT, date_of_birth: "1990-01-01", gender: "female", blood_type: "AB-",
                allergies: [ALLERGEN], chronic_conditions: ["asthma"], timezone: "Africa/Cairo" });
            const past = await seedCompleted(h);
            const recordedAt = new Date(Date.now() - 3 * DAY);
            const recordId = await insertRecordRow(past, { diagnosis_text: OLD_DX, diagnosis_code: "Z00.0", created_at: recordedAt });
            await ownerDb("medical_record_amendments").insert({ medical_record_id: recordId, author_user_id: DOCTOR, diagnosis_text: NEW_DX, reason: "SYNTHETIC-AMEND" });
            const consultationId = await h.seedConsultation({ starts_at: new Date(Date.now() + 2 * DAY), ends_at: new Date(Date.now() + 2 * DAY + HOUR / 2),
                complaint_text: COMPLAINT });
            const requested = await summaries(consultationId);
            expect(requested.status).toBe(202);
            const capture = captureLogs();
            try {
                await expect(tick()).resolves.toBe("done");
                expectNoSensitiveStrings(capture, [COMPLAINT, ANSWER, NEW_DX, OLD_DX, ALLERGEN]);
            } finally { capture.restore(); }
            const sent = llm.calls[0]?.input ?? "";
            const input = JSON.parse(sent) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
            expect(input.visits).toEqual([expect.objectContaining({ visit: 1, diagnosisText: NEW_DX, diagnosisCode: "Z00.0" })]);
            expect(input.patient).toMatchObject({ gender: "female", allergies: [ALLERGEN], chronicConditions: ["asthma"] });
            expect(input.patient.ageYears).toBeGreaterThan(30);
            for (const forbidden of [OLD_DX, "SYNTHETIC-AMEND", "1990-01-01", "AB-", "Pat Synthetic", "@", `"recordId"`]) expect(sent).not.toContain(forbidden);
            const audit = (await aiAudits()).find((row) => row.action === "ai_draft.input_sent");
            expect(audit?.metadata).toMatchObject({ recordIds: String(recordId), patientUserId: PATIENT, kind: "pre_consultation_summary" });

            const listed = await list(consultationId);
            expect(listed.status).toBe(200);
            const [draft] = listed.body.data as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
            expect(draft?.status).toBe("ready");
            expect(Object.keys(draft?.content as object).sort()).toEqual(requiredOf("ConsultationSummaryContent"));
            expect(draft?.content.history).toEqual([{ recordId, recordedAt: recordedAt.toISOString(), points: ["Synthetic point"] }]);
            expect(draft?.content.historyTruncated).toBe(false);
        });
    });

    describe("list, confirm and reject", () => {
        it("should audit one read per draft with content, page by cursor and filter by kind and status", async () => {
            const { consultationId, draftId } = await readyParse();
            const pending = await summaries(consultationId);
            const all = await list(consultationId);
            expect(all.status).toBe(200);
            expect(all.headers["cache-control"]).toBe(contractNoStoreValue());
            expectPaginationMeta(all.body.meta);
            expect((all.body.data as Array<{ id: number }>).map((draft) => draft.id)).toEqual([pending.body.data.id, draftId]);
            expect(Object.keys(all.body.data[1].content as object).sort()).toEqual(requiredOf("ComplaintParseContent"));
            expect((await h.audits("ai_draft.read")).map((row) => Number(row.entity_id))).toEqual([draftId]);

            const pageOne = await list(consultationId, "?limit=1");
            expect(pageOne.body.meta).toMatchObject({ hasMore: true, count: 1 });
            const pageTwo = await list(consultationId, `?limit=1&cursor=${pageOne.body.meta.nextCursor as string}`);
            expect((pageTwo.body.data as Array<{ id: number }>).map((draft) => draft.id)).toEqual([draftId]);
            expect((await list(consultationId, "?kind=complaint_parse")).body.meta.count).toBe(1);
            expect((await list(consultationId, "?status=pending")).body.data[0].id).toBe(pending.body.data.id);
            for (const query of ["?kind=x", "?status=x", "?limit=0", "?cursor=nope", "?extra=1"]) expect((await list(consultationId, query)).status).toBe(400);
        });

        it("should confirm or reject a ready draft once, after completion and with AI off, never editing the content", async () => {
            const { consultationId, draftId } = await readyParse();
            await ownerDb("consultations").where("id", consultationId).update({ status: "completed", completed_at: new Date() });
            app = appWith({ AI_PROVIDER: "off" });
            const confirmed = await confirm(draftId);
            expect(confirmed.status).toBe(200);
            expect(confirmed.body.data).toMatchObject({ id: draftId, status: "confirmed", content: PARSE });
            expect(confirmed.body.data.reviewedAt).not.toBeNull();
            for (const again of [await confirm(draftId), await reject(draftId)]) {
                expect(again.status).toBe(409);
                expectErrorEnvelope(again.body, "InvalidTransition", again.headers["x-request-id"]);
            }
            expect((await drafts())[0]).toMatchObject({ reviewed_by_user_id: DOCTOR, content: PARSE });
            expect((await actions()).filter((action) => action === "ai_draft.confirmed" || action === "ai_draft.rejected")).toEqual(["ai_draft.confirmed"]);
        });

        it("should reject a ready draft, refuse a pending one, and roll back a review whose audit fails", async () => {
            const { consultationId, draftId } = await readyParse();
            await withFailingAudit("ai_draft.rejected", async () => { expect((await reject(draftId)).status).toBe(500); });
            expect((await drafts())[0]).toMatchObject({ status: "ready", reviewed_by_user_id: null });
            expect((await reject(draftId)).body.data.status).toBe("rejected");
            const pending = await summaries(consultationId);
            expect((await confirm(pending.body.data.id as number)).status).toBe(409);
            expect((await send("patch", `/api/ai-drafts/${draftId}/confirm`, "doctor", { content: {} })).status).toBe(400);
        });
    });

    describe("access", () => {
        it("should answer 401, 403 and 404 as the contract says on all four routes, writing nothing", async () => {
            const { consultationId, draftId } = await readyParse();
            const before = await actions();
            const routes = (actor: Actor | null) => [summaries(consultationId, actor), list(consultationId, "", actor), confirm(draftId, actor), reject(draftId, actor)];
            const expectAll = async (actor: Actor | null, status: number, code: string): Promise<void> => {
                for (const res of await Promise.all(routes(actor))) {
                    expect(res.status).toBe(status);
                    expectErrorEnvelope(res.body, code, res.headers["x-request-id"]);
                    expect(res.headers["cache-control"]).toBe(contractNoStoreValue());
                    expect(JSON.stringify(res.body)).not.toContain(ANSWER);
                }
            };
            await expectAll(null, 401, "Unauthorized");
            await expectAll("patient", 403, "Forbidden");
            await expectAll("admin", 403, "Forbidden");
            await expectAll("otherDoctor", 404, "NotFound");
            await expectAll("suspendedToken", 403, "Forbidden");
            await ownerDb("doctor_profiles").where("user_id", DOCTOR).update({ suspended_at: new Date(), suspension_reason: "SYNTHETIC" });
            await expectAll("doctor", 404, "NotFound");
            expect(await actions()).toEqual(before);
            expect(llm.calls).toHaveLength(1);
        });

        it("should give an assigned doctor without a relationship 404 on reads and reviews, and a non-numeric or unknown id 404", async () => {
            const { consultationId, draftId } = await readyParse();
            await ownerDb("consultations").where("id", consultationId).update({ status: "cancelled", cancelled_at: new Date(), cancelled_by: "admin" });
            for (const res of [await list(consultationId), await confirm(draftId), await reject(draftId)]) expect(res.status).toBe(404);
            expect((await summaries(consultationId)).status).toBe(409);
            for (const path of ["/api/consultations/abc/ai-drafts", "/api/consultations/999999/ai-drafts"]) expect((await send("get", path)).status).toBe(404);
            for (const path of ["/api/ai-drafts/abc/confirm", "/api/ai-drafts/999999/reject"]) expect((await send("patch", path)).status).toBe(404);
            expect((await summaries(999_999)).status).toBe(404);
            expect(OTHER_DOCTOR).not.toBe(DOCTOR);
        });
    });

    describe("queries", () => {
        it("should use the draft indexes for the claim and the list", async () => {
            const { consultationId } = await readyParse();
            // Many pending jobs that are not due, and fresh statistics: with a handful of rows the planner's pick between the two partial
            // indexes on `status = 'pending'` depended on whatever statistics earlier suites had left behind.
            await ownerDb.raw(`INSERT INTO consultations (doctor_user_id, patient_user_id, consultation_type_id, starts_at, ends_at, status, complaint_text,
                    patient_timezone, price, currency, idempotency_key, request_hash)
                SELECT ?, ?, 1, NOW() + interval '10 days' + n * interval '1 hour', NOW() + interval '10 days 30 minutes' + n * interval '1 hour', 'booked',
                    'SYNTHETIC', 'UTC', 15000, 'EGP', gen_random_uuid(), repeat('a', 64) FROM generate_series(1, 300) n`, [DOCTOR, PATIENT]);
            await ownerDb.raw(`INSERT INTO ai_drafts (consultation_id, kind, status, is_red_flag, attempts, output_rejections, next_attempt_at, requested_by_user_id)
                SELECT id, 'complaint_parse', 'pending', false, 0, 0, NOW() + interval '1 day', ? FROM consultations WHERE id <> ?`, [PATIENT, consultationId]);
            await ownerDb.raw("ANALYZE ai_drafts");
            const plan = async (query: { toSQL(): { toNative(): { sql: string; bindings: readonly unknown[] } } }): Promise<string> =>
                ownerDb.transaction(async (trx) => {
                    await trx.raw("SET LOCAL enable_seqscan = off");
                    const native = query.toSQL().toNative();
                    const result = await trx.raw<{ rows: Array<Record<string, string>> }>(`EXPLAIN ${native.sql.replace(/\$\d+/g, "?")}`, native.bindings as never);
                    return result.rows.map((row) => row["QUERY PLAN"]).join("\n");
                });
            expect(await plan(listDraftsQuery({ consultationId, kind: null, status: null, after: null, fetch: 21 }, ownerDb)))
                .toContain("idx_ai_drafts_consultation_id_created_at_id");
            expect(await plan(claimDueDraftsQuery(5, 120, ownerDb))).toContain("idx_ai_drafts_pending_next_attempt_at");
            expect(await plan(recentParseJobsQuery(PATIENT, 24, ownerDb))).toContain("idx_ai_drafts_parse_requester_created_at");
        });

        it("should allow one pending job per consultation and kind and refuse content outside ready, confirmed and rejected", async () => {
            const consultationId = await h.seedConsultation();
            const row = { consultation_id: consultationId, kind: "complaint_parse", status: "pending", is_red_flag: false, attempts: 0, output_rejections: 0,
                next_attempt_at: new Date(), requested_by_user_id: PATIENT };
            await db("ai_drafts").insert(row);
            await expect(db("ai_drafts").insert(row)).rejects.toMatchObject({ code: "23505", constraint: "uq_ai_drafts_consultation_id_kind_pending" });
            await expect(db("ai_drafts").update({ content: "{}" })).rejects.toMatchObject({ code: "23514", constraint: "chk_ai_drafts_content_status" });
            await expect(db("ai_drafts").update({ status: "confirmed", content: "{}" })).rejects.toMatchObject({ code: "23514", constraint: "chk_ai_drafts_review" });
            await expect(db("ai_drafts").update({ attempts: 4 })).rejects.toMatchObject({ code: "23514", constraint: "chk_ai_drafts_counters" });
            await expect(db("ai_drafts").delete()).rejects.toMatchObject({ code: "42501" });
        });
    });
});
