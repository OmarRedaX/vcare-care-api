import type { Knex } from "knex";
import { inject, injectable } from "tsyringe";
import { AuditRecorder } from "../../../lib/audit/audit";
import type { Env } from "../../../lib/config/types";
import { TOKENS } from "../../../lib/di/tokens";
import type { Logger } from "../../../lib/logger/logger";
import { AI_DRAFT_ENTITY_TYPE, AI_PARSE_CAP, AI_PARSE_CAP_WINDOW_HOURS } from "../constants";
import { AiAuditAction, AiDraftKind } from "../enums";
import { countRecentParseJobs, hasRedFlaggedParse, insertPendingDraft, lockParseQueue } from "../repository/ai-drafts.repo";
import type { QueueComplaintParseInput } from "../types";

/**
 * What `consultations` asks of the drafts inside its own transactions: queue the parse job of a booking (a row and its audit row, never
 * a provider call) and whether a parse carries the red flag. It depends only on the env, audit and logger, so `consultations` can
 * inject it without a constructor cycle.
 */
@injectable()
export class AiDraftQueueService {
    constructor(
        @inject(TOKENS.Env) private readonly env: Env,
        @inject(TOKENS.AuditRecorder) private readonly audit: AuditRecorder,
        @inject(TOKENS.Logger) private readonly logger: Logger,
    ) {}

    /** Nothing with `AI_PROVIDER=off`, and nothing past the patient's daily cap: the booking itself is never affected. */
    async queueComplaintParse(trx: Knex.Transaction, input: QueueComplaintParseInput): Promise<void> {
        if (this.env.AI_PROVIDER === "off") return;
        await lockParseQueue(input.patientUserId, trx);
        if (await countRecentParseJobs(input.patientUserId, AI_PARSE_CAP_WINDOW_HOURS, trx) >= AI_PARSE_CAP) {
            this.logger.metric("ai_parse_capped", 1, {});
            return;
        }
        const draft = await insertPendingDraft({ consultationId: input.consultationId, kind: AiDraftKind.ComplaintParse,
            isRedFlag: input.isRedFlag, requestedByUserId: input.patientUserId }, trx);
        await this.audit.record(trx, { actor: input.actor, action: AiAuditAction.DraftRequested, entityType: AI_DRAFT_ENTITY_TYPE,
            entityId: draft.id, metadata: { consultationId: input.consultationId, kind: draft.kind } });
    }

    /** Whatever `AI_PROVIDER` is: drafts made before it was switched off still count. */
    hasRedFlaggedParse(consultationId: number, trx: Knex.Transaction): Promise<boolean> {
        return hasRedFlaggedParse(consultationId, trx);
    }
}
