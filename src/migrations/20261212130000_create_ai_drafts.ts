import type { Knex } from "knex";

/**
 * ai_drafts: the job queue and the result store of the AI drafts (ai-assist spec 2.3, ADR 0034). `content` is clinical text and is never
 * logged. Rows are never deleted (no `deleted_at`): retention erases only the text. One pending job per consultation and kind.
 */
export async function up(knex: Knex): Promise<void> {
    await knex.raw(`CREATE TABLE ai_drafts (
        id BIGSERIAL PRIMARY KEY,
        consultation_id BIGINT NOT NULL,
        kind VARCHAR(32) NOT NULL,
        status VARCHAR(16) NOT NULL,
        content JSONB,
        is_red_flag BOOLEAN NOT NULL,
        model VARCHAR(128),
        prompt_version VARCHAR(64),
        input_tokens INT,
        output_tokens INT,
        attempts SMALLINT NOT NULL,
        output_rejections SMALLINT NOT NULL,
        next_attempt_at TIMESTAMPTZ NOT NULL,
        locked_until TIMESTAMPTZ,
        failure_code VARCHAR(32),
        requested_by_user_id BIGINT NOT NULL,
        reviewed_by_user_id BIGINT,
        reviewed_at TIMESTAMPTZ,
        content_purged_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT fk_ai_drafts_consultation_id FOREIGN KEY (consultation_id) REFERENCES consultations (id) ON DELETE RESTRICT,
        CONSTRAINT chk_ai_drafts_kind CHECK (kind IN ('complaint_parse', 'pre_consultation_summary')),
        CONSTRAINT chk_ai_drafts_status CHECK (status IN ('pending', 'ready', 'failed', 'skipped', 'confirmed', 'rejected')),
        CONSTRAINT chk_ai_drafts_content_object CHECK (content IS NULL OR jsonb_typeof(content) = 'object'),
        CONSTRAINT chk_ai_drafts_content_size CHECK (content IS NULL OR octet_length(content::text) <= 32768),
        CONSTRAINT chk_ai_drafts_content_status CHECK (content IS NULL OR status IN ('ready', 'confirmed', 'rejected')),
        CONSTRAINT chk_ai_drafts_content_present
            CHECK (status NOT IN ('ready', 'confirmed', 'rejected') OR content IS NOT NULL OR content_purged_at IS NOT NULL),
        CONSTRAINT chk_ai_drafts_content_purged CHECK (content_purged_at IS NULL OR content IS NULL),
        CONSTRAINT chk_ai_drafts_review CHECK ((status IN ('confirmed', 'rejected')) = (reviewed_by_user_id IS NOT NULL AND reviewed_at IS NOT NULL)),
        CONSTRAINT chk_ai_drafts_counters CHECK (attempts BETWEEN 0 AND 3 AND output_rejections BETWEEN 0 AND 2)
    );`);
    await knex.raw(`COMMENT ON TABLE ai_drafts IS 'AI draft jobs and results (ADR 0034). Drafts are advisory until the assigned doctor confirms them.';`);
    await knex.raw(`COMMENT ON COLUMN ai_drafts.content IS 'Clinical text written by a model; never logged, never shown to patients or admins';`);
    await knex.raw(`COMMENT ON COLUMN ai_drafts.requested_by_user_id IS 'Identity user id (no FK): the patient (parse) or the doctor (summary)';`);
    await knex.raw(`COMMENT ON COLUMN ai_drafts.reviewed_by_user_id IS 'Identity user id (no FK): the doctor who confirmed or rejected';`);
    // One pending job per consultation and kind, also the race guard of the summary request:
    //   SELECT ... FROM ai_drafts WHERE consultation_id = $1 AND kind = $2 AND status = 'pending'
    await knex.raw(`CREATE UNIQUE INDEX uq_ai_drafts_consultation_id_kind_pending ON ai_drafts (consultation_id, kind) WHERE status = 'pending';`);
    // FK index; the draft list (WHERE consultation_id = $1 ORDER BY created_at DESC, id DESC, keyset) and the generation count
    //   SELECT COUNT(*) FROM ai_drafts WHERE consultation_id = $1 AND kind = $2 AND status <> 'skipped'
    await knex.raw(`CREATE INDEX idx_ai_drafts_consultation_id_created_at_id ON ai_drafts (consultation_id, created_at, id);`);
    // Worker claim: WHERE status = 'pending' AND next_attempt_at <= NOW() ORDER BY next_attempt_at, id FOR UPDATE SKIP LOCKED
    // (and the queue-age gauge over the pending rows).
    await knex.raw(`CREATE INDEX idx_ai_drafts_pending_next_attempt_at ON ai_drafts (next_attempt_at, id) WHERE status = 'pending';`);
    await knex.raw(`GRANT SELECT, INSERT, UPDATE ON ai_drafts TO vcare_app;`);
    await knex.raw(`GRANT USAGE ON SEQUENCE ai_drafts_id_seq TO vcare_app;`);
}

export async function down(knex: Knex): Promise<void> {
    await knex.raw(`DROP TABLE IF EXISTS ai_drafts;`);
}
