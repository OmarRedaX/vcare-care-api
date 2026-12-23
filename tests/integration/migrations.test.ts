import type { Knex } from "knex";
import { InvalidEnvError, parseEnv } from "../../src/lib/config/env";
import { ensureAppLogin } from "../../src/lib/knex/app-login";
import { createKnex, db, probeDb } from "../../src/lib/knex/knex";
import { migrationConfig } from "../../src/lib/knex/knexfile";
import * as seedMigration from "../../src/migrations/20261004120100_seed_specialties_starter_catalog";
import * as doctorProfilesMigration from "../../src/migrations/20261005120000_create_doctor_profiles";
import * as doctorLanguagesMigration from "../../src/migrations/20261005120100_create_doctor_languages";
import * as doctorSpecialtiesMigration from "../../src/migrations/20261005120200_create_doctor_specialties";
import * as uploadIntentsMigration from "../../src/migrations/20261007120000_create_upload_intents";
import * as verificationDocumentsMigration from "../../src/migrations/20261007120100_create_verification_documents";
import * as identitySyncJobsMigration from "../../src/migrations/20261007120200_create_identity_sync_jobs";
import * as verificationQueueIndexMigration from "../../src/migrations/20261007120300_add_verification_queue_index";
import * as workingHoursMigration from "../../src/migrations/20261008120000_create_working_hours";
import * as scheduleExceptionsMigration from "../../src/migrations/20261008120100_create_schedule_exceptions";
import * as consultationTypesMigration from "../../src/migrations/20261008120200_create_consultation_types";
import * as auditReadIndexesMigration from "../../src/migrations/20261009120000_add_audit_logs_read_indexes";
import * as consultationsMigration from "../../src/migrations/20261011130000_create_consultations";
import * as followupUrgentReviewMigration from "../../src/migrations/20261212120100_add_followup_reason_urgent_review";
import * as aiDraftsMigration from "../../src/migrations/20261212130000_create_ai_drafts";
import * as aiRetentionMigration from "../../src/migrations/20261212140000_add_ai_retention_grants_and_indexes";
import * as aiParseCapMigration from "../../src/migrations/20261213090000_add_ai_drafts_parse_cap_index";
import * as notificationOutboxMigration from "../../src/migrations/20261011130100_create_notification_outbox";
import * as outboxDeliveryMigration from "../../src/migrations/20261012120000_notification_outbox_delivery";
import * as outboxPendingCreatedAtMigration from "../../src/migrations/20261015120000_notification_outbox_pending_created_at_index";
import * as outboxDeleteSentOnlyMigration from "../../src/migrations/20261015120100_notification_outbox_delete_sent_only";
import * as reminderIndexMigration from "../../src/migrations/20261012120100_consultations_reminder_index";
import * as medicalRecordsMigration from "../../src/migrations/20261017120000_create_medical_records";
import * as medicalRecordAmendmentsMigration from "../../src/migrations/20261017120100_create_medical_record_amendments";
import * as followUpFkMigration from "../../src/migrations/20261017120200_add_consultations_follow_up_fk";
import * as recordAttachmentsMigration from "../../src/migrations/20261018120000_create_record_attachments";
import * as uploadIntentsCommentMigration from "../../src/migrations/20261018120100_comment_upload_intents_description";
import * as doctorDiscoveryIndexesMigration from "../../src/migrations/20261021120000_add_doctor_discovery_indexes";
import { closeDb, ownerDb, truncateAll } from "../helpers/db";

async function hasBtreeGist(conn: Knex): Promise<boolean> {
    const result = await conn.raw<{ rows: Array<{ count: number }> }>(
        "SELECT COUNT(*) AS count FROM pg_extension WHERE extname = 'btree_gist'",
    );
    return result.rows[0]?.count === 1;
}

describe("migrations + pool session settings (integration: real Postgres)", () => {
    let migrator: Knex;

    beforeAll(() => {
        // Migrations run as the OWNER (ADR 0018); the app login cannot create, drop, or read knex_migrations.
        migrator = createKnex({
            url: process.env.MIGRATION_DATABASE_URL ?? "",
            poolMax: 1,
            statementTimeoutMs: null,
            applicationName: "care-migrate",
        });
    });

    afterAll(async () => {
        await migrator.destroy();
        await closeDb();
    });

    it("should have btree_gist installed after migrate latest (F21)", async () => {
        expect(await hasBtreeGist(db)).toBe(true);
        const [completed, pending] = (await migrator.migrate.list(migrationConfig)) as [unknown[], unknown[]];
        expect(pending).toHaveLength(0);
        expect(completed.length).toBeGreaterThanOrEqual(1);
    });

    it("should record migration names without the file extension (parity d)", async () => {
        const rows = await migrator("knex_migrations").select("name").orderBy("id");
        const names = rows.map((row: { name: string }) => row.name);
        expect(names).toContain("20260915000000_create_extension_btree_gist");
        expect(names.every((name) => !/\.(ts|js)$/.test(name))).toBe(true);
    });

    it("should support a btree_gist exclusion constraint over (bigint =, tstzrange &&) when installed", async () => {
        // The guarantee later modules rely on (CLAUDE.md → Database rules): proven on a temp table, never persisted.
        await db.transaction(async (trx) => {
            await trx.raw(`CREATE TEMP TABLE excl_probe (doctor_user_id BIGINT, starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ,
                EXCLUDE USING gist (doctor_user_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)) ON COMMIT DROP`);
            await trx.raw(`INSERT INTO excl_probe VALUES (1, '2026-01-01T10:00Z', '2026-01-01T10:30Z')`);
            await trx.raw(`INSERT INTO excl_probe VALUES (1, '2026-01-01T10:30Z', '2026-01-01T11:00Z')`); // adjacent: ok
            await trx.raw(`INSERT INTO excl_probe VALUES (2, '2026-01-01T10:00Z', '2026-01-01T10:30Z')`); // other doctor: ok
            await trx.raw("SAVEPOINT overlap");
            await expect(
                trx.raw(`INSERT INTO excl_probe VALUES (1, '2026-01-01T10:15Z', '2026-01-01T10:45Z')`),
            ).rejects.toMatchObject({ code: "23P01" });
            await trx.raw("ROLLBACK TO SAVEPOINT overlap");
        });
    });

    it("should remove and re-create btree_gist when rolled back and migrated again (F21)", async () => {
        try {
            await migrator.migrate.rollback(migrationConfig, true);
            expect(await hasBtreeGist(migrator)).toBe(false);
            const dropped = await migrator.raw<{ rows: Array<{ profiles: string | null; languages: string | null; specialties: string | null }> }>(
                "SELECT to_regclass('public.doctor_profiles')::text AS profiles, to_regclass('public.doctor_languages')::text AS languages, to_regclass('public.doctor_specialties')::text AS specialties",
            );
            expect(dropped.rows[0]).toEqual({ profiles: null, languages: null, specialties: null });
            const [, pending] = (await migrator.migrate.list(migrationConfig)) as [unknown[], unknown[]];
            expect(pending.length).toBeGreaterThanOrEqual(1);
        } finally {
            await migrator.migrate.latest(migrationConfig);
            // Rolling back create_app_role drops vcare_app and with it care_app's membership: re-provision the login.
            await ensureAppLogin(migrator, process.env.DATABASE_URL ?? "");
        }
        expect(await hasBtreeGist(migrator)).toBe(true);
        const doctors = await migrator.raw<{ rows: Array<{ profiles: string | null; languages: string | null; specialties: string | null }> }>(
            "SELECT to_regclass('public.doctor_profiles')::text AS profiles, to_regclass('public.doctor_languages')::text AS languages, to_regclass('public.doctor_specialties')::text AS specialties",
        );
        expect(doctors.rows[0]).toEqual({ profiles: "doctor_profiles", languages: "doctor_languages", specialties: "doctor_specialties" });
    });

    describe("access migrations (create_app_role, create_audit_logs, create_audit_logs_ensure_partitions)", () => {
        /** `audit_logs_yYYYYmMM` for the UTC month `offset` months from now. */
        const partition = (offset: number): string => {
            const now = new Date();
            const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
            return `audit_logs_y${month.getUTCFullYear()}m${String(month.getUTCMonth() + 1).padStart(2, "0")}`;
        };

        async function accessObjects(conn: Knex) {
            const result = await conn.raw<{
                rows: Array<{ role: boolean; parent: string | null; fallback: string | null; fn: string | null }>;
            }>(
                `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vcare_app') AS role,
                        to_regclass('public.audit_logs')::text AS parent,
                        to_regclass('public.audit_logs_default')::text AS fallback,
                        to_regprocedure('public.audit_logs_ensure_partitions(integer)')::text AS fn`,
            );
            return result.rows[0];
        }

        async function partitionExists(conn: Knex, name: string): Promise<boolean> {
            const result = await conn.raw<{ rows: Array<{ oid: string | null }> }>("SELECT to_regclass(?)::text AS oid", [
                `public.${name}`,
            ]);
            return result.rows[0]?.oid !== null;
        }

        async function restore(): Promise<void> {
            await migrator.migrate.latest(migrationConfig);
            // Dropping vcare_app removes care_app's membership: re-provision the login, like care-migrate does.
            await ensureAppLogin(migrator, process.env.DATABASE_URL ?? "");
        }

        it("should create partitions for the current UTC month and the next two after migrate latest", async () => {
            for (const offset of [0, 1, 2]) {
                expect(await partitionExists(migrator, partition(offset))).toBe(true);
            }
            expect(await accessObjects(migrator)).toEqual({
                role: true,
                parent: "audit_logs",
                fallback: "audit_logs_default",
                fn: "audit_logs_ensure_partitions(integer)",
            });
            const kind = await migrator.raw<{ rows: Array<{ relkind: string }> }>(
                "SELECT relkind FROM pg_class WHERE relname = 'audit_logs'",
            );
            expect(kind.rows[0]?.relkind).toBe("p"); // partitioned by range (created_at)
        });

        it("should round-trip rollback and latest for every migration, re-creating the access objects", async () => {
            try {
                await migrator.migrate.rollback(migrationConfig, true);
                const [completed] = (await migrator.migrate.list(migrationConfig)) as [unknown[], unknown[]];
                expect(completed).toHaveLength(0);
                expect(await accessObjects(migrator)).toEqual({ role: false, parent: null, fallback: null, fn: null });
            } finally {
                await restore();
            }
            expect(await accessObjects(migrator)).toEqual({
                role: true,
                parent: "audit_logs",
                fallback: "audit_logs_default",
                fn: "audit_logs_ensure_partitions(integer)",
            });
            expect(await partitionExists(migrator, partition(0))).toBe(true);
            // The app login works again with its group's grants.
            const appCount = await db.raw<{ rows: Array<{ count: number }> }>("SELECT count(*)::int AS count FROM audit_logs");
            expect(appCount.rows[0]?.count).toBe(0);
        });

        it("should step the L2/L3 migrations down to table-level INSERT + PARTITION OF and back up (review 2026-10-03)", async () => {
            const state = async () => {
                const result = await migrator.raw<{ rows: Array<{ tbl_ins: boolean; at_ins: boolean; config: string[] }> }>(
                    `SELECT has_table_privilege('vcare_app', 'audit_logs', 'INSERT') AS tbl_ins,
                            has_column_privilege('vcare_app', 'audit_logs', 'created_at', 'INSERT') AS at_ins,
                            (SELECT proconfig FROM pg_proc WHERE proname = 'audit_logs_ensure_partitions') AS config`,
                );
                return result.rows[0];
            };
            try {
                const accessMigration = "20261003120100_audit_logs_partitions_attach";
                const [completed] = (await migrator.migrate.list(migrationConfig)) as [Array<{ name: string }>, unknown[]];
                expect(completed.map(({ name }) => name)).toContain(accessMigration);
                // Step past any newer migrations so the next down targets the access migration.
                const newerCount = completed.filter(({ name }) => name > accessMigration).length;
                for (let index = 0; index < newerCount; index += 1) {
                    await migrator.migrate.down(migrationConfig);
                }
                await migrator.migrate.down(migrationConfig); // 20261003120100: ATTACH → PARTITION OF, 2 s
                expect((await state())?.config).toContain("lock_timeout=2s");
                expect((await state())?.tbl_ins).toBe(false);
                await migrator.migrate.down(migrationConfig); // 20261003120000: column-level → table-level INSERT
                expect(await state()).toMatchObject({ tbl_ins: true, at_ins: true });
            } finally {
                await restore();
            }
            expect(await state()).toMatchObject({ tbl_ins: false, at_ins: false, config: expect.arrayContaining(["lock_timeout=200ms"]) });
        });

        it("should keep vcare_app when another database of the cluster still references it (guarded DROP ROLE)", async () => {
            const other = `care_test_rolecheck_${Date.now()}`;
            await migrator.raw(`CREATE DATABASE ${other}`);
            try {
                await migrator.raw(`GRANT CONNECT ON DATABASE ${other} TO vcare_app`);
                try {
                    await migrator.migrate.rollback(migrationConfig, true);
                    // The audit table went, the cluster-wide role stayed (NOTICE instead of a failed rollback).
                    expect(await accessObjects(migrator)).toEqual({ role: true, parent: null, fallback: null, fn: null });
                } finally {
                    await restore();
                }
                expect((await accessObjects(migrator))?.parent).toBe("audit_logs");
            } finally {
                await migrator.raw(`REVOKE CONNECT ON DATABASE ${other} FROM vcare_app`);
                await migrator.raw(`DROP DATABASE IF EXISTS ${other}`);
            }
        });
    });

    describe("specialties seed migration (spec 9.3; suites TRUNCATE, so the migration module is run directly)", () => {
        const count = async (): Promise<number> => {
            const result = await ownerDb.raw<{ rows: Array<{ count: number }> }>("SELECT count(*)::int AS count FROM specialties");
            return result.rows[0]?.count ?? -1;
        };

        beforeEach(async () => {
            await truncateAll();
        });

        afterAll(async () => {
            await truncateAll();
        });

        it("should seed exactly the 20 synthetic active starter rows when up runs twice on an empty table (S-R16)", async () => {
            await seedMigration.up(ownerDb);
            await seedMigration.up(ownerDb);
            const result = await ownerDb.raw<{ rows: Array<{ name: string; slug: string; description: string; is_active: boolean }> }>(
                "SELECT name, slug, description, is_active FROM specialties ORDER BY name",
            );
            expect(result.rows).toHaveLength(20);
            expect(result.rows.every((row) => row.is_active)).toBe(true);
            expect(result.rows.every((row) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(row.slug))).toBe(true);
            expect(result.rows.every((row) => row.description.length > 0 && row.description.length < 2000)).toBe(true);
            expect(result.rows.map((row) => row.slug)).toEqual(expect.arrayContaining(["cardiology", "general-practice", "urology"]));
        });

        it("should write no audit row because a migration has no actor", async () => {
            await seedMigration.up(ownerDb);
            const audit = await ownerDb.raw<{ rows: Array<{ count: number }> }>("SELECT count(*)::int AS count FROM audit_logs");
            expect(audit.rows[0]?.count).toBe(0);
        });

        it("should skip a starter row whose name already exists under another slug instead of failing", async () => {
            await ownerDb.raw("INSERT INTO specialties (name, slug, is_active) VALUES ('Cardiology', 'custom-cardiology', true)");
            await expect(seedMigration.up(ownerDb)).resolves.toBeUndefined();
            expect(await count()).toBe(20);
            const slugs = await ownerDb.raw<{ rows: Array<{ slug: string }> }>("SELECT slug FROM specialties WHERE name = 'Cardiology'");
            expect(slugs.rows).toEqual([{ slug: "custom-cardiology" }]);
        });

        it("should skip a starter row whose slug already exists under another name", async () => {
            await ownerDb.raw("INSERT INTO specialties (name, slug, is_active) VALUES ('Heart Care', 'cardiology', true)");
            await expect(seedMigration.up(ownerDb)).resolves.toBeUndefined();
            expect(await count()).toBe(20);
        });

        it("should delete only starter slugs on down and keep an API-created row (S-R16)", async () => {
            await ownerDb.raw("INSERT INTO specialties (name, slug, is_active) VALUES ('Synthetic Custom', 'synthetic-custom', true)");
            await seedMigration.up(ownerDb);
            expect(await count()).toBe(21);
            await seedMigration.down(ownerDb);
            const remaining = await ownerDb.raw<{ rows: Array<{ slug: string }> }>("SELECT slug FROM specialties");
            expect(remaining.rows).toEqual([{ slug: "synthetic-custom" }]);
        });

        it("should keep a starter specialty referenced by doctor_specialties when seed down runs", async () => {
            await seedMigration.up(ownerDb);
            const specialty = await ownerDb("specialties").where("slug", "cardiology").first("id");
            const [profile] = await ownerDb("doctor_profiles").insert({ user_id: 202, headline: "Synthetic doctor headline",
                years_experience: 5, consultation_fee: 100, currency: "EGP", default_slot_minutes: 30,
                timezone: "Africa/Cairo", is_accepting_patients: true, verification_status: "draft",
                identity_sync_status: "not_required" }).returning("id");
            await ownerDb("doctor_specialties").insert({ doctor_profile_id: profile.id, specialty_id: specialty.id, is_primary: true });
            await seedMigration.down(ownerDb);
            expect(await ownerDb("specialties").where("slug", "cardiology")).toHaveLength(1);
            expect(await count()).toBe(1);
        });
    });

    it("should round-trip doctor and verification migrations with their named indexes and grants", async () => {
        await truncateAll();
        try {
            // The schedules tables reference doctor_profiles (ON DELETE RESTRICT): they go first and come back last;
            // consultations reference consultation_types and the outbox references consultations, so those go before them.
            // The records tables reference consultations (and consultations reference medical_records back): they go first.
            await doctorDiscoveryIndexesMigration.down(migrator);
            await aiRetentionMigration.down(migrator);
            await aiDraftsMigration.down(migrator);
            await uploadIntentsCommentMigration.down(migrator);
            await recordAttachmentsMigration.down(migrator);
            await followUpFkMigration.down(migrator);
            await medicalRecordAmendmentsMigration.down(migrator);
            await medicalRecordsMigration.down(migrator);
            await outboxDeleteSentOnlyMigration.down(migrator);
            await outboxPendingCreatedAtMigration.down(migrator);
            await reminderIndexMigration.down(migrator);
            await outboxDeliveryMigration.down(migrator);
            await notificationOutboxMigration.down(migrator);
            await consultationsMigration.down(migrator);
            await consultationTypesMigration.down(migrator);
            await scheduleExceptionsMigration.down(migrator);
            await workingHoursMigration.down(migrator);
            await verificationQueueIndexMigration.down(migrator);
            await identitySyncJobsMigration.down(migrator);
            await verificationDocumentsMigration.down(migrator);
            await uploadIntentsMigration.down(migrator);
            await doctorSpecialtiesMigration.down(migrator);
            await doctorLanguagesMigration.down(migrator);
            await doctorProfilesMigration.down(migrator);
            const absent = await migrator.raw<{ rows: Array<{ profile: string | null }> }>("SELECT to_regclass('public.doctor_profiles')::text AS profile");
            expect(absent.rows[0]?.profile).toBeNull();
        } finally {
            await doctorProfilesMigration.up(migrator);
            await doctorLanguagesMigration.up(migrator);
            await doctorSpecialtiesMigration.up(migrator);
            await doctorDiscoveryIndexesMigration.up(migrator);
            await uploadIntentsMigration.up(migrator);
            await verificationDocumentsMigration.up(migrator);
            await identitySyncJobsMigration.up(migrator);
            await verificationQueueIndexMigration.up(migrator);
            await workingHoursMigration.up(migrator);
            await scheduleExceptionsMigration.up(migrator);
            await consultationTypesMigration.up(migrator);
            await consultationsMigration.up(migrator);
            await followupUrgentReviewMigration.up(migrator);
            await notificationOutboxMigration.up(migrator);
            await outboxDeliveryMigration.up(migrator);
            await reminderIndexMigration.up(migrator);
            await outboxPendingCreatedAtMigration.up(migrator);
            await outboxDeleteSentOnlyMigration.up(migrator);
            await medicalRecordsMigration.up(migrator);
            await medicalRecordAmendmentsMigration.up(migrator);
            await followUpFkMigration.up(migrator);
            await recordAttachmentsMigration.up(migrator);
            await uploadIntentsCommentMigration.up(migrator);
            await aiDraftsMigration.up(migrator);
            await aiParseCapMigration.up(migrator);
            await aiRetentionMigration.up(migrator);
        }
        const result = await migrator.raw<{ rows: Array<{ name: string }> }>(
            "SELECT indexname AS name FROM pg_indexes WHERE tablename = 'doctor_profiles' AND indexname = 'uq_doctor_profiles_user_id'",
        );
        expect(result.rows).toEqual([{ name: "uq_doctor_profiles_user_id" }]);
        const grant = await migrator.raw<{ rows: Array<{ can_select: boolean; can_delete: boolean }> }>(
            "SELECT has_table_privilege('vcare_app','doctor_profiles','SELECT') AS can_select, has_table_privilege('vcare_app','doctor_profiles','DELETE') AS can_delete",
        );
        expect(grant.rows[0]).toEqual({ can_select: true, can_delete: false });
    });

    it("should grant only the required verification table operations", async () => {
        const result = await migrator.raw<{ rows: Array<{ table_name: string; can_select: boolean; can_insert: boolean; can_update: boolean; can_delete: boolean }> }>(
            `SELECT name AS table_name,
                    has_table_privilege('vcare_app', name, 'SELECT') AS can_select,
                    has_table_privilege('vcare_app', name, 'INSERT') AS can_insert,
                    has_table_privilege('vcare_app', name, 'UPDATE') AS can_update,
                    has_table_privilege('vcare_app', name, 'DELETE') AS can_delete
             FROM (VALUES ('upload_intents'), ('verification_documents'), ('identity_sync_jobs')) AS tables(name)
             ORDER BY name`,
        );
        expect(result.rows).toEqual([
            { table_name: "identity_sync_jobs", can_select: true, can_insert: true, can_update: true, can_delete: false },
            { table_name: "upload_intents", can_select: true, can_insert: true, can_update: true, can_delete: true },
            { table_name: "verification_documents", can_select: true, can_insert: true, can_update: true, can_delete: false },
        ]);
    });

    it("should round-trip the consultations and outbox migrations with named constraints, indexes and grants", async () => {
        await truncateAll();
        // contype 'n' (NOT NULL) rows appear in pg_constraint from PostgreSQL 18; the expected lists name the CHECK/PK/FK/UNIQUE/EXCLUDE constraints only.
        const names = async (table: string, kind: "indexes" | "constraints"): Promise<string[]> => {
            const result = kind === "indexes"
                ? await migrator.raw<{ rows: Array<{ name: string }> }>("SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND tablename = ? ORDER BY indexname", [table])
                : await migrator.raw<{ rows: Array<{ name: string }> }>("SELECT conname AS name FROM pg_constraint WHERE conrelid = to_regclass(?) AND contype <> 'n' ORDER BY conname", [`public.${table}`]);
            return result.rows.map((row) => row.name);
        };
        const expectedConsultationIndexes = [
            "consultations_pkey", "excl_consultations_doctor_no_overlap", "idx_consultations_consultation_type_id", "idx_consultations_doctor_user_id_patient_user_id",
            "idx_consultations_doctor_user_id_starts_at_id", "idx_consultations_follow_up_of_record_id", "idx_consultations_followup_starts_at_id",
            "idx_consultations_patient_user_id_starts_at_id", "idx_consultations_starts_at_id", "uq_consultations_idempotency",
        ].concat("idx_consultations_booked_starts_at").sort();
        const expectedConsultationConstraints = [
            "chk_consultations_cancel_shape", "chk_consultations_cancelled_by", "chk_consultations_followup_reason", "chk_consultations_price",
            "chk_consultations_status", "chk_consultations_time_order", "consultations_pkey", "excl_consultations_doctor_no_overlap",
            "fk_consultations_consultation_type_id", "fk_consultations_follow_up_of_record_id", "uq_consultations_idempotency",
        ];
        const expectedOutboxConstraints = [
            "chk_notification_outbox_attempts", "chk_notification_outbox_kind", "chk_notification_outbox_payload_object", "chk_notification_outbox_sent_shape",
            "chk_notification_outbox_status", "fk_notification_outbox_consultation_id", "notification_outbox_pkey",
        ];
        const expectedOutboxIndexes = [
            "idx_notification_outbox_consultation_id", "idx_notification_outbox_pending_created_at", "idx_notification_outbox_pending_next_attempt_at_id", "idx_notification_outbox_sent_at", "notification_outbox_pkey",
        ];
        expect(await names("consultations", "indexes")).toEqual(expectedConsultationIndexes);
        expect(await names("consultations", "constraints")).toEqual(expectedConsultationConstraints);
        expect(await names("notification_outbox", "constraints")).toEqual(expectedOutboxConstraints);
        expect(await names("notification_outbox", "indexes")).toEqual(expectedOutboxIndexes);

        await aiRetentionMigration.down(migrator);
        await aiDraftsMigration.down(migrator);
        await uploadIntentsCommentMigration.down(migrator);
        await recordAttachmentsMigration.down(migrator);
        await followUpFkMigration.down(migrator);
        await medicalRecordAmendmentsMigration.down(migrator);
        await medicalRecordsMigration.down(migrator);
        await outboxDeleteSentOnlyMigration.down(migrator);
        await outboxPendingCreatedAtMigration.down(migrator);
        await reminderIndexMigration.down(migrator);
        await outboxDeliveryMigration.down(migrator);
        expect(await names("notification_outbox", "indexes")).toEqual(["idx_notification_outbox_consultation_id", "notification_outbox_pkey"]);
        expect(await names("consultations", "indexes")).not.toContain("idx_consultations_booked_starts_at");
        await notificationOutboxMigration.down(migrator);
        await consultationsMigration.down(migrator);
        const absent = await migrator.raw<{ rows: Array<{ consultations: string | null; outbox: string | null }> }>(
            "SELECT to_regclass('public.consultations')::text AS consultations, to_regclass('public.notification_outbox')::text AS outbox");
        expect(absent.rows[0]).toEqual({ consultations: null, outbox: null });
        await consultationsMigration.up(migrator);
        await followupUrgentReviewMigration.up(migrator);
        await notificationOutboxMigration.up(migrator);
        await outboxDeliveryMigration.up(migrator);
        await reminderIndexMigration.up(migrator);
        await outboxPendingCreatedAtMigration.up(migrator);
        await outboxDeleteSentOnlyMigration.up(migrator);
        await medicalRecordsMigration.up(migrator);
        await medicalRecordAmendmentsMigration.up(migrator);
        await followUpFkMigration.up(migrator);
        await recordAttachmentsMigration.up(migrator);
        await uploadIntentsCommentMigration.up(migrator);
        await aiDraftsMigration.up(migrator);
        await aiParseCapMigration.up(migrator);
        await aiRetentionMigration.up(migrator);
        expect(await names("consultations", "indexes")).toEqual(expectedConsultationIndexes);
        expect(await names("notification_outbox", "constraints")).toEqual(expectedOutboxConstraints);
        expect(await names("notification_outbox", "indexes")).toEqual(expectedOutboxIndexes);
    });

    it("should grant consultations select/insert/update and the outbox select/insert/delete with column-level update only", async () => {
        const result = await migrator.raw<{ rows: Array<{ table_name: string; can_select: boolean; can_insert: boolean; can_update: boolean; can_delete: boolean }> }>(
            `SELECT name AS table_name,
                    has_table_privilege('vcare_app', name, 'SELECT') AS can_select,
                    has_table_privilege('vcare_app', name, 'INSERT') AS can_insert,
                    has_table_privilege('vcare_app', name, 'UPDATE') AS can_update,
                    has_table_privilege('vcare_app', name, 'DELETE') AS can_delete
             FROM (VALUES ('consultations'), ('notification_outbox')) AS tables(name)
             ORDER BY name`,
        );
        expect(result.rows).toEqual([
            { table_name: "consultations", can_select: true, can_insert: true, can_update: true, can_delete: false },
            { table_name: "notification_outbox", can_select: true, can_insert: true, can_update: false, can_delete: true },
        ]);
        const columns = await migrator.raw<{ rows: Array<{ column_name: string }> }>(
            `SELECT a.attname AS column_name FROM pg_attribute a
             WHERE a.attrelid = 'public.notification_outbox'::regclass AND a.attnum > 0 AND NOT a.attisdropped
               AND has_column_privilege('vcare_app', 'public.notification_outbox', a.attname, 'UPDATE') ORDER BY a.attname`);
        expect(columns.rows.map((row) => row.column_name)).toEqual(["attempts", "last_error_code", "next_attempt_at", "sent_at", "status"]);
    });

    describe("notification outbox delivery migration (20261012120000)", () => {
        const insert = (conn: Knex, changes: Record<string, unknown> = {}): Promise<Array<{ id: number }>> =>
            conn("notification_outbox").insert({ kind: "doctor_suspended", recipient_user_id: 101, payload: "{}", status: "pending", next_attempt_at: new Date(), ...changes }).returning("id");

        it("should accept doctor_suspended and reject an unknown kind, a sent row without sent_at and negative attempts", async () => {
            await truncateAll();
            await expect(insert(ownerDb)).resolves.toHaveLength(1);
            await expect(insert(ownerDb, { kind: "unknown_kind" })).rejects.toMatchObject({ code: "23514", constraint: "chk_notification_outbox_kind" });
            await expect(insert(ownerDb, { status: "sent" })).rejects.toMatchObject({ code: "23514", constraint: "chk_notification_outbox_sent_shape" });
            await expect(insert(ownerDb, { status: "pending", sent_at: new Date() })).rejects.toMatchObject({ code: "23514", constraint: "chk_notification_outbox_sent_shape" });
            await expect(insert(ownerDb, { status: "sent", sent_at: new Date() })).resolves.toHaveLength(1);
            await expect(insert(ownerDb, { attempts: -1 })).rejects.toMatchObject({ code: "23514", constraint: "chk_notification_outbox_attempts" });
            await truncateAll();
        });

        it("should let care_app update only the state columns, delete, and still insert", async () => {
            await truncateAll();
            const [created] = await insert(db);
            const id = created?.id ?? 0;
            await expect(db("notification_outbox").where({ id }).update({ status: "sent", attempts: 1, next_attempt_at: new Date(), last_error_code: null, sent_at: new Date() })).resolves.toBe(1);
            await expect(db("notification_outbox").where({ id }).update({ payload: "{}" })).rejects.toMatchObject({ code: "42501" });
            await expect(db("notification_outbox").where({ id }).update({ kind: "cancelled" })).rejects.toMatchObject({ code: "42501" });
            await expect(db("notification_outbox").where({ id }).update({ recipient_user_id: 5 })).rejects.toMatchObject({ code: "42501" });
            await expect(db("notification_outbox").where({ id }).delete()).resolves.toBe(1);
            await truncateAll();
        });

        it("should step the delivery migration down and up, dropping doctor_suspended rows on down", async () => {
            await truncateAll();
            try {
                await insert(ownerDb);
                await insert(ownerDb, { kind: "cancelled" });
                await outboxDeleteSentOnlyMigration.down(migrator);
                await outboxPendingCreatedAtMigration.down(migrator);
                await reminderIndexMigration.down(migrator);
                await outboxDeliveryMigration.down(migrator);
                expect((await ownerDb("notification_outbox").select("kind")).map((row: { kind: string }) => row.kind)).toEqual(["cancelled"]);
                await expect(insert(ownerDb)).rejects.toMatchObject({ code: "23514" });
            } finally {
                await outboxDeliveryMigration.up(migrator);
                await reminderIndexMigration.up(migrator);
                await outboxPendingCreatedAtMigration.up(migrator);
                await outboxDeleteSentOnlyMigration.up(migrator);
                await truncateAll();
            }
            await expect(insert(ownerDb)).resolves.toHaveLength(1);
            await truncateAll();
        });
    });

    describe("notification outbox delete-sent-only trigger (20261015120100)", () => {
        const insert = (conn: Knex, changes: Record<string, unknown> = {}): Promise<Array<{ id: number }>> =>
            conn("notification_outbox").insert({ kind: "cancelled", recipient_user_id: 101, payload: "{}", status: "pending", next_attempt_at: new Date(), ...changes }).returning("id");

        it("should let care_app delete a sent row but refuse to delete pending, dead or skipped rows", async () => {
            await truncateAll();
            try {
                const [pending] = await insert(db);
                const [dead] = await insert(db, { status: "dead", last_error_code: "email_rejected" });
                const [skipped] = await insert(db, { status: "skipped", last_error_code: "recipient_unknown" });
                const [sent] = await insert(db, { status: "sent", sent_at: new Date() });
                for (const row of [pending, dead, skipped]) {
                    await expect(db("notification_outbox").where({ id: row?.id ?? 0 }).delete()).rejects.toMatchObject({ code: "23514" });
                }
                await expect(db("notification_outbox").where({ id: sent?.id ?? 0 }).delete()).resolves.toBe(1);
                expect(await ownerDb("notification_outbox").select("id")).toHaveLength(3);
            } finally { await truncateAll(); }
        });

        it("should keep the app grants unchanged and create the stale-pending index", async () => {
            const indexes = await migrator.raw<{ rows: Array<{ name: string }> }>(
                "SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'notification_outbox'");
            const grants = await migrator.raw<{ rows: Array<{ can_delete: boolean; can_update: boolean }> }>(
                `SELECT has_table_privilege('vcare_app', 'notification_outbox', 'DELETE') AS can_delete,
                        has_table_privilege('vcare_app', 'notification_outbox', 'UPDATE') AS can_update`);
            expect(grants.rows).toEqual([{ can_delete: true, can_update: false }]);
            expect(indexes.rows.map((row) => row.name)).toContain("idx_notification_outbox_pending_created_at");
        });
    });

    describe("excl_consultations_doctor_no_overlap", () => {
        let nextKey = 0;
        let typeId = 0;
        const row = (doctor: number, start: string, end: string, status = "booked") => ({
            doctor_user_id: doctor, patient_user_id: 900 + doctor, consultation_type_id: typeId, starts_at: start, ends_at: end, status,
            complaint_text: "TEST-COMPLAINT", patient_timezone: "UTC", price: 100, currency: "EGP",
            idempotency_key: `00000000-0000-4000-8000-${String(++nextKey).padStart(12, "0")}`, request_hash: "a".repeat(64),
            ...(status === "cancelled" ? { cancelled_at: new Date(), cancelled_by: "admin" } : {}),
        });

        beforeEach(async () => {
            await truncateAll();
            const [profile] = await ownerDb("doctor_profiles").insert({
                user_id: 501, headline: "TEST-HEADLINE", years_experience: 1, consultation_fee: 100, currency: "EGP", default_slot_minutes: 30, timezone: "UTC",
                is_accepting_patients: true, verification_status: "approved", identity_sync_status: "synced", decided_at: new Date(),
            }).returning("id");
            const [type] = await ownerDb("consultation_types").insert({ doctor_profile_id: profile.id, name: "TEST", duration_minutes: 30, price: 100, currency: "EGP", is_active: true }).returning("id");
            typeId = type.id;
        });

        it("should reject an overlapping insert for one doctor with SQLSTATE 23P01", async () => {
            await ownerDb("consultations").insert(row(501, "2030-01-01T09:00:00Z", "2030-01-01T09:30:00Z"));
            await expect(ownerDb("consultations").insert(row(501, "2030-01-01T09:15:00Z", "2030-01-01T09:45:00Z")))
                .rejects.toMatchObject({ code: "23P01", constraint: "excl_consultations_doctor_no_overlap" });
        });

        it("should allow back-to-back intervals, another doctor, and an overlap with a cancelled consultation", async () => {
            await ownerDb("consultations").insert(row(501, "2030-01-01T09:00:00Z", "2030-01-01T09:30:00Z"));
            await expect(ownerDb("consultations").insert(row(501, "2030-01-01T09:30:00Z", "2030-01-01T10:00:00Z"))).resolves.toBeDefined();
            await expect(ownerDb("consultations").insert(row(502, "2030-01-01T09:00:00Z", "2030-01-01T09:30:00Z"))).resolves.toBeDefined();
            await ownerDb("consultations").insert(row(501, "2030-01-01T11:00:00Z", "2030-01-01T11:30:00Z", "cancelled"));
            await expect(ownerDb("consultations").insert(row(501, "2030-01-01T11:00:00Z", "2030-01-01T11:30:00Z"))).resolves.toBeDefined();
        });

        it("should reject end <= start and a cancelled row without its cancellation columns", async () => {
            await expect(ownerDb("consultations").insert(row(501, "2030-01-01T09:30:00Z", "2030-01-01T09:30:00Z")))
                .rejects.toMatchObject({ code: "23514", constraint: "chk_consultations_time_order" });
            await expect(ownerDb("consultations").insert({ ...row(501, "2030-01-01T09:00:00Z", "2030-01-01T09:30:00Z", "cancelled"), cancelled_at: null, cancelled_by: null }))
                .rejects.toMatchObject({ code: "23514", constraint: "chk_consultations_cancel_shape" });
        });
    });

    describe("record_attachments (20261018120000) and the upload_intents comment (20261018120100)", () => {
        let nextKey = 0;
        let typeId = 0;
        let nextSlot = 0;
        const names = async (kind: "indexes" | "constraints"): Promise<string[]> => {
            const result = kind === "indexes"
                ? await migrator.raw<{ rows: Array<{ name: string }> }>("SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'record_attachments' ORDER BY indexname")
                : await migrator.raw<{ rows: Array<{ name: string }> }>("SELECT conname AS name FROM pg_constraint WHERE conrelid = to_regclass('public.record_attachments') AND contype <> 'n' ORDER BY conname");
            return result.rows.map((row) => row.name);
        };
        const consultation = async (conn: Knex): Promise<number> => {
            nextSlot += 1;
            const start = new Date(Date.UTC(2030, 0, 1, 0, 0, 0) + nextSlot * 3_600_000);
            const [created] = await conn("consultations").insert({
                doctor_user_id: 501, patient_user_id: 901, consultation_type_id: typeId, starts_at: start, ends_at: new Date(start.getTime() + 1_800_000), status: "completed",
                completed_at: new Date(start.getTime() + 1_500_000), complaint_text: "TEST-COMPLAINT", patient_timezone: "UTC", price: 100, currency: "EGP",
                idempotency_key: `00000000-0000-4000-8000-${String(++nextKey).padStart(12, "0")}`, request_hash: "a".repeat(64),
            }).returning("id");
            return created.id;
        };
        /** A record whose locked_at is `NOW() + lockOffset` of the surrounding transaction (created_at = locked_at - 24 h, as chk_medical_records_lock requires). */
        const recordLockingAt = async (conn: Knex, lockOffset: string): Promise<number> => {
            const consultationId = await consultation(conn);
            const result = await conn.raw<{ rows: Array<{ id: number }> }>(
                `INSERT INTO medical_records (consultation_id, patient_user_id, doctor_user_id, chief_complaint, created_at, updated_at, locked_at)
                 VALUES (?, 901, 501, 'TEST-CHIEF', NOW() + ?::interval - interval '24 hours', NOW() + ?::interval - interval '24 hours', NOW() + ?::interval) RETURNING id`,
                [consultationId, lockOffset, lockOffset, lockOffset]);
            return result.rows[0]?.id ?? 0;
        };
        const attachment = (recordId: number, changes: Record<string, unknown> = {}): Record<string, unknown> => ({
            medical_record_id: recordId, uploaded_by_user_id: 501, object_key: `record-attachments/test-${++nextKey}`, file_type: "application/pdf", size_bytes: 1024, ...changes,
        });

        beforeEach(async () => {
            await truncateAll();
            const [profile] = await ownerDb("doctor_profiles").insert({
                user_id: 501, headline: "TEST-HEADLINE", years_experience: 1, consultation_fee: 100, currency: "EGP", default_slot_minutes: 30, timezone: "UTC",
                is_accepting_patients: true, verification_status: "approved", identity_sync_status: "synced", decided_at: new Date(),
            }).returning("id");
            const [type] = await ownerDb("consultation_types").insert({ doctor_profile_id: profile.id, name: "TEST", duration_minutes: 30, price: 100, currency: "EGP", is_active: true }).returning("id");
            typeId = type.id;
        });
        afterAll(async () => { await truncateAll(); });

        it("should create the table with its named constraints, the partial FK index and the trigger", async () => {
            expect(await names("constraints")).toEqual([
                "chk_record_attachments_description", "chk_record_attachments_file_type", "chk_record_attachments_size",
                "fk_record_attachments_medical_record_id", "record_attachments_pkey", "uq_record_attachments_object_key",
            ]);
            expect(await names("indexes")).toEqual(["idx_record_attachments_medical_record_id", "record_attachments_pkey", "uq_record_attachments_object_key"]);
            const index = await migrator.raw<{ rows: Array<{ indexdef: string }> }>("SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_record_attachments_medical_record_id'");
            expect(index.rows[0]?.indexdef).toContain("(medical_record_id, id) WHERE (deleted_at IS NULL)");
            const trigger = await migrator.raw<{ rows: Array<{ tgname: string; fn: string }> }>(
                `SELECT t.tgname, p.proname AS fn FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
                 WHERE t.tgrelid = 'public.record_attachments'::regclass AND NOT t.tgisinternal`);
            expect(trigger.rows).toEqual([{ tgname: "trg_record_attachments_forbid_delete_after_lock", fn: "forbid_attachment_delete_after_lock" }]);
            const comment = await migrator.raw<{ rows: Array<{ description: string | null }> }>(
                "SELECT col_description('public.upload_intents'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.upload_intents'::regclass AND attname = 'description')) AS description");
            expect(comment.rows[0]?.description).toContain("Clinical free text");
        });

        it("should reject a file type outside the allowlist, a size of 0 or 10485761, and a blank description", async () => {
            const recordId = await recordLockingAt(ownerDb, "24 hours");
            await expect(ownerDb("record_attachments").insert(attachment(recordId, { file_type: "image/gif" }))).rejects.toMatchObject({ code: "23514", constraint: "chk_record_attachments_file_type" });
            await expect(ownerDb("record_attachments").insert(attachment(recordId, { size_bytes: 0 }))).rejects.toMatchObject({ code: "23514", constraint: "chk_record_attachments_size" });
            await expect(ownerDb("record_attachments").insert(attachment(recordId, { size_bytes: 10_485_761 }))).rejects.toMatchObject({ code: "23514", constraint: "chk_record_attachments_size" });
            await expect(ownerDb("record_attachments").insert(attachment(recordId, { description: "   " }))).rejects.toMatchObject({ code: "23514", constraint: "chk_record_attachments_description" });
            await expect(ownerDb("record_attachments").insert(attachment(recordId, { size_bytes: 10_485_760, file_type: "image/png", description: "SYNTHETIC-ATTACH-DESC-0001" }))).resolves.toBeDefined();
        });

        it("should reject a duplicate object key with 23505, a dangling record with 23503 and a delete of a referenced record with 23001 or 23503", async () => {
            const recordId = await recordLockingAt(ownerDb, "24 hours");
            await ownerDb("record_attachments").insert(attachment(recordId, { object_key: "record-attachments/dup" }));
            await expect(ownerDb("record_attachments").insert(attachment(recordId, { object_key: "record-attachments/dup" }))).rejects.toMatchObject({ code: "23505", constraint: "uq_record_attachments_object_key" });
            await expect(ownerDb("record_attachments").insert(attachment(999_999))).rejects.toMatchObject({ code: "23503", constraint: "fk_record_attachments_medical_record_id" });
            // ON DELETE RESTRICT raises restrict_violation (23001) on PostgreSQL 18 and foreign_key_violation (23503) on 17 (the CI image): either way the named FK refuses it.
            await expect(ownerDb("medical_records").where({ id: recordId }).delete()).rejects.toMatchObject({ code: expect.stringMatching(/^(23001|23503)$/), constraint: "fk_record_attachments_medical_record_id" });
        });

        it("should allow a soft delete exactly one microsecond before the lock and refuse it at the lock instant, in one transaction", async () => {
            await ownerDb.transaction(async (trx) => {
                const open = await recordLockingAt(trx, "1 microsecond");
                const [row] = await trx("record_attachments").insert(attachment(open)).returning("id");
                await expect(trx.raw("UPDATE record_attachments SET deleted_at = NOW() WHERE id = ?", [row.id])).resolves.toBeDefined();
                const locked = await recordLockingAt(trx, "0 seconds");
                const [other] = await trx("record_attachments").insert(attachment(locked)).returning("id");
                await trx.raw("SAVEPOINT at_lock");
                await expect(trx.raw("UPDATE record_attachments SET deleted_at = NOW() WHERE id = ?", [other.id]))
                    .rejects.toMatchObject({ code: "23514", constraint: "trg_record_attachments_forbid_delete_after_lock" });
                await trx.raw("ROLLBACK TO SAVEPOINT at_lock");
                // An already-deleted row is not re-checked: only the NULL -> NOT NULL transition fires the refusal.
                await trx.raw("UPDATE record_attachments SET deleted_at = NOW() WHERE id = ?", [row.id]);
            });
        });

        it("should not block an owner-role update of another column after the lock (the guarantee for those columns is the grant)", async () => {
            const recordId = await recordLockingAt(ownerDb, "-48 hours");
            const [row] = await ownerDb("record_attachments").insert(attachment(recordId)).returning("id");
            await expect(ownerDb("record_attachments").where({ id: row.id }).update({ description: "SYNTHETIC-ATTACH-DESC-0002" })).resolves.toBe(1);
        });

        it("should grant care_app select, a six-column insert, a deleted_at-only update, the sequence, and neither delete nor truncate", async () => {
            const table = (privilege: string): string => `has_table_privilege('vcare_app', 'record_attachments', '${privilege}')`;
            const column = (name: string, privilege: string): string => `has_column_privilege('vcare_app', 'record_attachments', '${name}', '${privilege}')`;
            const columns = ["id", "medical_record_id", "uploaded_by_user_id", "object_key", "file_type", "size_bytes", "description", "created_at", "deleted_at"];
            const result = await migrator.raw<{ rows: Array<Record<string, boolean>> }>(
                `SELECT ${table("SELECT")} AS can_select, ${table("DELETE")} AS can_delete, ${table("TRUNCATE")} AS can_truncate,
                        has_sequence_privilege('vcare_app', 'record_attachments_id_seq', 'USAGE') AS can_use_sequence,
                        ${columns.map((name) => `${column(name, "INSERT")} AS ins_${name}, ${column(name, "UPDATE")} AS upd_${name}`).join(", ")}`);
            const row = result.rows[0] ?? {};
            expect(row).toMatchObject({ can_select: true, can_delete: false, can_truncate: false, can_use_sequence: true });
            const insertable = ["medical_record_id", "uploaded_by_user_id", "object_key", "file_type", "size_bytes", "description"];
            for (const name of columns) {
                expect([name, row[`ins_${name}`]]).toEqual([name, insertable.includes(name)]);
                expect([name, row[`upd_${name}`]]).toEqual([name, name === "deleted_at"]);
            }
        });

        it("should step both migrations down and up, dropping the table, the trigger and the function and restoring them", async () => {
            const present = async (): Promise<{ table: string | null; fn: string | null }> => {
                const result = await migrator.raw<{ rows: Array<{ tbl: string | null; fn: string | null }> }>(
                    "SELECT to_regclass('public.record_attachments')::text AS tbl, to_regprocedure('public.forbid_attachment_delete_after_lock()')::text AS fn");
                return { table: result.rows[0]?.tbl ?? null, fn: result.rows[0]?.fn ?? null };
            };
            try {
                await uploadIntentsCommentMigration.down(migrator);
                await recordAttachmentsMigration.down(migrator);
                expect(await present()).toEqual({ table: null, fn: null });
            } finally {
                await recordAttachmentsMigration.up(migrator);
                await uploadIntentsCommentMigration.up(migrator);
            }
            expect(await present()).toEqual({ table: "record_attachments", fn: "forbid_attachment_delete_after_lock()" });
            expect(await names("constraints")).toHaveLength(6);
        });
    });

    it("should offer the named verification queue and worker indexes to their queries", async () => {
        await migrator.transaction(async (trx) => {
            await trx.raw("SET LOCAL enable_seqscan = off");
            const queue = await trx.raw<{ rows: Array<{ 'QUERY PLAN': string }> }>(
                "EXPLAIN SELECT id FROM doctor_profiles WHERE verification_status='submitted' AND deleted_at IS NULL ORDER BY submitted_at, id LIMIT 20",
            );
            expect(queue.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("idx_doctor_profiles_verification_status_submitted_at_id");
            const jobs = await trx.raw<{ rows: Array<{ 'QUERY PLAN': string }> }>(
                "EXPLAIN SELECT id FROM identity_sync_jobs WHERE status='pending' AND next_attempt_at <= NOW() ORDER BY next_attempt_at LIMIT 50",
            );
            expect(jobs.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("idx_identity_sync_jobs_pending_next_attempt_at");
        });
    });

    it("should create the three doctor discovery indexes with their bookable predicate, drop them on down and recreate them on up, leaving the grants unchanged (availability AV S2-02)", async () => {
        const names = ["idx_doctor_languages_language_code_doctor_profile_id", "idx_doctor_profiles_bookable_experience_id", "idx_doctor_profiles_bookable_fee_id"];
        const defs = async (): Promise<Record<string, string>> => {
            const result = await migrator.raw<{ rows: Array<{ indexname: string; indexdef: string }> }>(
                "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY(string_to_array(?, ',')) ORDER BY indexname", [names.join(",")]);
            return Object.fromEntries(result.rows.map((row) => [row.indexname, row.indexdef]));
        };
        const grants = async (): Promise<unknown> => {
            const result = await migrator.raw<{ rows: Array<{ table_name: string; privilege: string }> }>(
                `SELECT table_name, privilege_type AS privilege FROM information_schema.role_table_grants
                 WHERE grantee = 'vcare_app' AND table_name IN ('doctor_profiles', 'doctor_languages') ORDER BY table_name, privilege_type`);
            return result.rows;
        };
        const before = await defs();
        expect(Object.keys(before)).toEqual(names);
        const grantsBefore = await grants();
        expect(before["idx_doctor_profiles_bookable_fee_id"]).toContain("(consultation_fee, id)");
        expect(before["idx_doctor_profiles_bookable_experience_id"]).toContain("(years_experience DESC, id DESC)");
        for (const name of ["idx_doctor_profiles_bookable_fee_id", "idx_doctor_profiles_bookable_experience_id"]) {
            const definition = before[name] ?? "";
            for (const term of ["verification_status", "approved", "identity_sync_status", "synced", "suspended_at IS NULL", "is_accepting_patients", "deleted_at IS NULL"]) {
                expect(definition).toContain(term);
            }
        }
        expect(before["idx_doctor_languages_language_code_doctor_profile_id"]).toContain("(language_code, doctor_profile_id)");
        try {
            await doctorDiscoveryIndexesMigration.down(migrator);
            expect(await defs()).toEqual({});
            await doctorDiscoveryIndexesMigration.down(migrator); // IF EXISTS: a second down is a no-op
        } finally {
            await doctorDiscoveryIndexesMigration.up(migrator);
        }
        expect(await defs()).toEqual(before);
        expect(await grants()).toEqual(grantsBefore);
    });

    it("should drop the three audit read indexes and their partition children on down and recreate them on up, idempotently (audit T-IDX4)", async () => {
        const names = ["idx_audit_logs_actor_user_id_created_at", "idx_audit_logs_created_at_id", "idx_audit_logs_entity_type_entity_id_created_at"];
        const present = async (): Promise<string[]> => {
            const result = await migrator.raw<{ rows: Array<{ indexname: string }> }>(
                "SELECT indexname FROM pg_indexes WHERE tablename = 'audit_logs' AND indexname = ANY(string_to_array(?, ',')) ORDER BY indexname",
                [names.join(",")],
            );
            return result.rows.map((row) => row.indexname);
        };
        const children = async (): Promise<number> => {
            const result = await migrator.raw<{ rows: Array<{ count: number }> }>(
                `SELECT count(*)::int AS count FROM pg_inherits i JOIN pg_class parent ON parent.oid = i.inhparent
                 WHERE parent.relname = ANY(string_to_array(?, ','))`,
                [names.join(",")],
            );
            return result.rows[0]?.count ?? -1;
        };
        const before = await children();
        expect(await present()).toEqual(names);
        expect(before).toBeGreaterThanOrEqual(names.length * 4); // default + the three migration-created monthly partitions, per index
        try {
            await migrator.transaction((trx) => auditReadIndexesMigration.down(trx));
            expect(await present()).toEqual([]);
            expect(await children()).toBe(0);
            await migrator.transaction((trx) => auditReadIndexesMigration.down(trx)); // a second down is a no-op
        } finally {
            await migrator.transaction((trx) => auditReadIndexesMigration.up(trx));
        }
        expect(await present()).toEqual(names);
        expect(await children()).toBe(before);
        await migrator.transaction((trx) => auditReadIndexesMigration.up(trx)); // IF NOT EXISTS: a second up changes nothing
        expect(await children()).toBe(before);
        const grants = await migrator.raw<{ rows: Array<{ can_select: boolean; can_update: boolean; can_delete: boolean }> }>(
            "SELECT has_table_privilege('vcare_app','audit_logs','SELECT') AS can_select, has_table_privilege('vcare_app','audit_logs','UPDATE') AS can_update, has_table_privilege('vcare_app','audit_logs','DELETE') AS can_delete",
        );
        expect(grants.rows[0]).toEqual({ can_select: true, can_update: false, can_delete: false });
    });

    it("should report UTC when SHOW TIME ZONE runs on a pooled connection (F8)", async () => {
        const results = await Promise.all(
            Array.from({ length: 3 }, () => db.raw<{ rows: Array<{ TimeZone: string }> }>("SHOW TIME ZONE")),
        );
        for (const result of results) {
            expect(result.rows[0]?.TimeZone).toBe("UTC");
        }
    });

    it("should report UTC on the readiness pool and the migrator too (F8)", async () => {
        for (const pool of [probeDb, migrator]) {
            const result = await pool.raw<{ rows: Array<{ TimeZone: string }> }>("SHOW TIME ZONE");
            expect(result.rows[0]?.TimeZone).toBe("UTC");
        }
    });

    // Review 2026-09-28 (Low): pg merges the connection string OVER createKnex's `options: "-c TimeZone=UTC"`, so a
    // DATABASE_URL carrying `options` must never reach a pool — env validation rejects it (spec §3.4.1).
    it("should reject at env validation a DATABASE_URL whose options pg would apply over TimeZone=UTC", async () => {
        const url = new URL(process.env.DATABASE_URL ?? "");
        url.searchParams.set("options", "-c TimeZone=America/New_York");

        expect(() => parseEnv({ DATABASE_URL: url.toString(), REDIS_URL: process.env.REDIS_URL })).toThrow(
            InvalidEnvError,
        );

        // Why the guard exists: bypassing env validation, pg really does let the URL win.
        const unguarded = createKnex({
            url: url.toString(),
            poolMax: 1,
            statementTimeoutMs: 2_000,
            applicationName: "care-test",
        });
        try {
            const result = await unguarded.raw<{ rows: Array<{ TimeZone: string }> }>("SHOW TIME ZONE");
            expect(result.rows[0]?.TimeZone).toBe("America/New_York");
        } finally {
            await unguarded.destroy();
        }
    });

    it("should apply the 2 s statement timeout on the care-api pool and none on the migrator", async () => {
        const api = await db.raw<{ rows: Array<{ statement_timeout: string }> }>("SHOW statement_timeout");
        expect(api.rows[0]?.statement_timeout).toBe("2s");
        const migrate = await migrator.raw<{ rows: Array<{ statement_timeout: string }> }>("SHOW statement_timeout");
        expect(migrate.rows[0]?.statement_timeout).toBe("0");
    });

    it("should return int8 as a number and date as a plain string when reading from Postgres (F8)", async () => {
        const result = await db.raw<{ rows: Array<{ big: unknown; count: unknown; day: unknown; at: unknown }> }>(
            `SELECT 9007199254740991::int8 AS big, COUNT(*) AS count, DATE '2026-03-29' AS day,
                    TIMESTAMPTZ '2026-03-29T01:30:00+02:00' AS at FROM generate_series(1, 3)`,
        );
        const row = result.rows[0];
        expect(row?.big).toBe(Number.MAX_SAFE_INTEGER);
        expect(row?.count).toBe(3);
        expect(row?.day).toBe("2026-03-29");
        expect(row?.at).toBeInstanceOf(Date);
        expect((row?.at as Date).toISOString()).toBe("2026-03-28T23:30:00.000Z");
    });

    it("should fail loudly when an int8 value exceeds Number.MAX_SAFE_INTEGER", async () => {
        await expect(db.raw("SELECT 9007199254740993::int8 AS big")).rejects.toThrow("MAX_SAFE_INTEGER");
    });
});
