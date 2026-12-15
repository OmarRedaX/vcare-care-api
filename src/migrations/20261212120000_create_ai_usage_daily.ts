import type { Knex } from "knex";

/**
 * ai_usage_daily: one row of counters per UTC day and AI feature (ai-assist spec 2.1, ADR 0035). No ids of people and no text. It
 * serves the daily token budget and the usage counters. SELECT, INSERT and UPDATE only here; the retention migration (unit U3)
 * adds DELETE (ADR 0036).
 */
export async function up(knex: Knex): Promise<void> {
    await knex.raw(`CREATE TABLE ai_usage_daily (
        id BIGSERIAL PRIMARY KEY,
        usage_date DATE NOT NULL,
        feature VARCHAR(32) NOT NULL,
        requests INT NOT NULL,
        failures INT NOT NULL,
        input_tokens BIGINT NOT NULL,
        output_tokens BIGINT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        -- Budget read: SELECT COALESCE(SUM(input_tokens + output_tokens), 0) FROM ai_usage_daily WHERE usage_date = $1
        -- and the upsert INSERT ... ON CONFLICT (usage_date, feature) DO UPDATE.
        CONSTRAINT uq_ai_usage_daily_usage_date_feature UNIQUE (usage_date, feature),
        CONSTRAINT chk_ai_usage_daily_feature CHECK (feature IN ('triage', 'complaint_parse', 'pre_consultation_summary')),
        CONSTRAINT chk_ai_usage_daily_counters CHECK (requests >= 0 AND failures >= 0 AND input_tokens >= 0 AND output_tokens >= 0)
    );`);
    await knex.raw(`COMMENT ON TABLE ai_usage_daily IS 'Daily AI usage counters per feature (UTC day). No person ids and no text.';`);
    await knex.raw(`COMMENT ON COLUMN ai_usage_daily.usage_date IS 'UTC day, passed by the application clock';`);
    await knex.raw(`GRANT SELECT, INSERT, UPDATE ON ai_usage_daily TO vcare_app;`);
    await knex.raw(`GRANT USAGE ON SEQUENCE ai_usage_daily_id_seq TO vcare_app;`);
}

export async function down(knex: Knex): Promise<void> {
    await knex.raw(`DROP TABLE IF EXISTS ai_usage_daily;`);
}
