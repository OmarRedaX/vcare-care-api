import { randomUUID } from "node:crypto";
import type { Response } from "supertest";
import { AI_ANSWER, AI_COMPLAINT, PARSE_ANSWER, useAiDraftsHarness } from "../helpers/ai-drafts-harness";
import type { Actor } from "../helpers/consultations-harness";
import { bookingBody, DOCTOR, OTHER_DOCTOR, PATIENT } from "../helpers/consultations-harness";
import {
    contractNoStoreValue, contractResponseCodes, expectErrorEnvelope, expectPaginationMeta, expectSuccessEnvelope, inlineLists, schemaBlock,
} from "../helpers/contract";
import { ownerDb } from "../helpers/db";
import { relate, seedCompleted, STRANGER_DOCTOR, withFailingAudit } from "../helpers/records-fixtures";
import { flushByPrefix } from "../helpers/redis";

jest.setTimeout(120_000);

const SUMMARIES = "/api/consultations/{id}/ai-summaries";
const DRAFTS = "/api/consultations/{id}/ai-drafts";
const CONFIRM = "/api/ai-drafts/{id}/confirm";
const REJECT = "/api/ai-drafts/{id}/reject";

describe("ai-drafts routes: access, limits, races, pagination and contract (integration)", () => {
    const ai = useAiDraftsHarness("ai-drafts-access");
    const { h, llm } = ai;

    async function readyDraft(changes: Record<string, unknown> = {}): Promise<{ consultationId: number; draftId: number }> {
        const consultationId = await ai.seedSlot();
        const draftId = await ai.seedJob(consultationId, { status: "ready", content: JSON.stringify(PARSE_ANSWER), ...changes });
        return { consultationId, draftId };
    }
    const allRoutes = (token: string, consultationId: number, draftId: number) => [
        ai.sendAs(token, "post", `/api/consultations/${consultationId}/ai-summaries`), ai.sendAs(token, "get", `/api/consultations/${consultationId}/ai-drafts`),
        ai.sendAs(token, "patch", `/api/ai-drafts/${draftId}/confirm`), ai.sendAs(token, "patch", `/api/ai-drafts/${draftId}/reject`)];
    const expectError = (res: Response, status: number, code: string): void => {
        expect(res.status).toBe(status);
        expectErrorEnvelope(res.body, code, res.headers["x-request-id"]);
        expect(res.headers["cache-control"]).toBe(contractNoStoreValue());
        expect(JSON.stringify(res.body)).not.toContain(AI_ANSWER);
    };

    describe("access matrix", () => {
        it("should answer 404 to a doctor who treats the patient but is not the assigned doctor, and to a stranger", async () => {
            await h.seedDoctor(OTHER_DOCTOR);
            await relate(h, OTHER_DOCTOR);
            const { consultationId, draftId } = await readyDraft();
            for (const token of [h.tokens.otherDoctor, await h.signFor(STRANGER_DOCTOR, "doctor")]) {
                for (const res of await Promise.all(allRoutes(token, consultationId, draftId))) expectError(res, 404, "NotFound");
            }
            expect(await ai.actions()).toEqual([]);
            expect(await ai.draft(draftId)).toMatchObject({ status: "ready", reviewed_by_user_id: null });
        });

        it.each(["pending", "rejected", "suspended"] as const)("should answer 403 on all four routes to the assigned doctor whose account is %s", async (status) => {
            const { consultationId, draftId } = await readyDraft();
            const token = await h.signFor(DOCTOR, "doctor", status);
            for (const res of await Promise.all(allRoutes(token, consultationId, draftId))) expectError(res, 403, "Forbidden");
            expect(await ai.actions()).toEqual([]);
        });

        it("should answer 401 TokenExpired on all four routes and ignore identity headers", async () => {
            const { consultationId, draftId } = await readyDraft();
            const expired = await h.signFor(DOCTOR, "doctor", "active", { iat: 1_000_000_000, exp: 1_000_000_900 });
            for (const res of await Promise.all(allRoutes(expired, consultationId, draftId))) expectError(res, 401, "TokenExpired");
            for (const test of allRoutes(h.tokens.patient, consultationId, draftId)) {
                expectError(await test.set("X-Role", "doctor").set("X-User-Id", String(DOCTOR)), 403, "Forbidden");
            }
        });

        it("should let the assigned doctor read and review a cancelled consultation's draft while another consultation keeps the relationship", async () => {
            const { consultationId, draftId } = await readyDraft();
            await ownerDb("consultations").where("id", consultationId).update({ status: "cancelled", cancelled_at: new Date(), cancelled_by: "admin" });
            expectError(await ai.list(consultationId), 404, "NotFound");
            await seedCompleted(h);
            expect((await ai.list(consultationId)).status).toBe(200);
            expect((await ai.confirm(draftId)).status).toBe(200);
        });

        it("should answer 404 for a draft when the only consultation ended as a no-show", async () => {
            const { consultationId, draftId } = await readyDraft();
            await ownerDb("consultations").where("id", consultationId).update({ status: "no_show" });
            for (const res of [await ai.list(consultationId), await ai.confirm(draftId), await ai.reject(draftId)]) expectError(res, 404, "NotFound");
        });

        it("should show admins and patients the follow-up flag only, never a draft or its text", async () => {
            const consultationId = await ai.book();
            llm.respond = () => ({ ok: true, data: { ...PARSE_ANSWER, urgency: "emergency" }, model: "stub-model", usage: null });
            await ai.tick();
            for (const actor of ["admin", "patient"] as const) {
                const res = await ai.send("get", `/api/consultations/${consultationId}`, actor);
                expect(res.status).toBe(200);
                expect(res.body.data).toMatchObject({ needsAdminFollowup: true, followupReason: "urgent_review" });
                expect(JSON.stringify(res.body)).not.toContain(AI_ANSWER);
                expect(res.body.data).not.toHaveProperty("aiDrafts");
            }
        });
    });

    describe("rate limits", () => {
        const expectLimited = (res: Response): void => {
            expectError(res, 429, "RateLimited");
            expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
        };

        it("should allow 10 summary requests a minute per doctor and refuse the 11th", async () => {
            const consultationId = await ai.seedSlot();
            for (let index = 0; index < 10; index += 1) expect((await ai.summaries(consultationId)).status).toBe(202);
            expectLimited(await ai.summaries(consultationId));
            expect(await ai.drafts()).toHaveLength(1);
            expect(await ai.actions()).toEqual(["ai_draft.requested"]);

            await h.seedDoctor(OTHER_DOCTOR);
            const theirs = await ai.seedSlot({ doctor_user_id: OTHER_DOCTOR });
            expect((await ai.summaries(theirs, "otherDoctor")).status).toBe(202);
        });

        it("should allow 100 summary requests a day per doctor and refuse the 101st with a long Retry-After", async () => {
            const consultationId = await ai.seedSlot();
            for (let index = 0; index < 100; index += 1) {
                if (index % 10 === 0) await flushByPrefix(["rl:ai-summary-user-min:"]);
                expect((await ai.summaries(consultationId)).status).toBe(202);
            }
            await flushByPrefix(["rl:ai-summary-user-min:"]);
            const limited = await ai.summaries(consultationId);
            expectLimited(limited);
            expect(Number(limited.headers["retry-after"])).toBeGreaterThan(3_600);
        });

        it("should allow 120 draft reads a minute per doctor and audit nothing for the refused one", async () => {
            const { consultationId } = await readyDraft();
            for (let index = 0; index < 120; index += 1) expect((await ai.list(consultationId)).status).toBe(200);
            expectLimited(await ai.list(consultationId));
            expect(await h.audits("ai_draft.read")).toHaveLength(120);
        });

        it("should share one bucket of 30 reviews a minute between confirm and reject", async () => {
            const { draftId } = await readyDraft();
            const { draftId: untouched } = await readyDraft();
            expect((await ai.confirm(draftId)).status).toBe(200);
            for (let index = 0; index < 14; index += 1) {
                expect((await ai.confirm(draftId)).status).toBe(409);
                expect((await ai.reject(draftId)).status).toBe(409);
            }
            expect((await ai.reject(draftId)).status).toBe(409);
            expectLimited(await ai.reject(untouched));
            expectLimited(await ai.confirm(untouched));
            expect(await ai.draft(untouched)).toMatchObject({ status: "ready" });
        });
    });

    describe("review races and unreviewable drafts", () => {
        it.each([
            ["two confirms", "confirm", "confirm"],
            ["a confirm and a reject", "confirm", "reject"],
        ] as const)("should apply exactly one of %s sent together", async (_name, first, second) => {
            for (let round = 0; round < 5; round += 1) {
                const { draftId } = await readyDraft();
                const both = await Promise.all([ai[first](draftId), ai[second](draftId)]);
                expect(both.map((res) => res.status).sort()).toEqual([200, 409]);
                const winner = both.find((res) => res.status === 200) as Response;
                expectError(both.find((res) => res.status === 409) as Response, 409, "InvalidTransition");
                expect((await ai.draft(draftId)).status).toBe(winner.body.data.status);
                expect(await ownerDb("audit_logs").where({ entity_type: "ai_draft", entity_id: draftId })).toHaveLength(1);
            }
        });

        it("should refuse a review while the worker is still generating, and accept it once the draft is ready", async () => {
            const consultationId = await ai.seedSlot();
            const draftId = await ai.seedJob(consultationId);
            const during: number[] = [];
            llm.respond = async () => {
                during.push((await ai.confirm(draftId)).status, (await ai.reject(draftId)).status);
                return { ok: true, data: PARSE_ANSWER, model: "stub-model", usage: null };
            };
            await ai.tick();
            expect(during).toEqual([409, 409]);
            expect((await ai.confirm(draftId)).status).toBe(200);
        });

        it.each([
            ["failed", { status: "failed", content: null }],
            ["skipped", { status: "skipped", content: null }],
            ["purged", { status: "ready", content: null, content_purged_at: new Date() }],
        ])("should refuse to review a %s draft and write no read row for it", async (_name, shape) => {
            const { consultationId, draftId } = await readyDraft(shape);
            expectError(await ai.confirm(draftId), 409, "InvalidTransition");
            expectError(await ai.reject(draftId), 409, "InvalidTransition");
            const listed = await ai.list(consultationId);
            expect(listed.body.data[0]).toMatchObject({ id: draftId, content: null });
            expect(await ai.actions()).toEqual([]);
        });

        it("should return no text when the read cannot be audited, and keep no summary job when its request cannot be", async () => {
            const { consultationId, draftId } = await readyDraft();
            await withFailingAudit("ai_draft.read", async () => { expectError(await ai.list(consultationId), 500, "InternalError"); });
            await withFailingAudit("ai_draft.confirmed", async () => { expectError(await ai.confirm(draftId), 500, "InternalError"); });
            await withFailingAudit("ai_draft.requested", async () => { expectError(await ai.summaries(consultationId), 500, "InternalError"); });
            expect(await ai.drafts()).toHaveLength(1);
            expect(await ai.draft(draftId)).toMatchObject({ status: "ready", reviewed_at: null });
            expect(await ai.actions()).toEqual([]);
        });

        it("should stamp the reviewer, the request id on the audit row, and copy nothing into a record", async () => {
            const { draftId } = await readyDraft();
            const requestId = randomUUID();
            const res = await ai.confirm(draftId).set("X-Request-Id", requestId);
            expect(res.status).toBe(200);
            const [audit] = await h.audits("ai_draft.confirmed");
            expect(audit).toMatchObject({ actor_user_id: DOCTOR, actor_role: "doctor", entity_type: "ai_draft", request_id: requestId });
            expect(await ownerDb("medical_records").select("id")).toHaveLength(0);
        });
    });

    describe("booking concurrency with AI on", () => {
        it("should give one 201 and one 409 for one slot, with exactly one parse job and one requested audit", async () => {
            const payload = bookingBody({ complaintText: AI_COMPLAINT });
            const attempt = (actor: Actor) => ai.send("post", "/api/consultations", actor, payload).set("Idempotency-Key", randomUUID());
            const both = await Promise.all([attempt("patient"), attempt("otherPatient")]);
            expect(both.map((res) => res.status).sort()).toEqual([201, 409]);
            expect(await ai.drafts()).toHaveLength(1);
            expect(await h.audits("ai_draft.requested")).toHaveLength(1);
        });
    });

    describe("pagination", () => {
        const seedFailed = async (consultationId: number, count: number, createdAt: string): Promise<number[]> => {
            const ids: number[] = [];
            for (let index = 0; index < count; index += 1) {
                ids.push(await ai.seedJob(consultationId, { kind: "pre_consultation_summary", status: "failed", requested_by_user_id: DOCTOR, created_at: createdAt }));
            }
            return ids;
        };
        const idsOf = (res: Response): number[] => (res.body.data as Array<{ id: number }>).map((draft) => draft.id);

        it("should reach page 2 on the default sort when every row has the same created_at", async () => {
            const consultationId = await ai.seedSlot();
            const ids = await seedFailed(consultationId, 23, "2030-01-01T00:00:00.000000Z");
            const first = await ai.list(consultationId);
            expectPaginationMeta(first.body.meta);
            expect(first.body.meta).toMatchObject({ count: 20, hasMore: true });
            const second = await ai.list(consultationId, `?cursor=${first.body.meta.nextCursor as string}`);
            expect(second.body.meta).toMatchObject({ count: 3, hasMore: false, nextCursor: null });
            expect([...idsOf(first), ...idsOf(second)]).toEqual([...ids].reverse());
        });

        it("should report no next page when the rows exactly fill one, and not lose rows microseconds apart", async () => {
            const consultationId = await ai.seedSlot();
            const [older] = await seedFailed(consultationId, 1, "2030-01-01T00:00:00.000001Z");
            const [newer] = await seedFailed(consultationId, 1, "2030-01-01T00:00:00.000002Z");
            expect((await ai.list(consultationId, "?limit=2")).body.meta).toMatchObject({ count: 2, hasMore: false, nextCursor: null });
            const first = await ai.list(consultationId, "?limit=1");
            const second = await ai.list(consultationId, `?limit=1&cursor=${first.body.meta.nextCursor as string}`);
            expect([...idsOf(first), ...idsOf(second)]).toEqual([newer, older]);
            expect((await ai.list(consultationId, "?limit=101")).status).toBe(400);
        });

        it("should never list another consultation's drafts", async () => {
            const { consultationId, draftId } = await readyDraft();
            await readyDraft();
            expect(idsOf(await ai.list(consultationId))).toEqual([draftId]);
        });
    });

    describe("contract conformance", () => {
        const required = (schema: string): string[] => [...(inlineLists(schemaBlock(schema), "required")[0] ?? [])].sort();
        const declared = (path: string, method: "get" | "post" | "patch", res: Response, status: number): void => {
            expect(res.status).toBe(status);
            expect(contractResponseCodes(path, method)).toContain(String(status));
        };

        it("should answer each operation with a declared status and the declared shapes", async () => {
            const consultationId = await ai.book();
            const requested = await ai.summaries(consultationId);
            declared(SUMMARIES, "post", requested, 202);
            await ai.tick();

            const listed = await ai.list(consultationId);
            declared(DRAFTS, "get", listed, 200);
            const drafts = expectSuccessEnvelope(listed.body) as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
            expect(drafts).toHaveLength(2);
            for (const draft of drafts) expect(Object.keys(draft).sort()).toEqual(required("AiDraft"));
            const [summary, parse] = drafts;
            expect(Object.keys(parse?.content as object).sort()).toEqual(required("ComplaintParseContent"));
            expect(Object.keys(parse?.content.symptoms[0] as object).sort()).toEqual(["duration", "name", "severity"]);
            expect(Object.keys(summary?.content as object).sort()).toEqual(required("ConsultationSummaryContent"));

            const confirmed = await ai.confirm(parse?.id as number);
            declared(CONFIRM, "patch", confirmed, 200);
            expect(Object.keys(expectSuccessEnvelope(confirmed.body) as object).sort()).toEqual(required("AiDraft"));
            const rejected = await ai.reject(summary?.id as number);
            declared(REJECT, "patch", rejected, 200);
            declared(CONFIRM, "patch", await ai.confirm(parse?.id as number), 409);
            declared(REJECT, "patch", await ai.reject(parse?.id as number), 409);
        });

        it("should serve a summary with history whose entries match the declared item shape", async () => {
            const past = await seedCompleted(h);
            await ownerDb("medical_records").insert({ consultation_id: past, patient_user_id: PATIENT, doctor_user_id: DOCTOR, chief_complaint: "SYNTHETIC visit",
                created_at: new Date("2029-05-05T10:00:00Z"), updated_at: new Date("2029-05-05T10:00:00Z"), locked_at: new Date("2029-05-06T10:00:00Z") });
            const consultationId = await ai.seedSlot();
            await ai.summaries(consultationId);
            await ai.tick();
            const res = await ai.list(consultationId);
            const [entry] = res.body.data[0].content.history as Array<Record<string, unknown>>;
            expect(Object.keys(entry ?? {}).sort()).toEqual(["points", "recordId", "recordedAt"]);
            expect(entry?.recordedAt).toBe("2029-05-05T10:00:00.000Z");
        });

        it("should declare every error status the four routes were seen to answer", async () => {
            const { consultationId, draftId } = await readyDraft();
            const stranger = await h.signFor(STRANGER_DOCTOR, "doctor");
            const routes = [["post", SUMMARIES], ["get", DRAFTS], ["patch", CONFIRM], ["patch", REJECT]] as const;
            for (const [token, status] of [[h.tokens.admin, 403], [stranger, 404]] as const) {
                const answers = await Promise.all(allRoutes(token, consultationId, draftId));
                routes.forEach(([method, path], index) => declared(path, method, answers[index] as Response, status));
            }
            declared(SUMMARIES, "post", await ai.summaries(consultationId, null), 401);
            declared(DRAFTS, "get", await ai.list(consultationId, "?limit=0"), 400);
            declared(SUMMARIES, "post", await ai.send("post", `/api/consultations/${consultationId}/ai-summaries`, "doctor", { note: "x" }), 400);
            ai.build({ AI_PROVIDER: "off" });
            declared(SUMMARIES, "post", await ai.summaries(consultationId), 503);
        });
    });
});
