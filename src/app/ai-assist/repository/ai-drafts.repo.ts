/**
 * `ai_drafts` access (spec 2.3, 3.9, 3.10). Rows are never deleted, so there is no `deleted_at` filter. Every worker write is guarded on
 * `status = 'pending' AND attempts = $claimed`, so a job that another attempt advanced is never overwritten.
 */
import type { Knex } from "knex";
import { timestampCursorSelect } from "../../../lib/http/pagination/timestamp-cursor";
import { db } from "../../../lib/knex/knex";
import { AI_PARSE_QUEUE_LOCK_CLASS } from "../constants";
import { AiDraft } from "../entity/ai-draft.entity";
import { AiDraftKind, AiDraftStatus } from "../enums";
import type {
    AiDraftListEntry, AiDraftListFilter, AiDraftRow, ExpiredDraftRow, ExpiredDraftText, FailedAttempt, NewAiDraft, ReadyDraft,
} from "../types";

export const AI_DRAFT_COLUMNS = [
    "id", "consultation_id", "kind", "status", "content", "is_red_flag", "model", "prompt_version", "input_tokens", "output_tokens", "attempts",
    "output_rejections", "next_attempt_at", "locked_until", "failure_code", "requested_by_user_id", "reviewed_by_user_id", "reviewed_at",
    "content_purged_at", "created_at", "updated_at",
] as const;

function toEntity(row: AiDraftRow): AiDraft {
    return new AiDraft({
        id: row.id, consultationId: row.consultation_id, kind: row.kind, status: row.status, content: row.content, isRedFlag: row.is_red_flag,
        model: row.model, promptVersion: row.prompt_version, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
        attempts: row.attempts, outputRejections: row.output_rejections, nextAttemptAt: row.next_attempt_at, lockedUntil: row.locked_until,
        failureCode: row.failure_code, requestedByUserId: row.requested_by_user_id, reviewedByUserId: row.reviewed_by_user_id,
        reviewedAt: row.reviewed_at, contentPurgedAt: row.content_purged_at, createdAt: row.created_at, updatedAt: row.updated_at,
    });
}

const later = (conn: Knex, delayMs: number): Knex.Raw => conn.raw("NOW() + make_interval(secs => ?)", [delayMs / 1_000]);

/** A `pending` job due now. A second pending job of the same kind raises 23505 on `uq_ai_drafts_consultation_id_kind_pending`. */
export async function insertPendingDraft(input: NewAiDraft, trx: Knex.Transaction): Promise<AiDraft> {
    const rows: AiDraftRow[] = await trx("ai_drafts").insert({
        consultation_id: input.consultationId, kind: input.kind, status: AiDraftStatus.Pending, is_red_flag: input.isRedFlag, attempts: 0,
        output_rejections: 0, next_attempt_at: trx.fn.now(), requested_by_user_id: input.requestedByUserId,
    }).returning([...AI_DRAFT_COLUMNS]);
    const row = rows[0];
    if (row === undefined) throw new Error("ai_draft_insert_returned_no_row");
    return toEntity(row);
}

/**
 * Serializes the parse jobs one patient queues (two-key advisory lock, its own key space) so that the count that follows cannot be
 * passed by two bookings at once. Held to the end of the booking transaction, and taken last in it.
 */
export async function lockParseQueue(patientUserId: number, trx: Knex.Transaction): Promise<void> {
    await trx.raw("SELECT pg_advisory_xact_lock(?, hashint8(?))", [AI_PARSE_QUEUE_LOCK_CLASS, patientUserId]);
}

/** Parse jobs a patient queued in the last `hours`, whatever their status; served by `idx_ai_drafts_parse_requester_created_at`. */
export function recentParseJobsQuery(patientUserId: number, hours: number, conn: Knex = db): Knex.Raw<{ rows: Array<{ total: number }> }> {
    return conn.raw<{ rows: Array<{ total: number }> }>(
        `SELECT COUNT(*)::int AS total FROM ai_drafts
         WHERE requested_by_user_id = ? AND kind = 'complaint_parse' AND created_at > NOW() - make_interval(hours => ?)`,
        [patientUserId, hours],
    );
}

export async function countRecentParseJobs(patientUserId: number, hours: number, conn: Knex = db): Promise<number> {
    return (await recentParseJobsQuery(patientUserId, hours, conn)).rows[0]?.total ?? 0;
}

/** Whether a parse draft of the consultation carries the red flag (booking keyword hit or model `emergency`). */
export async function hasRedFlaggedParse(consultationId: number, conn: Knex = db): Promise<boolean> {
    const row: Pick<AiDraftRow, "consultation_id"> | undefined = await conn<AiDraftRow>("ai_drafts").select("consultation_id")
        .where("consultation_id", consultationId).where("kind", AiDraftKind.ComplaintParse).where("is_red_flag", true).first();
    return row !== undefined;
}

/** For the ownership resolver: ids only, never the content. */
export async function findConsultationId(id: number, conn: Knex = db): Promise<number | undefined> {
    const row: Pick<AiDraftRow, "consultation_id"> | undefined = await conn<AiDraftRow>("ai_drafts").select("consultation_id").where("id", id).first();
    return row?.consultation_id;
}

/** Served by `uq_ai_drafts_consultation_id_kind_pending`. */
export async function findPending(consultationId: number, kind: AiDraftKind, conn: Knex = db): Promise<AiDraft | undefined> {
    const row = (await conn("ai_drafts").select([...AI_DRAFT_COLUMNS]).where("consultation_id", consultationId).where("kind", kind)
        .where("status", AiDraftStatus.Pending).first()) as AiDraftRow | undefined;
    return row === undefined ? undefined : toEntity(row);
}

/** Non-`skipped` rows of a kind: what counts against the generation cap (a failed generation cost money). */
export async function countGenerations(consultationId: number, kind: AiDraftKind, conn: Knex = db): Promise<number> {
    const result = await conn.raw<{ rows: Array<{ total: number }> }>(
        "SELECT COUNT(*)::int AS total FROM ai_drafts WHERE consultation_id = ? AND kind = ? AND status <> 'skipped'",
        [consultationId, kind],
    );
    return result.rows[0]?.total ?? 0;
}

/** Newest first, keyset on `(created_at, id)`, served by `idx_ai_drafts_consultation_id_created_at_id` (exported for EXPLAIN tests). */
export function listDraftsQuery(filter: AiDraftListFilter, conn: Knex = db): Knex.QueryBuilder {
    const query = conn("ai_drafts").select([...AI_DRAFT_COLUMNS, timestampCursorSelect(conn, "created_at", "created_at_cursor")])
        .where("consultation_id", filter.consultationId);
    if (filter.kind !== null) query.where("kind", filter.kind);
    if (filter.status !== null) query.where("status", filter.status);
    if (filter.after !== null) query.whereRaw("(created_at, id) < (?::timestamptz, ?::bigint)", [filter.after.sortValue, filter.after.id]);
    return query.orderByRaw("created_at DESC, id DESC").limit(filter.fetch);
}

export async function listDrafts(filter: AiDraftListFilter, conn: Knex = db): Promise<AiDraftListEntry[]> {
    const rows = (await listDraftsQuery(filter, conn)) as Array<AiDraftRow & { created_at_cursor: string }>;
    return rows.map((row) => ({ draft: toEntity(row), cursorTimestamp: row.created_at_cursor }));
}

/** Confirm or reject, once: only a `ready` row that still has its text. Zero rows -> `undefined`. The content is never touched. */
export async function reviewDraft(id: number, status: AiDraftStatus.Confirmed | AiDraftStatus.Rejected, reviewerUserId: number,
    trx: Knex.Transaction): Promise<AiDraft | undefined> {
    const rows: AiDraftRow[] = await trx("ai_drafts").where("id", id).where("status", AiDraftStatus.Ready).whereNotNull("content")
        .update({ status, reviewed_by_user_id: reviewerUserId, reviewed_at: trx.fn.now(), updated_at: trx.fn.now() }).returning([...AI_DRAFT_COLUMNS]);
    const row = rows[0];
    return row === undefined ? undefined : toEntity(row);
}

/**
 * The claim (one statement): leases up to `limit` due pending rows, served by `idx_ai_drafts_pending_next_attempt_at`. The rows stay
 * `pending` and no transaction stays open while they are processed.
 */
export function claimDueDraftsQuery(limit: number, leaseSeconds: number, conn: Knex = db): Knex.Raw<{ rows: AiDraftRow[] }> {
    return conn.raw<{ rows: AiDraftRow[] }>(
        `WITH due AS (
            SELECT id FROM ai_drafts
            WHERE status = 'pending' AND next_attempt_at <= NOW() AND (locked_until IS NULL OR locked_until <= NOW())
            ORDER BY next_attempt_at, id
            LIMIT ?
            FOR UPDATE SKIP LOCKED)
        UPDATE ai_drafts d SET locked_until = NOW() + make_interval(secs => ?), updated_at = NOW()
        FROM due WHERE d.id = due.id
        RETURNING ${AI_DRAFT_COLUMNS.map((column) => `d.${column}`).join(", ")}`,
        [limit, leaseSeconds],
    );
}

export async function claimDueDrafts(limit: number, leaseSeconds: number, conn: Knex = db): Promise<AiDraft[]> {
    const result = await claimDueDraftsQuery(limit, leaseSeconds, conn);
    return result.rows.map(toEntity).sort((a, b) => a.id - b.id);
}

/** Age in whole seconds of the oldest `pending` row (due or not); 0 when none is pending. */
export async function oldestPendingAgeSeconds(conn: Knex = db): Promise<number> {
    const result = await conn.raw<{ rows: Array<{ age: number }> }>(
        "SELECT COALESCE(EXTRACT(EPOCH FROM NOW() - MIN(created_at)), 0)::int AS age FROM ai_drafts WHERE status = 'pending'",
    );
    return result.rows[0]?.age ?? 0;
}

function claimed(conn: Knex, id: number, attempts: number): Knex.QueryBuilder {
    return conn("ai_drafts").where("id", id).where("status", AiDraftStatus.Pending).where("attempts", attempts);
}

/** `attempts + 1`, in the transaction that writes the send audit row. The row lock it takes lasts until the commit. */
export async function startAttempt(id: number, attempts: number, trx: Knex.Transaction): Promise<boolean> {
    return await claimed(trx, id, attempts).update({ attempts: attempts + 1, updated_at: trx.fn.now() }) === 1;
}

/** Back to the queue without an outcome; `nextAttempts` hands an unused attempt back. */
export async function releaseDraft(id: number, attempts: number, nextAttempts: number, delayMs: number, conn: Knex = db): Promise<boolean> {
    return await claimed(conn, id, attempts)
        .update({ attempts: nextAttempts, next_attempt_at: later(conn, delayMs), locked_until: null, updated_at: conn.fn.now() }) === 1;
}

/** A job dropped before anything is sent. */
export async function skipDraft(id: number, attempts: number, failureCode: string, trx: Knex.Transaction): Promise<boolean> {
    return await claimed(trx, id, attempts)
        .update({ status: AiDraftStatus.Skipped, failure_code: failureCode, locked_until: null, updated_at: trx.fn.now() }) === 1;
}

/** Records a failed attempt: `failed` when `final`, else `pending` again after the delay. `nextAttempts` counts an attempt that failed before the send. */
export async function failAttempt(id: number, attempts: number, nextAttempts: number, failure: FailedAttempt, conn: Knex = db): Promise<boolean> {
    return await claimed(conn, id, attempts).update({
        status: failure.final ? AiDraftStatus.Failed : AiDraftStatus.Pending, attempts: nextAttempts, failure_code: failure.failureCode,
        output_rejections: failure.outputRejections, locked_until: null, updated_at: conn.fn.now(),
        ...(failure.isRedFlag === true ? { is_red_flag: true } : {}),
        ...(failure.final ? {} : { next_attempt_at: later(conn, failure.retryDelayMs) }),
    }) === 1;
}

export async function storeReadyDraft(id: number, attempts: number, ready: ReadyDraft, trx: Knex.Transaction): Promise<boolean> {
    return await claimed(trx, id, attempts).update({
        status: AiDraftStatus.Ready, content: JSON.stringify(ready.content), is_red_flag: ready.isRedFlag, model: ready.model,
        prompt_version: ready.promptVersion, input_tokens: ready.usage?.inputTokens ?? null, output_tokens: ready.usage?.outputTokens ?? null,
        failure_code: null, locked_until: null, updated_at: trx.fn.now(),
    }) === 1;
}

const toExpired = (row: ExpiredDraftRow): ExpiredDraftText => ({ id: row.id, consultationId: row.consultation_id, kind: row.kind });

/**
 * Never-confirmed text (`ready` or `rejected`) whose consultation ended before the cutoff, served by `idx_ai_drafts_unconfirmed_content`
 * and the consultations PK. The oldest retained draft bounds the consultations read from below, so a batch never walks the whole history.
 * Soft-deleted consultations are included on purpose: their text expires too. Only the draft rows are locked.
 */
export function expiredUnconfirmedDraftsQuery(endedBefore: Date, limit: number, conn: Knex = db): Knex.Raw<{ rows: ExpiredDraftRow[] }> {
    return conn.raw<{ rows: ExpiredDraftRow[] }>(
        `SELECT d.id, d.consultation_id, d.kind FROM ai_drafts d
         JOIN consultations c ON c.id = d.consultation_id
         WHERE d.status IN ('ready', 'rejected') AND d.content IS NOT NULL AND c.ends_at < ?
           AND c.id >= (SELECT MIN(consultation_id) FROM ai_drafts WHERE content IS NOT NULL AND status IN ('ready', 'rejected'))
         ORDER BY d.consultation_id, d.id
         LIMIT ?
         FOR UPDATE OF d SKIP LOCKED`,
        [endedBefore, limit],
    );
}

/** Confirmed text reviewed before the cutoff, served by `idx_ai_drafts_confirmed_reviewed_at`. */
export function expiredConfirmedDraftsQuery(reviewedBefore: Date, limit: number, conn: Knex = db): Knex.Raw<{ rows: ExpiredDraftRow[] }> {
    return conn.raw<{ rows: ExpiredDraftRow[] }>(
        `SELECT id, consultation_id, kind FROM ai_drafts
         WHERE status = 'confirmed' AND content IS NOT NULL AND reviewed_at < ?
         ORDER BY reviewed_at, id
         LIMIT ?
         FOR UPDATE SKIP LOCKED`,
        [reviewedBefore, limit],
    );
}

export async function lockExpiredUnconfirmedDrafts(endedBefore: Date, limit: number, trx: Knex.Transaction): Promise<ExpiredDraftText[]> {
    return (await expiredUnconfirmedDraftsQuery(endedBefore, limit, trx)).rows.map(toExpired);
}

export async function lockExpiredConfirmedDrafts(reviewedBefore: Date, limit: number, trx: Knex.Transaction): Promise<ExpiredDraftText[]> {
    return (await expiredConfirmedDraftsQuery(reviewedBefore, limit, trx)).rows.map(toExpired);
}

/** Erases the text and stamps `content_purged_at`; the row, its provenance and its reviewer stay. The rows are locked by the caller. */
export async function eraseDraftContent(ids: readonly number[], trx: Knex.Transaction): Promise<number> {
    return trx("ai_drafts").whereIn("id", [...ids]).whereNotNull("content")
        .update({ content: null, content_purged_at: trx.fn.now(), updated_at: trx.fn.now() });
}
