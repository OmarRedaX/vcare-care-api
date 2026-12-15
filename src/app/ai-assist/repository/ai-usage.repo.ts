import type { Knex } from "knex";
import { db } from "../../../lib/knex/knex";
import type { AiUsageIncrement } from "../types";

/** Input plus output tokens of one UTC day, all features; served by `uq_ai_usage_daily_usage_date_feature`. */
export async function sumTokensForDay(usageDate: string, conn: Knex = db): Promise<number> {
    const result = await conn.raw<{ rows: Array<{ total: number }> }>(
        "SELECT COALESCE(SUM(input_tokens + output_tokens), 0)::bigint AS total FROM ai_usage_daily WHERE usage_date = ?",
        [usageDate],
    );
    return result.rows[0]?.total ?? 0;
}

/** Adds the counters to the day's row, creating it on the first call. */
export async function incrementUsage(increment: AiUsageIncrement, conn: Knex = db): Promise<void> {
    await conn.raw(
        `INSERT INTO ai_usage_daily (usage_date, feature, requests, failures, input_tokens, output_tokens)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (usage_date, feature) DO UPDATE SET
             requests = ai_usage_daily.requests + EXCLUDED.requests,
             failures = ai_usage_daily.failures + EXCLUDED.failures,
             input_tokens = ai_usage_daily.input_tokens + EXCLUDED.input_tokens,
             output_tokens = ai_usage_daily.output_tokens + EXCLUDED.output_tokens,
             updated_at = NOW()`,
        [increment.usageDate, increment.feature, increment.requests, increment.failures, increment.inputTokens, increment.outputTokens],
    );
}

/**
 * Retention: the one hard `DELETE` of Care's counters (ADR 0036). `WHERE usage_date < $1` is served by
 * `uq_ai_usage_daily_usage_date_feature`. Returns the number of rows removed.
 */
export async function deleteUsageBefore(usageDate: string, conn: Knex = db): Promise<number> {
    return conn("ai_usage_daily").where("usage_date", "<", usageDate).del();
}
