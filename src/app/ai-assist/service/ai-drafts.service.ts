import type { Knex } from "knex";
import { inject, injectable } from "tsyringe";
import { actorFromAuth, AuditRecorder } from "../../../lib/audit/audit";
import type { Env } from "../../../lib/config/types";
import { TOKENS } from "../../../lib/di/tokens";
import { NotFound } from "../../../lib/error/errors";
import { decodeTimestampCursor } from "../../../lib/http/pagination/cursor";
import { buildPage, resolveLimit } from "../../../lib/http/pagination/page";
import { uniqueViolationConstraint } from "../../../lib/knex/pg-errors";
import type { AuthContext } from "../../../lib/types/types";
import { ConsultationStatus } from "../../consultations/enums";
import { ConsultationRowsService } from "../../consultations/service/consultation-rows.service";
import { AI_DRAFT_ENTITY_TYPE, SUMMARY_GENERATION_LIMIT, UQ_AI_DRAFTS_PENDING } from "../constants";
import type { AiDraft } from "../entity/ai-draft.entity";
import { AiAuditAction, AiDraftKind, AiDraftStatus } from "../enums";
import { AiUnavailable, DraftNotReviewable, SummaryConsultationClosed, SummaryLimitReached } from "../errors";
import { countGenerations, findConsultationId, findPending, insertPendingDraft, listDrafts, reviewDraft } from "../repository/ai-drafts.repo";
import type { AiDraftPage, ListAiDraftsQuery } from "../types";
import { AiBudgetService } from "./ai-budget.service";

const SUMMARY_STATUSES: ReadonlySet<ConsultationStatus> = new Set([ConsultationStatus.Booked, ConsultationStatus.Waiting, ConsultationStatus.InProgress]);

/**
 * The doctor's side of the drafts (spec 3.3 to 3.5): request a summary, read, confirm and reject. Every state change and every read of
 * draft text is audited in its own transaction. No provider call happens here. The ownership resolvers already decided who may ask.
 */
@injectable()
export class AiDraftsService {
    constructor(
        @inject(TOKENS.Db) private readonly db: Knex,
        @inject(TOKENS.AuditRecorder) private readonly audit: AuditRecorder,
        @inject(TOKENS.Env) private readonly env: Env,
        @inject(TOKENS.ConsultationRowsService) private readonly consultations: ConsultationRowsService,
        @inject(TOKENS.AiBudgetService) private readonly budget: AiBudgetService,
    ) {}

    /** For the reviewer resolver: ids only. */
    findConsultationId(draftId: number): Promise<number | undefined> {
        return findConsultationId(draftId, this.db);
    }

    /** Queues a summary, or returns the one already pending (no second audit row). The consultation row lock serializes requests. */
    async requestSummary(actor: AuthContext, consultationId: number): Promise<AiDraft> {
        if (this.env.AI_PROVIDER === "off") throw AiUnavailable;
        try {
            return await this.db.transaction(async (trx) => {
                const consultation = await this.consultations.lockForUpdate(consultationId, trx);
                if (consultation === undefined || consultation.doctorUserId !== actor.userId) throw NotFound;
                if (!SUMMARY_STATUSES.has(consultation.status)) throw SummaryConsultationClosed;
                const pending = await findPending(consultationId, AiDraftKind.PreConsultationSummary, trx);
                if (pending !== undefined) return pending;
                if (await countGenerations(consultationId, AiDraftKind.PreConsultationSummary, trx) >= SUMMARY_GENERATION_LIMIT) throw SummaryLimitReached;
                if (await this.budget.isSpent(trx)) throw AiUnavailable;
                const draft = await insertPendingDraft({ consultationId, kind: AiDraftKind.PreConsultationSummary, isRedFlag: false,
                    requestedByUserId: actor.userId }, trx);
                await this.audit.record(trx, { actor: actorFromAuth(actor), action: AiAuditAction.DraftRequested, entityType: AI_DRAFT_ENTITY_TYPE,
                    entityId: draft.id, metadata: { consultationId, kind: draft.kind } });
                return draft;
            });
        } catch (error) {
            // A second writer of the pending row (not expected under the row lock): answer with the row it wrote.
            if (uniqueViolationConstraint(error) !== UQ_AI_DRAFTS_PENDING) throw error;
            const pending = await findPending(consultationId, AiDraftKind.PreConsultationSummary, this.db);
            if (pending === undefined) throw error;
            return pending;
        }
    }

    /** One `ai_draft.read` row per returned draft that carries text, committed before the response is built. Works with AI off. */
    async list(actor: AuthContext, consultationId: number, query: ListAiDraftsQuery): Promise<AiDraftPage> {
        const limit = resolveLimit(query.limit);
        // Decoded before the transaction opens: a malformed cursor is a 400 that touches no table.
        const after = query.cursor === undefined ? null : decodeTimestampCursor(query.cursor);
        return this.db.transaction(async (trx) => {
            const entries = await listDrafts({ consultationId, kind: query.kind ?? null, status: query.status ?? null, after, fetch: limit + 1 }, trx);
            const page = buildPage(entries, limit, (entry) => [entry.cursorTimestamp, entry.draft.id]);
            const items = page.items.map((entry) => entry.draft);
            for (const draft of items) {
                if (draft.content === null) continue;
                await this.audit.record(trx, { actor: actorFromAuth(actor), action: AiAuditAction.DraftRead, entityType: AI_DRAFT_ENTITY_TYPE,
                    entityId: draft.id, metadata: { consultationId, kind: draft.kind } });
            }
            return { items, meta: page.meta };
        });
    }

    confirm(actor: AuthContext, draftId: number): Promise<AiDraft> {
        return this.review(actor, draftId, AiDraftStatus.Confirmed, AiAuditAction.DraftConfirmed);
    }

    reject(actor: AuthContext, draftId: number): Promise<AiDraft> {
        return this.review(actor, draftId, AiDraftStatus.Rejected, AiAuditAction.DraftRejected);
    }

    /** Once, and only for a `ready` draft with text; the text is never edited and nothing is copied into a record. */
    private review(actor: AuthContext, draftId: number, target: AiDraftStatus.Confirmed | AiDraftStatus.Rejected,
        action: AiAuditAction): Promise<AiDraft> {
        return this.db.transaction(async (trx) => {
            const draft = await reviewDraft(draftId, target, actor.userId, trx);
            if (draft === undefined) throw DraftNotReviewable;
            await this.audit.record(trx, { actor: actorFromAuth(actor), action, entityType: AI_DRAFT_ENTITY_TYPE, entityId: draft.id,
                metadata: { consultationId: draft.consultationId, kind: draft.kind } });
            return draft;
        });
    }
}
