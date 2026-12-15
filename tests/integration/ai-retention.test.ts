/**
 * The `ai-retention` loop against real Postgres as `care_app` (ai-assist spec 3.10, ADR 0036; AI-R21 and AI-R22): the 30-day,
 * 6-year and 2-year edges, which clock erases what, the audit row in the same transaction, concurrent workers, and the migration.
 */
import type { Knex } from "knex";
import { expiredConfirmedDraftsQuery, expiredUnconfirmedDraftsQuery } from "../../src/app/ai-assist/repository/ai-drafts.repo";
import { AiRetentionService } from "../../src/app/ai-assist/service/ai-retention.service";
import { AiDraftStatus } from "../../src/app/ai-assist/enums";
import { AuditRecorder } from "../../src/lib/audit/audit";
import { createKnex, db } from "../../src/lib/knex/knex";
import { logger } from "../../src/lib/logger/logger";
import type { TickOutcome } from "../../src/lib/worker/types";
import * as retentionMigration from "../../src/migrations/20261212140000_add_ai_retention_grants_and_indexes";
import { buildWorkerLoops } from "../../src/worker-loops";
import { capturedAtDebug, useAiDraftsHarness } from "../helpers/ai-drafts-harness";
import type { DraftRow } from "../helpers/ai-drafts-harness";
import { DAY, DOCTOR, HOUR, MINUTE, PATIENT } from "../helpers/consultations-harness";
import { ownerDb } from "../helpers/db";
import { expectNoSensitiveStrings } from "../helpers/log-capture";
import { withFailingAudit } from "../helpers/records-fixtures";

jest.setTimeout(120_000);

const TEXT = "SYNTHETIC-DRAFT-TEXT-6201";
const CONTENT = JSON.stringify({ chiefComplaint: TEXT, symptoms: [], mentionedBackground: [], urgency: "routine" });
const LOCK_KEY = 7_311_420_003;

describe("ai-retention loop (integration)", () => {
    const ai = useAiDraftsHarness("ai-retention");
    const { h } = ai;
    let nextDoctor = 0;

    /** The pinned "now" of a case: cutoffs are exact to the millisecond. */
    const NOW = Date.parse("2030-06-15T12:00:00.000Z");
    const thirtyDaysAgo = NOW - 30 * DAY;
    const sixYearsAgo = Date.parse("2024-06-15T12:00:00.000Z");

    const retention = (now = NOW, pool: Knex = db): AiRetentionService =>
        new AiRetentionService({ db: pool, audit: new AuditRecorder({ logger }), logger, timing: { now: () => now } });
    const tick = (now = NOW, pool: Knex = db): Promise<TickOutcome> => retention(now, pool).tick(new AbortController().signal);

    /** A consultation ending at `endsAt`, each for another doctor so intervals never collide. */
    const consultationEnding = (endsAt: number, changes: Record<string, unknown> = {}): Promise<number> => {
        nextDoctor += 1;
        return h.seedConsultation({ doctor_user_id: 8_000 + nextDoctor, starts_at: new Date(endsAt - 30 * MINUTE), ends_at: new Date(endsAt), ...changes });
    };
    const draft = (consultationId: number, status: AiDraftStatus, changes: Record<string, unknown> = {}): Promise<number> => {
        const reviewed = status === AiDraftStatus.Confirmed || status === AiDraftStatus.Rejected;
        const hasContent = reviewed || status === AiDraftStatus.Ready;
        return ai.seedJob(consultationId, {
            status, content: hasContent ? CONTENT : null, attempts: 1, model: "stub-model", prompt_version: "complaint-parse.v1",
            ...(reviewed ? { reviewed_by_user_id: DOCTOR, reviewed_at: new Date(NOW - MINUTE) } : {}), ...changes,
        });
    };
    const confirmedAt = async (reviewedAt: number, endsAt = NOW - DAY): Promise<number> =>
        draft(await consultationEnding(endsAt), AiDraftStatus.Confirmed, { reviewed_at: new Date(reviewedAt) });
    const purgeAudits = (): Promise<DraftRow[]> => h.audits("ai_draft.purged");
    const erased = async (): Promise<number[]> => (await ai.drafts()).filter((row) => row.content_purged_at !== null).map((row) => Number(row.id));
    const kept = async (): Promise<number[]> => (await ai.drafts()).filter((row) => row.content !== null).map((row) => Number(row.id));

    beforeEach(async () => { await ownerDb("ai_usage_daily").delete(); });

    describe("the 30-day edge (never-confirmed text, from the consultation's ends_at)", () => {
        it.each([AiDraftStatus.Ready, AiDraftStatus.Rejected])("should erase a %s draft only once its consultation ended more than 30 days ago", async (status) => {
            const past = await draft(await consultationEnding(thirtyDaysAgo - 1), status);
            const exact = await draft(await consultationEnding(thirtyDaysAgo), status);
            const inside = await draft(await consultationEnding(thirtyDaysAgo + 1), status);

            await expect(tick()).resolves.toBe("done");

            expect(await erased()).toEqual([past]);
            expect(await kept()).toEqual([exact, inside]);
        });

        it("should keep a draft of a consultation booked far ahead however old the draft is", async () => {
            const id = await draft(await consultationEnding(NOW + 55 * DAY), AiDraftStatus.Ready, { created_at: new Date(NOW - 200 * DAY) });
            await tick();
            expect(await kept()).toEqual([id]);
            expect(await purgeAudits()).toEqual([]);
        });

        it("should erase the text of cancelled and soft-deleted consultations on the same clock", async () => {
            const cancelledPast = await draft(await consultationEnding(thirtyDaysAgo - HOUR, { status: "cancelled", cancelled_at: new Date(), cancelled_by: "admin" }),
                AiDraftStatus.Ready);
            const deletedPast = await draft(await consultationEnding(thirtyDaysAgo - HOUR, { deleted_at: new Date() }), AiDraftStatus.Rejected);
            const cancelledAhead = await draft(await consultationEnding(NOW + 10 * DAY, { status: "cancelled", cancelled_at: new Date(), cancelled_by: "admin" }),
                AiDraftStatus.Ready);

            await tick();

            expect(await erased()).toEqual([cancelledPast, deletedPast]);
            expect(await kept()).toEqual([cancelledAhead]);
        });
    });

    describe("the 6-year edge (confirmed text, from the review)", () => {
        it("should erase confirmed text only once it was reviewed more than 6 years ago", async () => {
            const past = await confirmedAt(sixYearsAgo - 1);
            const exact = await confirmedAt(sixYearsAgo);
            const inside = await confirmedAt(sixYearsAgo + 1);

            await tick();

            expect(await erased()).toEqual([past]);
            expect(await kept()).toEqual([exact, inside]);
        });

        it("should use the review date for confirmed text and ends_at for everything else", async () => {
            // Old consultation, recent confirmation: kept, although an unconfirmed draft there would have gone years ago.
            const confirmedRecently = await confirmedAt(NOW - 40 * DAY, NOW - 700 * DAY);
            // Old confirmation on a consultation that only just ended: erased.
            const confirmedLongAgo = await confirmedAt(sixYearsAgo - DAY, NOW - HOUR);
            const rejectedJustNow = await draft(await consultationEnding(thirtyDaysAgo - DAY), AiDraftStatus.Rejected);

            await tick();

            expect(await erased()).toEqual([confirmedLongAgo, rejectedJustNow]);
            expect(await kept()).toEqual([confirmedRecently]);
        });
    });

    it("should keep the row, its provenance and its reviewer, and audit each erasure once", async () => {
        const consultationId = await consultationEnding(thirtyDaysAgo - DAY);
        const rejected = await draft(consultationId, AiDraftStatus.Rejected, { input_tokens: 100, output_tokens: 50, is_red_flag: true });
        const confirmed = await confirmedAt(sixYearsAgo - DAY);
        const others = [];
        for (const status of [AiDraftStatus.Pending, AiDraftStatus.Failed, AiDraftStatus.Skipped]) others.push(await draft(consultationId, status));
        const before = await ai.drafts();

        await tick();

        const after = await ai.drafts();
        expect(after).toHaveLength(before.length);
        for (const row of after) {
            const original = before.find((candidate) => candidate.id === row.id) as DraftRow;
            if (others.includes(Number(row.id))) {
                expect(row).toEqual(original);
                continue;
            }
            expect(row.content_purged_at).not.toBeNull();
            expect(row).toEqual({ ...original, content: null, content_purged_at: row.content_purged_at, updated_at: row.updated_at });
        }
        const audits = await purgeAudits();
        expect(audits.map((audit) => [Number(audit.entity_id), audit.entity_type, audit.actor_role, audit.actor_user_id, audit.metadata])).toEqual([
            [rejected, "ai_draft", "system", null, { consultationId, kind: "complaint_parse", rule: "unconfirmed_expired" }],
            [confirmed, "ai_draft", "system", null, expect.objectContaining({ rule: "confirmed_expired" })],
        ]);
        expect(JSON.stringify(audits)).not.toContain(TEXT);

        // A second run finds nothing left and writes nothing.
        await tick();
        expect(await purgeAudits()).toHaveLength(2);
        expect(await ai.drafts()).toEqual(after);
    });

    it("should keep every text when the audit row cannot be written, and erase it at a later tick", async () => {
        const id = await draft(await consultationEnding(thirtyDaysAgo - DAY), AiDraftStatus.Ready);

        await withFailingAudit("ai_draft.purged", async () => {
            await expect(tick()).resolves.toBe("incomplete");
        });
        expect(await kept()).toEqual([id]);
        expect((await ai.draft(id)).content_purged_at).toBeNull();
        expect(await purgeAudits()).toEqual([]);

        await tick();
        expect(await erased()).toEqual([id]);
    });

    it("should still erase confirmed text and old usage rows when the unconfirmed step fails", async () => {
        const unconfirmed = await draft(await consultationEnding(thirtyDaysAgo - DAY), AiDraftStatus.Ready);
        const confirmed = await confirmedAt(sixYearsAgo - DAY);
        await ownerDb("ai_usage_daily").insert({ usage_date: "2020-01-01", feature: "triage", requests: 1, failures: 0, input_tokens: 1, output_tokens: 1 });

        // Only the audit row of the unconfirmed rule is refused, so only that step fails.
        await ownerDb.raw(`ALTER TABLE audit_logs ADD CONSTRAINT chk_test_unconfirmed_purge
            CHECK (NOT (action = 'ai_draft.purged' AND metadata->>'rule' = 'unconfirmed_expired')) NOT VALID`);
        try {
            await expect(tick()).resolves.toBe("incomplete");
        } finally {
            await ownerDb.raw("ALTER TABLE audit_logs DROP CONSTRAINT chk_test_unconfirmed_purge");
        }
        expect(await kept()).toEqual([unconfirmed]);
        expect(await erased()).toEqual([confirmed]);
        expect(await ownerDb("ai_usage_daily").select("*")).toEqual([]);

        await expect(tick()).resolves.toBe("done");
        expect(await erased()).toEqual([unconfirmed, confirmed]);
    });

    it("should show a purged draft without text, record no read of it and refuse to confirm it", async () => {
        const consultationId = await h.seedConsultation({ status: "completed", starts_at: new Date(Date.now() - 31 * DAY - HOUR),
            ends_at: new Date(Date.now() - 31 * DAY) });
        const id = await draft(consultationId, AiDraftStatus.Ready);

        await tick(Date.now());

        const listed = await ai.list(consultationId);
        expect(listed.status).toBe(200);
        expect(listed.body.data).toEqual([expect.objectContaining({ id, status: "ready", content: null, contentPurgedAt: expect.any(String) })]);
        expect(await h.audits("ai_draft.read")).toEqual([]);
        const confirmed = await ai.confirm(id);
        expect(confirmed.status).toBe(409);
        expect(confirmed.body.error.code).toBe("InvalidTransition");
    });

    describe("usage counters (2 years)", () => {
        const row = (usageDate: string, feature = "triage") =>
            ({ usage_date: usageDate, feature, requests: 1, failures: 0, input_tokens: 1, output_tokens: 1 });
        const dates = async (): Promise<string[]> => {
            const result = await ownerDb.raw<{ rows: Array<{ d: string }> }>("SELECT usage_date::text AS d FROM ai_usage_daily ORDER BY usage_date, feature");
            return result.rows.map((entry) => entry.d);
        };

        it("should delete only rows dated before the same UTC day 2 years ago", async () => {
            await ownerDb("ai_usage_daily").insert([
                row("2020-01-01"), row("2028-06-14"), row("2028-06-14", "complaint_parse"), row("2028-06-15"), row("2028-06-16"), row("2030-06-15"),
            ]);
            await tick();
            expect(await dates()).toEqual(["2028-06-15", "2028-06-16", "2030-06-15"]);
        });

        it("should count the edge in UTC days, whatever the hour", async () => {
            await ownerDb("ai_usage_daily").insert([row("2028-06-14"), row("2028-06-15")]);
            await tick(Date.parse("2030-06-15T23:59:59.999Z"));
            expect(await dates()).toEqual(["2028-06-15"]);
        });
    });

    describe("batches and workers", () => {
        async function manyExpired(count: number): Promise<void> {
            const consultationId = await consultationEnding(thirtyDaysAgo - DAY);
            await ownerDb.raw(
                `INSERT INTO ai_drafts (consultation_id, kind, status, content, is_red_flag, attempts, output_rejections, next_attempt_at,
                                        requested_by_user_id, reviewed_by_user_id, reviewed_at)
                 SELECT ?, 'complaint_parse', 'rejected', ?::jsonb, FALSE, 1, 0, NOW(), ?, ?, NOW() FROM generate_series(1, ?)`,
                [consultationId, CONTENT, PATIENT, DOCTOR, count],
            );
        }
        const auditsPerDraft = async (): Promise<{ total: number; distinct: number }> => {
            const result = await ownerDb.raw<{ rows: Array<{ total: number; distinct: number }> }>(
                `SELECT count(*)::int AS total, count(DISTINCT entity_id)::int AS "distinct" FROM audit_logs WHERE action = 'ai_draft.purged'`);
            return result.rows[0] as { total: number; distinct: number };
        };

        it("should work through more than one batch in one tick", async () => {
            await manyExpired(1_001);
            await expect(tick()).resolves.toBe("done");
            expect(await kept()).toEqual([]);
            expect(await auditsPerDraft()).toEqual({ total: 1_001, distinct: 1_001 });
        });

        it("should erase and audit every draft exactly once when two workers tick at the same time", async () => {
            await manyExpired(1_200);
            const second = createKnex({ url: process.env.DATABASE_URL ?? "", poolMax: 2, statementTimeoutMs: 5_000, applicationName: "care-worker" });
            try {
                const outcomes = await Promise.all([tick(), tick(NOW, second)]);
                expect(outcomes).toContain("done");
                expect(await kept()).toEqual([]);
                expect(await auditsPerDraft()).toEqual({ total: 1_200, distinct: 1_200 });
            } finally {
                await second.destroy();
            }
        });

        it("should do nothing while another session holds the purge lock", async () => {
            const id = await draft(await consultationEnding(thirtyDaysAgo - DAY), AiDraftStatus.Ready);
            await ownerDb.transaction(async (trx) => {
                await trx.raw("SELECT pg_advisory_xact_lock(?)", [LOCK_KEY]);
                await expect(tick()).resolves.toBe("incomplete");
            });
            expect(await kept()).toEqual([id]);
        });

        it("should skip a draft another transaction has locked, without waiting, and erase it next time", async () => {
            const held = await draft(await consultationEnding(thirtyDaysAgo - DAY), AiDraftStatus.Ready);
            const free = await draft(await consultationEnding(thirtyDaysAgo - DAY), AiDraftStatus.Ready);
            await ownerDb.transaction(async (trx) => {
                await trx("ai_drafts").where("id", held).forUpdate().select("id");
                await expect(tick()).resolves.toBe("done");
            });
            expect(await erased()).toEqual([free]);
            await tick();
            expect(await erased()).toEqual([held, free]);
        });
    });

    it("should run as care-worker builds it with AI off, logging counts and no draft text", async () => {
        const id = await draft(await consultationEnding(Date.now() - 31 * DAY), AiDraftStatus.Ready);
        const loop = buildWorkerLoops({ env: { ...ai.env(), AI_PROVIDER: "off" }, db, redis: {} as never, logger, storage: {} as never, identity: {} as never,
            llm: ai.llm }).find((candidate) => candidate.name === "ai-retention");

        const logs = await capturedAtDebug(async () => {
            await expect(loop?.tick(new AbortController().signal)).resolves.toBe("done");
        });

        expect(await erased()).toEqual([id]);
        expect(ai.llm.calls).toHaveLength(0);
        expect(logs.lines().find((line) => line.message === "ai_retention_completed")).toMatchObject({ unconfirmedPurged: 1, confirmedPurged: 0 });
        expectNoSensitiveStrings(logs, [TEXT]);
    });

    it("should be able to read both purge queries from their partial indexes", async () => {
        const plan = async (query: Knex.Raw, trx: Knex.Transaction): Promise<string> => {
            const { sql, bindings } = query.toSQL().toNative();
            const result = await trx.raw<{ rows: unknown[] }>(`EXPLAIN (FORMAT JSON) ${sql.replace(/\$\d+/g, "?")}`, [...bindings] as Knex.RawBinding[]);
            return JSON.stringify(result.rows);
        };
        await db.transaction(async (trx) => {
            await trx.raw("SET LOCAL enable_seqscan = off");
            expect(await plan(expiredUnconfirmedDraftsQuery(new Date(NOW), 500, trx), trx)).toContain("idx_ai_drafts_unconfirmed_content");
            expect(await plan(expiredConfirmedDraftsQuery(new Date(NOW), 500, trx), trx)).toContain("idx_ai_drafts_confirmed_reviewed_at");
        });
    });

    it("should step the retention migration down (no DELETE, no purge indexes) and up again", async () => {
        const migrator = createKnex({ url: process.env.MIGRATION_DATABASE_URL ?? "", poolMax: 1, statementTimeoutMs: null, applicationName: "care-migrate" });
        const state = async (): Promise<{ deletes: boolean; indexes: string[] }> => {
            const result = await migrator.raw<{ rows: Array<{ deletes: boolean; indexes: string[] | null }> }>(
                `SELECT has_table_privilege('vcare_app', 'ai_usage_daily', 'DELETE') AS deletes,
                        (SELECT array_agg(indexname::text ORDER BY indexname) FROM pg_indexes WHERE schemaname = 'public'
                          AND indexname IN ('idx_ai_drafts_confirmed_reviewed_at', 'idx_ai_drafts_unconfirmed_content')) AS indexes`);
            return { deletes: result.rows[0]?.deletes ?? false, indexes: result.rows[0]?.indexes ?? [] };
        };
        const applied = { deletes: true, indexes: ["idx_ai_drafts_confirmed_reviewed_at", "idx_ai_drafts_unconfirmed_content"] };
        try {
            expect(await state()).toEqual(applied);
            try {
                await retentionMigration.down(migrator);
                expect(await state()).toEqual({ deletes: false, indexes: [] });
                await expect(db("ai_usage_daily").delete()).rejects.toMatchObject({ code: "42501" });
            } finally {
                await retentionMigration.up(migrator);
            }
            expect(await state()).toEqual(applied);
        } finally {
            await migrator.destroy();
        }
    });
});
