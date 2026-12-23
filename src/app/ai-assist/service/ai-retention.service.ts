import type { TickOutcome } from "../../../lib/worker/types";
import { localDateOf } from "../../../pkg/slots/local-date";
import { utcInstantBefore } from "../../../pkg/utils/time";
import {
    AI_CONFIRMED_RETENTION_YEARS, AI_DRAFT_ENTITY_TYPE, AI_RETENTION_BATCH, AI_RETENTION_LOCK_KEY, AI_UNCONFIRMED_RETENTION_DAYS,
    AI_USAGE_RETENTION_YEARS,
} from "../constants";
import { AiAuditAction, AiPurgeRule } from "../enums";
import { eraseDraftContent, lockExpiredConfirmedDrafts, lockExpiredUnconfirmedDrafts } from "../repository/ai-drafts.repo";
import { deleteUsageBefore } from "../repository/ai-usage.repo";
import type { AiRetentionDeps, LockExpiredDrafts } from "../types";

/**
 * The `ai-retention` loop of `care-worker` (spec 3.10, ADR 0036). Draft text never confirmed is erased 30 days after the
 * consultation's `ends_at`; confirmed text 6 years after the review. Each batch is one transaction that erases the text and writes
 * one `ai_draft.purged` row per draft: a failed audit insert keeps the text. Rows are never deleted. Usage counters older than
 * 2 years are. The three steps fail independently. Runs whatever `AI_PROVIDER` is.
 */
export class AiRetentionService {
    constructor(private readonly deps: AiRetentionDeps) {}

    /** The three steps are independent: one that fails is logged, the others still run and the tick reports `incomplete`. */
    async tick(signal: AbortSignal): Promise<TickOutcome> {
        const { db, logger, timing } = this.deps;
        const now = timing.now();
        const unconfirmed = await this.step(AiPurgeRule.UnconfirmedExpired, () => this.purge(signal, AiPurgeRule.UnconfirmedExpired,
            lockExpiredUnconfirmedDrafts, new Date(utcInstantBefore(now, { days: AI_UNCONFIRMED_RETENTION_DAYS }))));
        const confirmed = await this.step(AiPurgeRule.ConfirmedExpired, () => this.purge(signal, AiPurgeRule.ConfirmedExpired,
            lockExpiredConfirmedDrafts, new Date(utcInstantBefore(now, { years: AI_CONFIRMED_RETENTION_YEARS }))));
        // `null`: another worker holds the purge lock and does this work.
        if (unconfirmed === null || confirmed === null) {
            logger.debug("ai_retention_locked_elsewhere");
            return "incomplete";
        }
        const usageRows = signal.aborted ? 0 : await this.step("usage",
            () => deleteUsageBefore(localDateOf(utcInstantBefore(now, { years: AI_USAGE_RETENTION_YEARS }), "UTC"), db));
        if (unconfirmed === undefined || confirmed === undefined || usageRows === undefined) return "incomplete";
        logger.info("ai_retention_completed", { unconfirmedPurged: unconfirmed, confirmedPurged: confirmed, usageRowsDeleted: usageRows });
        return "done";
    }

    /** `undefined` when the step failed; the failure is logged here so the next step can run. */
    private async step<T>(step: string, run: () => Promise<T>): Promise<T | undefined> {
        try {
            return await run();
        } catch (error) {
            this.deps.logger.error("ai_retention_failed", { step, error });
            return undefined;
        }
    }

    /** Batches until a short one or the loop stops. Returns the drafts purged, or `null` when the lock is held elsewhere. */
    private async purge(signal: AbortSignal, rule: AiPurgeRule, lockExpired: LockExpiredDrafts, cutoff: Date): Promise<number | null> {
        let total = 0;
        while (!signal.aborted) {
            const purged = await this.purgeBatch(rule, lockExpired, cutoff);
            if (purged === null) return null;
            total += purged;
            if (purged < AI_RETENTION_BATCH) break;
        }
        return total;
    }

    private purgeBatch(rule: AiPurgeRule, lockExpired: LockExpiredDrafts, cutoff: Date): Promise<number | null> {
        const { db, audit } = this.deps;
        return db.transaction(async (trx) => {
            const lock = await trx.raw<{ rows: Array<{ locked: boolean }> }>("SELECT pg_try_advisory_xact_lock(?) AS locked", [AI_RETENTION_LOCK_KEY]);
            if (lock.rows[0]?.locked !== true) return null;
            const expired = await lockExpired(cutoff, AI_RETENTION_BATCH, trx);
            if (expired.length === 0) return 0;
            await eraseDraftContent(expired.map((draft) => draft.id), trx);
            for (const draft of expired) {
                await audit.record(trx, { actor: { kind: "system" }, action: AiAuditAction.DraftPurged, entityType: AI_DRAFT_ENTITY_TYPE, entityId: draft.id,
                    metadata: { consultationId: draft.consultationId, kind: draft.kind, rule } });
            }
            return expired.length;
        });
    }
}
