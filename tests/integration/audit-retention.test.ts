/**
 * The `audit-retention` loop and `audit_logs_detach_partitions` against real Postgres (ADR 0036; AI-R23): the 72-month edge, what a
 * compromised app login cannot do, the lock-timeout retry, concurrent workers and the migration. Every partition a test creates is
 * dropped by the owner afterwards, attached or detached, so no other suite sees a changed `audit_logs`.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Knex } from "knex";
import { AuditRecorder } from "../../src/lib/audit/audit";
import { AUDIT_RETENTION_LOCK_KEY } from "../../src/lib/audit/constants";
import { buildAuditRetentionLoop } from "../../src/lib/audit/retention-loop";
import { createKnex, db } from "../../src/lib/knex/knex";
import { migrationConfig } from "../../src/lib/knex/knexfile";
import { logger } from "../../src/lib/logger/logger";
import type { TickOutcome } from "../../src/lib/worker/types";
import * as detachMigration from "../../src/migrations/20261212140100_create_audit_logs_detach_partitions";
import { closeDb, ownerDb, truncateAll } from "../helpers/db";
import { captureLogs } from "../helpers/log-capture";
import type { LogCapture } from "../helpers/types";

jest.setTimeout(120_000);

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const INSERT_COLUMNS = "actor_user_id, actor_role, action, entity_type, entity_id, request_id, metadata";
const ROW_VALUES = "NULL, 'system', 'test.performed', 'test_entity', 1, NULL, '{}'";

function month(offset: number): Date {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
}

/** `audit_logs_yYYYYmMM` for the UTC month `offset` months from now. */
function partition(offset: number): string {
    const first = month(offset);
    return `audit_logs_y${first.getUTCFullYear()}m${String(first.getUTCMonth() + 1).padStart(2, "0")}`;
}

const created = new Set<string>();

/** As the owner, built the way `audit_logs_ensure_partitions` builds a month, holding one synthetic row. */
async function addPartition(offset: number): Promise<string> {
    const name = partition(offset);
    if (await exists(name)) return name;
    created.add(name);
    await ownerDb.raw(`CREATE TABLE public.${name} (LIKE public.audit_logs INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
    await ownerDb.raw(`ALTER TABLE public.audit_logs ATTACH PARTITION public.${name} FOR VALUES FROM ('${month(offset).toISOString()}') TO ('${month(offset + 1).toISOString()}')`);
    await ownerDb.raw(`GRANT SELECT, INSERT (${INSERT_COLUMNS}) ON public.${name} TO vcare_app`);
    await ownerDb.raw(`INSERT INTO audit_logs (${INSERT_COLUMNS}, created_at) VALUES (${ROW_VALUES}, ?)`,
        [new Date(month(offset).getTime() + 86_400_000)]);
    return name;
}

async function exists(name: string): Promise<boolean> {
    const result = await ownerDb.raw<{ rows: Array<{ oid: string | null }> }>("SELECT to_regclass(?)::text AS oid", [`public.${name}`]);
    return result.rows[0]?.oid !== null;
}

async function attached(): Promise<string[]> {
    const result = await ownerDb.raw<{ rows: Array<{ name: string }> }>(
        "SELECT c.relname::text AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'public.audit_logs'::regclass ORDER BY 1");
    return result.rows.map((row) => row.name);
}

const rowsIn = async (name: string): Promise<number> => {
    const result = await ownerDb.raw<{ rows: Array<{ count: number }> }>(`SELECT count(*)::int AS count FROM public.${name}`);
    return result.rows[0]?.count ?? -1;
};

/** Everything `vcare_app` holds on a table, table-level and column-level. */
async function appPrivileges(name: string): Promise<string[]> {
    const result = await ownerDb.raw<{ rows: Array<{ privilege: string }> }>(
        `SELECT p AS privilege FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p
         WHERE has_table_privilege('vcare_app', ?::regclass, p)
         UNION
         SELECT 'column ' || p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) AS p
         WHERE has_any_column_privilege('vcare_app', ?::regclass, p)
         ORDER BY 1`,
        [`public.${name}`, `public.${name}`]);
    return result.rows.map((row) => row.privilege);
}

const appPool = (): Knex => createKnex({ url: process.env.DATABASE_URL ?? "", poolMax: 2, statementTimeoutMs: 5_000, applicationName: "care-worker" });

const detach = (months: string): Promise<unknown> => db.raw(`SELECT audit_logs_detach_partitions(${months}) AS partition`);

function runWorker(loop: string, env: Record<string, string> = {}): Promise<{ code: number | null; lines: Array<Record<string, unknown>> }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "src/worker.ts", "--once", loop], {
            cwd: REPO_ROOT, env: { ...process.env, LOG_LEVEL: "info", ...env }, stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`worker did not exit; output: ${output}`)); }, 60_000);
        child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
        child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
        child.on("close", (code) => {
            clearTimeout(timer);
            const lines = output.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("{"))
                .map((line) => JSON.parse(line) as Record<string, unknown>);
            resolve({ code, lines });
        });
        child.on("error", reject);
    });
}

describe("audit partition retention (integration: real Postgres)", () => {
    let worker: Knex;
    let baseline: string[];
    let capture: LogCapture | undefined;

    const tick = (pool: Knex = worker, retentionMonths = 72): Promise<TickOutcome | void> =>
        buildAuditRetentionLoop({ db: pool, logger, retentionMonths }).tick(new AbortController().signal);
    const lines = (message: string): Array<Record<string, unknown>> => (capture?.lines() ?? []).filter((line) => line.message === message);
    const detached = (): unknown[] => lines("audit_partition_detached").map((line) => line.partition);

    beforeAll(async () => {
        worker = appPool();
        await truncateAll();
        baseline = await attached();
    });

    beforeEach(() => {
        jest.replaceProperty(logger as unknown as { level: string }, "level", "debug");
        capture = captureLogs();
    });

    afterEach(async () => {
        capture?.restore();
        capture = undefined;
        jest.restoreAllMocks();
        for (const name of created) await ownerDb.raw(`DROP TABLE IF EXISTS public.${name}`);
        created.clear();
        await truncateAll();
        expect(await attached()).toEqual(baseline);
    });

    afterAll(async () => {
        await worker.destroy();
        await closeDb();
    });

    describe("audit_logs_detach_partitions as the app login", () => {
        it("should refuse 71 and everything below, above 1200 and NULL, detaching nothing", async () => {
            const old = await addPartition(-100);
            for (const months of ["71", "1", "0", "-72", "1201", "NULL"]) {
                await expect(detach(months)).rejects.toMatchObject({ code: "22023" });
            }
            await expect(detach("'audit_logs_y2026m12'")).rejects.toMatchObject({ code: "22P02" });
            expect(await attached()).toContain(old);
        });

        it("should detach only months wholly older than 72 months, oldest first and one per call", async () => {
            const older = await addPartition(-74);
            const lastDue = await addPartition(-73);
            const firstKept = await addPartition(-72);
            const recent = await addPartition(-1);

            expect((await db.raw<{ rows: Array<{ partition: string }> }>("SELECT audit_logs_detach_partitions(72) AS partition")).rows[0]?.partition).toBe(older);
            expect((await db.raw<{ rows: Array<{ partition: string }> }>("SELECT audit_logs_detach_partitions(72) AS partition")).rows[0]?.partition).toBe(lastDue);
            expect((await db.raw<{ rows: Array<{ partition: string | null }> }>("SELECT audit_logs_detach_partitions(72) AS partition")).rows[0]?.partition).toBeNull();

            const now = await attached();
            // `recent` may already be in the baseline in a database that has run for more than a month.
            expect(now).toEqual([...new Set([...baseline, firstKept, recent])].sort());
            expect(now).toEqual(expect.arrayContaining([partition(0), partition(1), partition(2), "audit_logs_default"]));
        });

        it("should honour a longer retention at its own edge", async () => {
            const due = await addPartition(-74);
            const kept = await addPartition(-73);
            await tick(worker, 73);
            expect(detached()).toEqual([due]);
            expect(await attached()).toContain(kept);
        });

        it("should take the app role's access away from the detached table and keep every row", async () => {
            const old = await addPartition(-80);
            expect(await appPrivileges(old)).toEqual(["SELECT", "column INSERT", "column SELECT"]);

            await expect(tick()).resolves.toBe("done");

            expect(await exists(old)).toBe(true);
            expect(await rowsIn(old)).toBe(1);
            expect(await appPrivileges(old)).toEqual([]);
            for (const statement of [
                `SELECT * FROM public.${old}`, `INSERT INTO public.${old} (${INSERT_COLUMNS}) VALUES (${ROW_VALUES})`,
                `UPDATE public.${old} SET action = 'test.changed'`, `DELETE FROM public.${old}`, `TRUNCATE public.${old}`, `DROP TABLE public.${old}`,
            ]) {
                await expect(db.raw(statement)).rejects.toMatchObject({ code: "42501" });
            }
            // The live table no longer shows the old month, and still takes writes.
            await db.transaction((trx) => new AuditRecorder({ logger }).record(trx,
                { actor: { kind: "system" }, action: "test.performed", entityType: "test_entity", entityId: 2, metadata: {} }));
            const visible = await db.raw<{ rows: Array<{ count: number }> }>("SELECT count(*)::int AS count FROM audit_logs");
            expect(visible.rows[0]?.count).toBe(1);
        });

        it("should never detach audit_logs_default, however old its rows are", async () => {
            await ownerDb.raw(`INSERT INTO audit_logs (${INSERT_COLUMNS}, created_at) VALUES (${ROW_VALUES}, '1999-01-15T00:00:00Z')`);
            await expect(tick()).resolves.toBe("done");
            expect(detached()).toEqual([]);
            expect(await attached()).toEqual(baseline);
            expect(await rowsIn("audit_logs_default")).toBe(1);
        });

        it("should not let the session's time zone or search_path move the cutoff", async () => {
            const kept = await addPartition(-72);
            await db.transaction(async (trx) => {
                await trx.raw("SET LOCAL timezone = 'Pacific/Kiritimati'");
                await trx.raw("SET LOCAL search_path = pg_temp, public");
                const result = await trx.raw<{ rows: Array<{ partition: string | null }> }>("SELECT public.audit_logs_detach_partitions(72) AS partition");
                expect(result.rows[0]?.partition).toBeNull();
            });
            expect(await attached()).toContain(kept);
        });

        it("should give a compromised app login no other way to detach, drop, delete or rewrite", async () => {
            const current = partition(0);
            const owner = new URL(process.env.MIGRATION_DATABASE_URL ?? "").username;
            for (const statement of [
                `ALTER TABLE audit_logs DETACH PARTITION public.${current}`, `DROP TABLE public.${current}`, "DROP TABLE audit_logs",
                "DELETE FROM audit_logs", `DELETE FROM public.${current}`, "TRUNCATE audit_logs", `TRUNCATE public.${current}`,
                "UPDATE audit_logs SET action = 'test.changed'",
                "ALTER FUNCTION audit_logs_detach_partitions(integer) RESET ALL", "DROP FUNCTION audit_logs_detach_partitions(integer)",
                `CREATE OR REPLACE FUNCTION public.audit_logs_detach_partitions(p integer) RETURNS text LANGUAGE sql AS 'SELECT NULL::text'`,
                `SET ROLE "${owner}"`,
            ]) {
                await expect(db.raw(statement)).rejects.toMatchObject({ code: "42501" });
            }
            // PostgreSQL answers a REVOKE by a non-grantor with a warning, not an error: it must change nothing.
            await db.raw(`REVOKE ALL ON public.${current} FROM vcare_app`);
            expect(await appPrivileges(current)).toEqual(["SELECT", "column INSERT", "column SELECT"]);
            expect(await attached()).toEqual(baseline);
        });

        it("should be a pinned SECURITY DEFINER function of the owner that only vcare_app may execute", async () => {
            const result = await ownerDb.raw<{ rows: Array<{ prosecdef: boolean; proconfig: string[]; owner: string; public_exec: boolean; app_exec: boolean }> }>(
                `SELECT p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner, has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                        has_function_privilege('vcare_app', p.oid, 'EXECUTE') AS app_exec
                 FROM pg_proc p WHERE p.proname = 'audit_logs_detach_partitions'`);
            expect(result.rows).toEqual([{
                prosecdef: true, proconfig: expect.arrayContaining(["search_path=pg_catalog, pg_temp", "lock_timeout=200ms"]),
                owner: new URL(process.env.MIGRATION_DATABASE_URL ?? "").username, public_exec: false, app_exec: true,
            }]);

            const role = `care_probe_${randomBytes(4).toString("hex")}`;
            const password = randomBytes(12).toString("hex");
            await ownerDb.raw(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
            const url = new URL(process.env.DATABASE_URL ?? "");
            url.username = role;
            url.password = password;
            const outsider = createKnex({ url: url.toString(), poolMax: 1, statementTimeoutMs: 5_000, applicationName: "care-test" });
            try {
                await expect(outsider.raw("SELECT audit_logs_detach_partitions(72)")).rejects.toMatchObject({ code: "42501" });
            } finally {
                await outsider.destroy();
                await ownerDb.raw(`DROP ROLE ${role}`);
            }
        });
    });

    describe("the audit-retention loop", () => {
        it("should detach every due month and log each table name", async () => {
            const first = await addPartition(-90);
            const second = await addPartition(-89);
            const third = await addPartition(-73);

            await expect(tick()).resolves.toBe("done");

            expect(detached()).toEqual([first, second, third]);
            expect(await attached()).toEqual(baseline);
            expect(lines("audit_retention_failed")).toEqual([]);
        });

        it("should stop after 24 months in one tick and finish at the next", async () => {
            const names: string[] = [];
            for (let offset = -102; offset < -76; offset += 1) names.push(await addPartition(offset));

            await expect(tick()).resolves.toBe("incomplete");
            expect(detached()).toEqual(names.slice(0, 24));
            await expect(tick()).resolves.toBe("done");
            expect(detached()).toEqual(names);
        });

        it("should give up on the lock within its timeout while an audit write is open, then detach at a later tick", async () => {
            const old = await addPartition(-80);
            const recorder = new AuditRecorder({ logger });
            const entry = { actor: { kind: "system" as const }, action: "test.performed", entityType: "test_entity", entityId: 1, metadata: {} };
            let release: () => void = () => undefined;
            const released = new Promise<void>((resolve) => { release = resolve; });
            let inserted: () => void = () => undefined;
            const holding = new Promise<void>((resolve) => { inserted = resolve; });
            const holder = db.transaction(async (trx) => {
                await recorder.record(trx, entry);
                inserted();
                await released;
            });
            await holding;

            try {
                const started = Date.now();
                const ticking = tick();
                // A request auditing while the detach waits is delayed by at most the function's lock timeout.
                await db.transaction((trx) => recorder.record(trx, entry));
                await expect(ticking).resolves.toBe("incomplete");
                expect(Date.now() - started).toBeLessThan(2_000);
            } finally {
                release();
                await holder;
            }
            expect(lines("audit_retention_failed")).toEqual([expect.objectContaining({ level: "error", error: expect.objectContaining({ code: "55P03" }) })]);
            expect(detached()).toEqual([]);
            expect(await attached()).toContain(old);
            expect(await appPrivileges(old)).toEqual(["SELECT", "column INSERT", "column SELECT"]);

            await expect(tick()).resolves.toBe("done");
            expect(detached()).toEqual([old]);
        });

        it("should detach each month exactly once when two workers tick at the same time", async () => {
            const names: string[] = [];
            for (let offset = -85; offset < -79; offset += 1) names.push(await addPartition(offset));
            const second = appPool();
            try {
                const outcomes = await Promise.all([tick(), tick(second)]);
                expect(outcomes).toContain("done");
            } finally {
                await second.destroy();
            }
            expect([...detached()].sort()).toEqual(names);
            expect(lines("audit_retention_failed")).toEqual([]);
            expect(await attached()).toEqual(baseline);
        });

        it("should skip while another session holds the loop's lock", async () => {
            const old = await addPartition(-80);
            await ownerDb.transaction(async (trx) => {
                await trx.raw("SELECT pg_advisory_xact_lock(?)", [AUDIT_RETENTION_LOCK_KEY]);
                await expect(tick()).resolves.toBe("incomplete");
            });
            expect(lines("audit_retention_locked_elsewhere")).toHaveLength(1);
            expect(await attached()).toContain(old);
        });

        it("should run from `worker --once audit-retention`, and refuse to boot with AUDIT_RETENTION_MONTHS=71", async () => {
            const old = await addPartition(-80);

            const refused = await runWorker("audit-retention", { AUDIT_RETENTION_MONTHS: "71" });
            expect(refused.code).toBe(1);
            expect(refused.lines.find((line) => line.message === "invalid_environment")?.keys).toEqual(["AUDIT_RETENTION_MONTHS"]);
            expect(await attached()).toContain(old);

            const once = await runWorker("audit-retention");
            expect(once.code).toBe(0);
            expect(once.lines.find((line) => line.message === "audit_partition_detached")).toMatchObject({ partition: old });
            expect(await attached()).toEqual(baseline);

            expect((await runWorker("ai-retention")).code).toBe(0);
        });
    });

    it("should step the function migration down and up, keeping a detached table and its rows", async () => {
        const old = await addPartition(-80);
        await tick();
        const migrator = createKnex({ url: process.env.MIGRATION_DATABASE_URL ?? "", poolMax: 1, statementTimeoutMs: null, applicationName: "care-migrate" });
        const fn = async (): Promise<string | null> => {
            const result = await migrator.raw<{ rows: Array<{ fn: string | null }> }>("SELECT to_regprocedure('public.audit_logs_detach_partitions(integer)')::text AS fn");
            return result.rows[0]?.fn ?? null;
        };
        try {
            expect((await migrator.migrate.list(migrationConfig) as [unknown[], unknown[]])[1]).toHaveLength(0);
            try {
                await detachMigration.down(migrator);
                expect(await fn()).toBeNull();
                expect(await rowsIn(old)).toBe(1);
                await expect(tick()).resolves.toBe("incomplete");
            } finally {
                await detachMigration.up(migrator);
            }
            expect(await fn()).toBe("audit_logs_detach_partitions(integer)");
            await expect(tick()).resolves.toBe("done");
        } finally {
            await migrator.destroy();
        }
    });
});
