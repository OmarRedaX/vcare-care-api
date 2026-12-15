import type { Knex } from "knex";
import { inject, injectable } from "tsyringe";
import type { Env } from "../../../lib/config/types";
import { TOKENS } from "../../../lib/di/tokens";
import type { LlmUsage } from "../../../lib/llm/types";
import type { Logger } from "../../../lib/logger/logger";
import type { Clock } from "../../../lib/types/types";
import { localDateOf } from "../../../pkg/slots/local-date";
import type { AiFeature } from "../enums";
import { incrementUsage, sumTokensForDay } from "../repository/ai-usage.repo";

/**
 * The daily token budget and the usage counters (ADR 0035). The budget is check-then-call with no reservation, so it can be
 * overshot by the calls already in flight; a call that reports no usage is not counted.
 */
@injectable()
export class AiBudgetService {
    constructor(
        @inject(TOKENS.Db) private readonly db: Knex,
        @inject(TOKENS.Env) private readonly env: Env,
        @inject(TOKENS.Clock) private readonly clock: Clock,
        @inject(TOKENS.Logger) private readonly logger: Logger,
    ) {}

    /** Whether today's (UTC) tokens have reached `AI_DAILY_TOKEN_BUDGET`. */
    async isSpent(conn: Knex): Promise<boolean> {
        const used = await sumTokensForDay(this.today(), conn);
        const budget = this.env.AI_DAILY_TOKEN_BUDGET;
        this.logger.metric("ai_budget_used_ratio", budget === 0 ? 1 : used / budget);
        return used >= budget;
    }

    /** One request about to be sent; inside the transaction that writes its audit row. */
    async recordRequest(trx: Knex.Transaction, feature: AiFeature): Promise<void> {
        await incrementUsage({ usageDate: this.today(), feature, requests: 1, failures: 0, inputTokens: 0, outputTokens: 0 }, trx);
    }

    /** Tokens and failure after the call. A failed write is logged and never fails the answer. */
    async recordOutcome(feature: AiFeature, usage: LlmUsage | null, failed: boolean): Promise<void> {
        if (usage !== null) {
            this.logger.metric("ai_tokens", usage.inputTokens, { feature, direction: "input" });
            this.logger.metric("ai_tokens", usage.outputTokens, { feature, direction: "output" });
        } else if (!failed) {
            return;
        }
        try {
            await incrementUsage({ usageDate: this.today(), feature, requests: 0, failures: failed ? 1 : 0,
                inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0 }, this.db);
        } catch (error) {
            this.logger.error("ai_usage_write_failed", { feature, error });
        }
    }

    private today(): string {
        return localDateOf(this.clock.now(), "UTC");
    }
}
