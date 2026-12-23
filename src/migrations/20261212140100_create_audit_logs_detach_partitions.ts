import type { Knex } from "knex";

/**
 * audit_logs_detach_partitions(p_retention_months): detaches ONE monthly `audit_logs` partition whose whole month is older than the
 * retention, takes the app role's access away from it, and returns its name (NULL when nothing is due). ADR 0036, ai-assist spec 2.5.
 *
 * Detaching requires owning the parent and care-worker connects as care_app, so this follows `audit_logs_ensure_partitions`
 * (ADR 0018): a narrow SECURITY DEFINER function owned by the migration owner. Its only input is an integer that it refuses under
 * 72 months, and the cutoff comes from the database clock: a compromised app login cannot detach recent history. It never drops a
 * table and never touches `audit_logs_default` (the name pattern excludes it). Plain DETACH: CONCURRENTLY is not allowed while a
 * default partition exists. It locks `audit_logs` briefly; `lock_timeout` 200 ms makes it give up instead of stalling audit inserts.
 *
 * A detached table keeps its rows and stays for ops to archive. Its `id` default still references `audit_logs_id_seq`, so a
 * dev/test rollback of `create_audit_logs` fails while one exists.
 */
export async function up(knex: Knex): Promise<void> {
    await knex.raw(`
        CREATE FUNCTION audit_logs_detach_partitions(p_retention_months integer)
        RETURNS text
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        SET lock_timeout = '200ms'
        AS $fn$
        DECLARE
            v_cutoff timestamp;
            v_name   text;
        BEGIN
            IF p_retention_months IS NULL OR p_retention_months < 72 OR p_retention_months > 1200 THEN
                RAISE EXCEPTION 'p_retention_months must be between 72 and 1200' USING ERRCODE = '22023';
            END IF;
            v_cutoff := date_trunc('month', now() AT TIME ZONE 'UTC') - make_interval(months => p_retention_months);

            SELECT c.relname::text INTO v_name
            FROM pg_inherits i
            JOIN pg_class c ON c.oid = i.inhrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE i.inhparent = 'public.audit_logs'::regclass
              AND n.nspname = 'public'
              AND c.relname ~ '^audit_logs_y[0-9]{4}m(0[1-9]|1[0-2])$'
              -- the whole month must be older than the cutoff
              AND make_timestamp(substring(c.relname FROM 13 FOR 4)::int, substring(c.relname FROM 18 FOR 2)::int, 1, 0, 0, 0)
                  + interval '1 month' <= v_cutoff
            ORDER BY c.relname
            LIMIT 1;

            IF v_name IS NULL THEN
                RETURN NULL;
            END IF;
            EXECUTE format('ALTER TABLE public.audit_logs DETACH PARTITION public.%I', v_name);
            -- Table-level REVOKE also removes the column-level INSERT grant.
            EXECUTE format('REVOKE ALL ON public.%I FROM vcare_app', v_name);
            RETURN v_name;
        END
        $fn$;
    `);

    await knex.raw(`REVOKE ALL ON FUNCTION audit_logs_detach_partitions(integer) FROM PUBLIC;`);
    await knex.raw(`GRANT EXECUTE ON FUNCTION audit_logs_detach_partitions(integer) TO vcare_app;`);
}

/** Detached tables stay: no audit history is ever removed by a rollback of this migration. */
export async function down(knex: Knex): Promise<void> {
    await knex.raw(`DROP FUNCTION IF EXISTS audit_logs_detach_partitions(integer);`);
}
