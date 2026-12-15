import type { Knex } from "knex";

/** The index behind the per-patient cap on parse jobs queued by booking (ai-assist spec 2.6 and 3.8.2). */
export async function up(knex: Knex): Promise<void> {
    // SELECT COUNT(*) FROM ai_drafts WHERE requested_by_user_id = $1 AND kind = 'complaint_parse' AND created_at > NOW() - interval '24 hours'
    await knex.raw(`CREATE INDEX idx_ai_drafts_parse_requester_created_at ON ai_drafts (requested_by_user_id, created_at)
        WHERE kind = 'complaint_parse'`);
}

export async function down(knex: Knex): Promise<void> {
    await knex.raw("DROP INDEX IF EXISTS idx_ai_drafts_parse_requester_created_at");
}
