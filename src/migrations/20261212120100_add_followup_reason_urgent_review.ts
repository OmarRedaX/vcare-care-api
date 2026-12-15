import type { Knex } from "knex";

/**
 * Adds the follow-up reason `urgent_review` (a booking complaint matched a red-flag keyword; ai-assist spec 2.2). The check is added
 * NOT VALID and validated separately. `down` clears the new reason (the flag itself stays set) before restoring the two values.
 */
export async function up(knex: Knex): Promise<void> {
    await knex.raw(`ALTER TABLE consultations DROP CONSTRAINT chk_consultations_followup_reason;`);
    await knex.raw(`ALTER TABLE consultations ADD CONSTRAINT chk_consultations_followup_reason CHECK (
        followup_reason IS NULL OR followup_reason IN ('doctor_suspended', 'schedule_blocked', 'urgent_review')) NOT VALID;`);
    await knex.raw(`ALTER TABLE consultations VALIDATE CONSTRAINT chk_consultations_followup_reason;`);
}

export async function down(knex: Knex): Promise<void> {
    await knex.raw(`UPDATE consultations SET followup_reason = NULL WHERE followup_reason = 'urgent_review';`);
    await knex.raw(`ALTER TABLE consultations DROP CONSTRAINT chk_consultations_followup_reason;`);
    await knex.raw(`ALTER TABLE consultations ADD CONSTRAINT chk_consultations_followup_reason CHECK (
        followup_reason IS NULL OR followup_reason IN ('doctor_suspended', 'schedule_blocked'));`);
}
