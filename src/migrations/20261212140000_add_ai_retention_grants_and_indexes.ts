import type { Knex } from "knex";

/**
 * AI retention (ai-assist spec 2.4, ADR 0036). The `DELETE` grant on `ai_usage_daily` is the recorded exception to "soft delete only":
 * the rows are counters with no ids of people and no text. `ai_drafts` gets no `DELETE`: retention only erases `content`.
 */
export async function up(knex: Knex): Promise<void> {
    await knex.raw(`GRANT DELETE ON ai_usage_daily TO vcare_app;`);
    // Purge of never-confirmed text:
    //   SELECT d.id FROM ai_drafts d JOIN consultations c ON c.id = d.consultation_id
    //   WHERE d.status IN ('ready', 'rejected') AND d.content IS NOT NULL AND c.ends_at < $1
    //   ORDER BY d.consultation_id, d.id LIMIT $2 FOR UPDATE OF d SKIP LOCKED
    await knex.raw(`CREATE INDEX idx_ai_drafts_unconfirmed_content ON ai_drafts (consultation_id)
        WHERE content IS NOT NULL AND status IN ('ready', 'rejected');`);
    // Purge of confirmed text:
    //   SELECT id FROM ai_drafts WHERE status = 'confirmed' AND content IS NOT NULL AND reviewed_at < $1
    //   ORDER BY reviewed_at, id LIMIT $2 FOR UPDATE SKIP LOCKED
    await knex.raw(`CREATE INDEX idx_ai_drafts_confirmed_reviewed_at ON ai_drafts (reviewed_at)
        WHERE status = 'confirmed' AND content IS NOT NULL;`);
}

export async function down(knex: Knex): Promise<void> {
    await knex.raw(`DROP INDEX IF EXISTS idx_ai_drafts_confirmed_reviewed_at;`);
    await knex.raw(`DROP INDEX IF EXISTS idx_ai_drafts_unconfirmed_content;`);
    await knex.raw(`REVOKE DELETE ON ai_usage_daily FROM vcare_app;`);
}
