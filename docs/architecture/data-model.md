---
title: Data Model
owner: care-team
service: care-service
status: draft
diataxis: reference
last_verified: 2026-12-14
tags: [data-model, postgresql, schema, indexes, erd]
related: [help-articles-spec, scheduling-slots, clinical-records, integration, file-handling, records-spec, record-attachments-spec, access-spec, specialties-spec, doctors-spec, adr-0018-db-role-split-explicit-grants-partition-function, adr-0002-slots-never-stored, adr-0003-db-exclusion-constraint, adr-0013-verified-direct-upload-lifecycle, ai-assist, adr-0036-ai-and-audit-retention]
---

# Data Model — care-service

PostgreSQL 17, one database owned by Care. **Built so far:** foundation (2026-09-28) —
`20260915000000_create_extension_btree_gist` (the extension only); access (2026-10-02) — `create_app_role` (the
`NOLOGIN` group role `vcare_app`), `create_audit_logs`, `create_audit_logs_ensure_partitions` (see `audit_logs`
below); specialties (2026-10-04) — `20261004120000_create_specialties`, `20261004120100_seed_specialties_starter_catalog`
(see `specialties` below); doctors (2026-10-05) — `20261005120000_create_doctor_profiles`,
`20261005120100_create_doctor_languages`, `20261005120200_create_doctor_specialties`; verification (2026-10-08) — `20261007120000_create_upload_intents`, `20261007120100_create_verification_documents`, `20261007120200_create_identity_sync_jobs`, `20261007120300_add_verification_queue_index` (see `verification_documents`, `upload_intents`, `identity_sync_jobs` below; each grants `vcare_app` explicitly: `upload_intents` SELECT, INSERT, UPDATE, DELETE; `verification_documents` and `identity_sync_jobs` SELECT, INSERT, UPDATE, never DELETE); schedules (2026-10-09) — `20261008120000_create_working_hours`, `20261008120100_create_schedule_exceptions`, `20261008120200_create_consultation_types` (see `working_hours`, `schedule_exceptions`, `consultation_types` below; each grants `vcare_app` SELECT, INSERT, UPDATE and sequence USAGE, never DELETE or TRUNCATE); patients (2026-10-11) — `20261011120000_create_patient_profiles`; consultations (2026-10-12) — `20261011130000_create_consultations` (grants `SELECT, INSERT, UPDATE`, no `DELETE`), `20261011130100_create_notification_outbox` (insert side only: grants `SELECT, INSERT`; see `consultations` and `notification_outbox` below); records (2026-10-18) — `20261017120000_create_medical_records` (table, lock `CHECK`, trigger, column-level `UPDATE` grant), `20261017120100_create_medical_record_amendments` (append-only by grant), `20261017120200_add_consultations_follow_up_fk` (the deferred FK; no table); see `medical_records` and `medical_record_amendments` below; record-attachments (2026-10-20) — `20261018120000_create_record_attachments` (table, partial index, delete-after-lock trigger, column-level grants), `20261018120100_comment_upload_intents_description` (a column comment only); see `record_attachments` and `upload_intents` below; availability slice 2 (2026-10-23) — `20261021120000_add_doctor_discovery_indexes` (three indexes on existing tables, no table, column, constraint or grant change; see `doctor_profiles` and `doctor_languages` below); help-articles (2026-10-29) — `20261029120000_create_help_articles` (see `help_articles` below; grants `vcare_app` `SELECT, INSERT, UPDATE` and sequence `USAGE`, never `DELETE` or `TRUNCATE`); ai-assist (2026-12-12 and 13) — `20261212120000_create_ai_usage_daily`, `20261212120100_add_followup_reason_urgent_review`, `20261212130000_create_ai_drafts`, `20261212140000_add_ai_retention_grants_and_indexes`, `20261212140100_create_audit_logs_detach_partitions`, `20261213090000_add_ai_drafts_parse_cap_index` (see `ai_drafts`, `ai_usage_daily` and `audit_logs` below). `knex_migrations` records migration names without the file extension. Every table below is built; the DDL is written in the style migrations
use (`knex.raw`, see the `write-migration` skill). Conventions:

- `id BIGSERIAL` everywhere; FKs `BIGINT` with named constraints and a leading-column index.
- Identity references are `*_user_id BIGINT` with **no FK** (`-- Identity user id`).
- All instants `TIMESTAMPTZ` (UTC sessions). Wall-clock schedule times are `TIME` interpreted in `doctor_profiles.timezone`.
- Enum-like columns are `VARCHAR … CHECK (… IN (…))`, never native `ENUM`; no defaults on critical columns.
- Soft delete (`deleted_at`) for profiles, records, attachments, help articles, consultation types, exceptions,
  working hours. Uniqueness among live rows uses partial unique indexes.
- `ON DELETE RESTRICT` everywhere; clinical tables never cascade.
- Every index names the query it serves. There is **no slots or availability table** ([ADR 0002](../adr/0002-slots-never-stored.md)).
- **Roles and grants** ([ADR 0018](../adr/0018-db-role-split-explicit-grants-partition-function.md)): the owner `care`
  owns everything and runs migrations; the app login `care_app` (member of `vcare_app`) is what `care-api` and
  `care-worker` use. Every table migration grants `vcare_app` explicitly (no `ALTER DEFAULT PRIVILEGES`); append-only
  tables get `INSERT, SELECT` only (+ `USAGE` on their sequence), the `INSERT` column-level so the app can never set
  `id` or `created_at`.

## ERD

```mermaid
erDiagram
    specialties ||--o{ doctor_specialties : "linked by"
    doctor_profiles ||--o{ doctor_specialties : has
    doctor_profiles ||--o{ doctor_languages : speaks
    doctor_profiles ||--o{ verification_documents : uploads
    doctor_profiles ||--o{ working_hours : sets
    doctor_profiles ||--o{ schedule_exceptions : blocks
    doctor_profiles ||--o{ consultation_types : offers
    doctor_profiles ||--o{ identity_sync_jobs : "synced by"
    consultation_types ||--o{ consultations : "typed as"
    consultations ||--o| medical_records : produces
    medical_records ||--o{ medical_record_amendments : "corrected by"
    medical_records ||--o{ record_attachments : has
    medical_records ||--o{ consultations : "follow-up of"
    consultations ||--o{ ai_drafts : "drafted for"
    patient_profiles }o..o{ consultations : "patient_user_id (logical)"
    doctor_profiles }o..o{ consultations : "doctor_user_id (logical)"
```

Dotted lines are logical joins on Identity user ids (`doctor_profiles.user_id = consultations.doctor_user_id`),
not FKs: `consultations` keys doctors by user id so the exclusion constraint and every cross-service call use the
same stable person id.

---

## `specialties`
**Built by `specialties` (2026-10-04)** — migration `20261004120000_create_specialties`; the 20-row synthetic starter
catalog is the separate data migration `20261004120100_seed_specialties_starter_catalog` (`ON CONFLICT DO NOTHING`;
its `down` removes only unreferenced starter slugs). Detail: [specialties spec](../specialties/spec.md) §2.
```sql
CREATE TABLE specialties (
    id           BIGSERIAL PRIMARY KEY,
    name         VARCHAR(100) NOT NULL,
    slug         VARCHAR(100) NOT NULL,
    description  TEXT,
    is_active    BOOLEAN NOT NULL,                     -- no default: the INSERT states it
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),   -- set by the UPDATE statement, no trigger
    CONSTRAINT uq_specialties_slug UNIQUE (slug),
    CONSTRAINT uq_specialties_name UNIQUE (name),      -- case-sensitive (database default collation)
    CONSTRAINT chk_specialties_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    CONSTRAINT chk_specialties_name_length CHECK (char_length(name) >= 2),
    CONSTRAINT chk_specialties_description_length CHECK (description IS NULL OR char_length(description) <= 2000)
);
-- No soft delete: specialties are deactivated (is_active=false), never removed, because doctor links reference them.
-- GET /api/specialties keyset page:
--   SELECT … FROM specialties [WHERE is_active = true] [AND (name, id) > ($name, $id)] ORDER BY name ASC, id ASC LIMIT $n
CREATE INDEX idx_specialties_name_id ON specialties (name, id);
-- uq_specialties_slug also serves: search filter ?specialty=<slug> → SELECT id FROM specialties WHERE slug = $1
GRANT SELECT, INSERT, UPDATE ON specialties TO vcare_app;   -- no DELETE, no TRUNCATE (never deleted)
GRANT USAGE ON SEQUENCE specialties_id_seq TO vcare_app;
```
The two length checks and `VARCHAR(100)` count characters (code points); the API DTOs count the same unit and reject
control characters in `name` and NUL in `description`, so valid input never reaches a database error.

## `doctor_profiles`
```sql
CREATE TABLE doctor_profiles (
    id                     BIGSERIAL PRIMARY KEY,
    user_id                BIGINT NOT NULL,              -- Identity user id
    headline               VARCHAR(160) NOT NULL,
    bio                    TEXT,
    years_experience       INT NOT NULL,
    consultation_fee       INT NOT NULL,                 -- minor units, no default
    currency               CHAR(3) NOT NULL,
    default_slot_minutes   INT NOT NULL,
    timezone               VARCHAR(64) NOT NULL,         -- IANA, validated with luxon
    is_accepting_patients  BOOLEAN NOT NULL,
    verification_status    VARCHAR(16) NOT NULL,
    submitted_at           TIMESTAMPTZ,
    reviewed_by            BIGINT,                       -- Identity user id (admin)
    review_note            TEXT,
    decided_at             TIMESTAMPTZ,
    identity_sync_status   VARCHAR(16) NOT NULL,
    suspended_at           TIMESTAMPTZ,
    suspended_by           BIGINT,                       -- Identity user id (admin)
    suspension_reason      TEXT,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at             TIMESTAMPTZ,
    CONSTRAINT chk_doctor_profiles_verification_status
        CHECK (verification_status IN ('draft', 'submitted', 'approved', 'rejected')),
    CONSTRAINT chk_doctor_profiles_identity_sync_status
        CHECK (identity_sync_status IN ('not_required', 'pending', 'synced', 'failed')),
    CONSTRAINT chk_doctor_profiles_years_experience CHECK (years_experience BETWEEN 0 AND 70),
    CONSTRAINT chk_doctor_profiles_fee CHECK (consultation_fee >= 0),
    CONSTRAINT chk_doctor_profiles_currency CHECK (currency ~ '^[A-Z]{3}$'),
    CONSTRAINT chk_doctor_profiles_default_slot CHECK (default_slot_minutes BETWEEN 5 AND 240),
    CONSTRAINT chk_doctor_profiles_headline_length CHECK (char_length(headline) >= 5),
    CONSTRAINT chk_doctor_profiles_bio_length CHECK (bio IS NULL OR char_length(bio) <= 4000),
    CONSTRAINT chk_doctor_profiles_suspension
        CHECK ((suspended_at IS NULL AND suspension_reason IS NULL)
            OR (suspended_at IS NOT NULL AND suspension_reason IS NOT NULL)),
    CONSTRAINT chk_doctor_profiles_decision
        CHECK (verification_status NOT IN ('approved', 'rejected') OR decided_at IS NOT NULL)
);

-- One live profile per doctor account. Serves every /doctors/me/* policy lookup:
--   SELECT … FROM doctor_profiles WHERE user_id = $auth.userId AND deleted_at IS NULL
-- and GET /doctors/:doctorUserId, PATCH /admin/doctors/:doctorUserId/suspend (and /internal/doctors/:userId/summary, designed, not built).
CREATE UNIQUE INDEX uq_doctor_profiles_user_id ON doctor_profiles (user_id) WHERE deleted_at IS NULL;

-- Search candidate set (Domain rule 6) ordered/filtered by fee:
--   WHERE verification_status='approved' AND identity_sync_status='synced' AND suspended_at IS NULL
--     AND is_accepting_patients AND deleted_at IS NULL AND consultation_fee BETWEEN $min AND $max
--   ORDER BY consultation_fee, id  (sort=price keyset)
CREATE INDEX idx_doctor_profiles_bookable_fee_id ON doctor_profiles (consultation_fee, id)
    WHERE verification_status = 'approved' AND identity_sync_status = 'synced'
      AND suspended_at IS NULL AND is_accepting_patients AND deleted_at IS NULL;

-- sort=experience keyset: ORDER BY years_experience DESC, id DESC on the same bookable subset.
CREATE INDEX idx_doctor_profiles_bookable_experience_id ON doctor_profiles (years_experience DESC, id DESC)
    WHERE verification_status = 'approved' AND identity_sync_status = 'synced'
      AND suspended_at IS NULL AND is_accepting_patients AND deleted_at IS NULL;

-- Admin verification queue: GET /admin/applications?status=submitted ORDER BY submitted_at, id
CREATE INDEX idx_doctor_profiles_verification_status_submitted_at_id
    ON doctor_profiles (verification_status, submitted_at, id) WHERE deleted_at IS NULL;
```
**As built:** `uq_doctor_profiles_user_id` and (since verification, 2026-10-08)
`idx_doctor_profiles_verification_status_submitted_at_id` exist among the profile indexes above. The fee and
experience indexes are **built** by `availability` slice 2 (migration `20261021120000_add_doctor_discovery_indexes`, 2026-10-23; the planner uses them for the path A keyset pages, and the unfiltered candidate scan stays inside the bookable subset, see the availability spec section 14). The migration comments the Identity user-id
columns and grants `vcare_app` `SELECT, INSERT, UPDATE` but no `DELETE`; the two link-table migrations grant
`DELETE` for set replacement, and the specialties link also grants `UPDATE` to move the primary flag.
The language-code search index below was built by the same migration. Each link table's unique constraint covers its
`doctor_profile_id` FK; the specialties link has its `specialty_id` leading-column index.

The verification **application** is a view over this row plus its documents (application id = profile id,
one per doctor). `identity_sync_status` gates bookability together with `verification_status` (Case 1) and
tracks Case 3 confirmation.

## `doctor_specialties`
```sql
CREATE TABLE doctor_specialties (
    id                 BIGSERIAL PRIMARY KEY,
    doctor_profile_id  BIGINT NOT NULL,
    specialty_id       BIGINT NOT NULL,
    is_primary         BOOLEAN NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT fk_doctor_specialties_doctor_profile_id FOREIGN KEY (doctor_profile_id) REFERENCES doctor_profiles(id) ON DELETE RESTRICT,
    CONSTRAINT fk_doctor_specialties_specialty_id FOREIGN KEY (specialty_id) REFERENCES specialties(id) ON DELETE RESTRICT,
    CONSTRAINT uq_doctor_specialties_doctor_profile_id_specialty_id UNIQUE (doctor_profile_id, specialty_id)
);
-- The unique constraint covers the doctor_profile_id FK and serves: load specialties for a page of doctors
--   WHERE doctor_profile_id = ANY($1)
-- Search filter ?specialty=: EXISTS (… WHERE specialty_id = $1 AND doctor_profile_id = dp.id); also covers the specialty_id FK.
CREATE INDEX idx_doctor_specialties_specialty_id_doctor_profile_id ON doctor_specialties (specialty_id, doctor_profile_id);
-- At most one primary specialty per doctor.
CREATE UNIQUE INDEX uq_doctor_specialties_primary ON doctor_specialties (doctor_profile_id) WHERE is_primary;
```
Doctors apply a set diff when specialties change: removed links are deleted, new links inserted, and the primary
flag moved. Link rows are not soft-delete entities.

## `doctor_languages`
```sql
CREATE TABLE doctor_languages (
    id                 BIGSERIAL PRIMARY KEY,
    doctor_profile_id  BIGINT NOT NULL,
    language_code      CHAR(2) NOT NULL,              -- ISO 639-1
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT fk_doctor_languages_doctor_profile_id FOREIGN KEY (doctor_profile_id) REFERENCES doctor_profiles(id) ON DELETE RESTRICT,
    CONSTRAINT uq_doctor_languages_doctor_profile_id_language_code UNIQUE (doctor_profile_id, language_code),
    CONSTRAINT chk_doctor_languages_code CHECK (language_code ~ '^[a-z]{2}$')
);
-- Search filter ?language=ar: EXISTS (SELECT 1 FROM doctor_languages WHERE language_code = $1 AND doctor_profile_id = dp.id)
CREATE INDEX idx_doctor_languages_language_code_doctor_profile_id ON doctor_languages (language_code, doctor_profile_id);
```
**Decision — join table, not a `TEXT[]` column.** Both work for "doctors who speak X". The join table was chosen
because (1) it follows the same btree `EXISTS` pattern as specialties, so the search query combines filters
uniformly and the planner uses composite btree indexes rather than a GIN index whose selectivity estimates are
poorer; (2) each value gets a real `CHECK` and uniqueness per doctor; (3) it leaves room for per-language
attributes (proficiency) without a migration of an array column. Cost: one extra table and a batched load per
page (`WHERE doctor_profile_id = ANY($1)`, served by the unique constraint).

## `verification_documents`
```sql
CREATE TABLE verification_documents (
    id                 BIGSERIAL PRIMARY KEY,
    doctor_profile_id  BIGINT NOT NULL,
    type               VARCHAR(16) NOT NULL,
    object_key         VARCHAR(512) NOT NULL,          -- storage key, never a URL; never logged
    file_type          VARCHAR(32) NOT NULL,
    size_bytes         INT NOT NULL,
    status             VARCHAR(16) NOT NULL,
    reviewed_by        BIGINT,                         -- Identity user id (admin)
    review_note        TEXT,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at         TIMESTAMPTZ,
    CONSTRAINT fk_verification_documents_doctor_profile_id FOREIGN KEY (doctor_profile_id) REFERENCES doctor_profiles(id) ON DELETE RESTRICT,
    CONSTRAINT uq_verification_documents_object_key UNIQUE (object_key),
    CONSTRAINT chk_verification_documents_type CHECK (type IN ('license', 'id', 'degree')),
    CONSTRAINT chk_verification_documents_file_type CHECK (file_type IN ('application/pdf', 'image/jpeg', 'image/png')),
    CONSTRAINT chk_verification_documents_size CHECK (size_bytes BETWEEN 1 AND 10485760),
    CONSTRAINT chk_verification_documents_status CHECK (status IN ('uploaded', 'accepted', 'rejected'))
);
-- Application view and submit precondition: documents of a profile by type
--   WHERE doctor_profile_id = $1 AND deleted_at IS NULL ORDER BY type, id
CREATE INDEX idx_verification_documents_doctor_profile_id_type ON verification_documents (doctor_profile_id, type) WHERE deleted_at IS NULL;
```
**Built** by verification (migration `20261007120100`). The app role has no `DELETE`: removal sets `deleted_at`, the final object stays under the bucket retention policy. A row exists only after `complete` verified the stored bytes; `file_type` is the detected type.

## `working_hours`
```sql
CREATE TABLE working_hours (
    id                 BIGSERIAL PRIMARY KEY,
    doctor_profile_id  BIGINT NOT NULL,
    weekday            SMALLINT NOT NULL,              -- ISO 1 = Monday … 7 = Sunday, doctor-local
    start_time         TIME NOT NULL,
    end_time           TIME NOT NULL,                  -- '24:00' allowed for a shift ending at midnight
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at         TIMESTAMPTZ,
    CONSTRAINT fk_working_hours_doctor_profile_id FOREIGN KEY (doctor_profile_id) REFERENCES doctor_profiles(id) ON DELETE RESTRICT,
    CONSTRAINT chk_working_hours_weekday CHECK (weekday BETWEEN 1 AND 7),
    CONSTRAINT chk_working_hours_time_order CHECK (end_time > start_time),
    CONSTRAINT chk_working_hours_whole_minutes CHECK (EXTRACT(SECOND FROM start_time) = 0 AND EXTRACT(SECOND FROM end_time) = 0),
    -- Safety net behind the service's overlap validation; half-open, so touching intervals (09:00-12:00, 12:00-14:00) are allowed. Needs btree_gist.
    CONSTRAINT excl_working_hours_no_overlap EXCLUDE USING gist (
        doctor_profile_id WITH =, weekday WITH =,
        int4range((EXTRACT(EPOCH FROM start_time))::int, (EXTRACT(EPOCH FROM end_time))::int, '[)') WITH &&
    ) WHERE (deleted_at IS NULL)
);
-- Slot computation query 2 and GET /doctors/me/working-hours:
--   WHERE doctor_profile_id = $1 AND deleted_at IS NULL ORDER BY weekday, start_time
CREATE INDEX idx_working_hours_doctor_profile_id ON working_hours (doctor_profile_id, weekday, start_time) WHERE deleted_at IS NULL;
```
Several rows per weekday model split shifts; overlap between a doctor's intervals on one weekday is rejected by
the service (the set is replaced atomically by `PUT`, which soft-deletes the old rows in the same transaction).
**Built** by schedules (migration `20261008120000`). As built, the database also enforces non-overlap: `excl_working_hours_no_overlap` (a safety net behind the service; a `23P01` can only follow a service bug and surfaces as `500`, the transaction rolls back) and `chk_working_hours_whole_minutes` (no seconds). `vcare_app` holds `SELECT, INSERT, UPDATE` and sequence `USAGE`; no `DELETE`/`TRUNCATE` (removal sets `deleted_at`).

## `schedule_exceptions`
```sql
CREATE TABLE schedule_exceptions (
    id                 BIGSERIAL PRIMARY KEY,
    doctor_profile_id  BIGINT NOT NULL,
    date               DATE NOT NULL,                  -- doctor-local date
    type               VARCHAR(16) NOT NULL,
    start_time         TIME,
    end_time           TIME,
    reason             VARCHAR(500),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at         TIMESTAMPTZ,
    CONSTRAINT fk_schedule_exceptions_doctor_profile_id FOREIGN KEY (doctor_profile_id) REFERENCES doctor_profiles(id) ON DELETE RESTRICT,
    CONSTRAINT chk_schedule_exceptions_type CHECK (type IN ('day_off', 'custom_hours')),
    CONSTRAINT chk_schedule_exceptions_shape CHECK (
        (type = 'day_off' AND start_time IS NULL AND end_time IS NULL)
     OR (type = 'custom_hours' AND start_time IS NOT NULL AND end_time IS NOT NULL AND end_time > start_time)),
    CONSTRAINT chk_schedule_exceptions_whole_minutes CHECK (
        (start_time IS NULL OR EXTRACT(SECOND FROM start_time) = 0) AND (end_time IS NULL OR EXTRACT(SECOND FROM end_time) = 0))
);
-- One live exception per doctor-local date; also the FK index. Serves slot computation query 3:
--   WHERE doctor_profile_id = $1 AND date BETWEEN $fromDate - 1 AND $toDate + 1 AND deleted_at IS NULL
-- and GET /doctors/me/exceptions keyset (date, id).
CREATE UNIQUE INDEX uq_schedule_exceptions_doctor_profile_id_date ON schedule_exceptions (doctor_profile_id, date) WHERE deleted_at IS NULL;
```
**Built** by schedules (migration `20261008120100`); same grants as `working_hours`. `reason` is free text, never logged or audited. The unique index is a partial unique **index** (the service maps `23505` by its name to `409 Conflict`).

## `consultation_types`
```sql
CREATE TABLE consultation_types (
    id                 BIGSERIAL PRIMARY KEY,
    doctor_profile_id  BIGINT NOT NULL,
    name               VARCHAR(100) NOT NULL,
    duration_minutes   INT NOT NULL,
    price              INT NOT NULL,                   -- minor units, no default
    currency           CHAR(3) NOT NULL,
    is_active          BOOLEAN NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at         TIMESTAMPTZ,
    CONSTRAINT fk_consultation_types_doctor_profile_id FOREIGN KEY (doctor_profile_id) REFERENCES doctor_profiles(id) ON DELETE RESTRICT,
    CONSTRAINT chk_consultation_types_duration CHECK (duration_minutes BETWEEN 5 AND 240),
    CONSTRAINT chk_consultation_types_price CHECK (price >= 0),
    CONSTRAINT chk_consultation_types_currency CHECK (currency ~ '^[A-Z]{3}$'),
    CONSTRAINT chk_consultation_types_name_length CHECK (char_length(name) >= 2)
);
-- Unique live name per doctor; leading column covers the FK. Serves GET /doctors/me/consultation-types and the
-- per-page load WHERE doctor_profile_id = ANY($1) AND deleted_at IS NULL.
CREATE UNIQUE INDEX uq_consultation_types_doctor_profile_id_name ON consultation_types (doctor_profile_id, name) WHERE deleted_at IS NULL;
-- Domain rule 6 "at least one active type": EXISTS (… WHERE doctor_profile_id = dp.id AND is_active AND deleted_at IS NULL)
CREATE INDEX idx_consultation_types_doctor_profile_id_active ON consultation_types (doctor_profile_id) WHERE is_active AND deleted_at IS NULL;
```
**Built** by schedules (migration `20261008120200`); same grants. As built: `chk_consultation_types_name_length` (contract `minLength 2`) is added; names are unique case-sensitively per doctor among live rows; at most 20 live types per doctor (service rule, active or inactive); no route sets `deleted_at` (types are deactivated, never removed); the `isBookable` EXISTS term is served by `idx_consultation_types_doctor_profile_id_active`. `listTypesPage` EXPLAIN (integration test): the planner uses the primary key or the name index on a set of at most 20 rows per doctor, whichever it prefers, never a sequential scan (a deviation from the spec text, which named only the name index; see schedules spec section 14). The FK from `consultations.consultation_type_id` is added by the `consultations` migration.

## `consultations`
```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE consultations (
    id                     BIGSERIAL PRIMARY KEY,
    doctor_user_id         BIGINT NOT NULL,            -- Identity user id (doctor)
    patient_user_id        BIGINT NOT NULL,            -- Identity user id (patient)
    consultation_type_id   BIGINT NOT NULL,
    starts_at              TIMESTAMPTZ NOT NULL,
    ends_at                TIMESTAMPTZ NOT NULL,       -- starts_at + type.duration_minutes, computed server-side
    status                 VARCHAR(16) NOT NULL,       -- no default
    complaint_text         TEXT NOT NULL,              -- clinical; never logged, omitted from admin DTOs
    patient_timezone       VARCHAR(64) NOT NULL,
    price                  INT NOT NULL,               -- snapshot of the type price at booking
    currency               CHAR(3) NOT NULL,
    room_id                VARCHAR(128),               -- video provider room, created lazily at first join/start
    joined_at              TIMESTAMPTZ,                -- patient entered the waiting room
    started_at             TIMESTAMPTZ,
    completed_at           TIMESTAMPTZ,
    cancelled_at           TIMESTAMPTZ,
    cancel_reason          TEXT,
    cancelled_by           VARCHAR(16),
    cancelled_by_user_id   BIGINT,                     -- Identity user id
    no_show_marked_at      TIMESTAMPTZ,
    needs_admin_followup   BOOLEAN NOT NULL DEFAULT FALSE,
    followup_reason        VARCHAR(32),
    follow_up_of_record_id BIGINT,
    reminder_24h_sent_at   TIMESTAMPTZ,                -- ADR 0011; reset to NULL by reschedule
    reminder_1h_sent_at    TIMESTAMPTZ,                -- ADR 0011; reset to NULL by reschedule
    idempotency_key        UUID NOT NULL,
    request_hash           CHAR(64) NOT NULL,          -- sha256 of the booking body, for replay-vs-conflict after Redis loss
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at             TIMESTAMPTZ,
    CONSTRAINT fk_consultations_consultation_type_id FOREIGN KEY (consultation_type_id) REFERENCES consultation_types(id) ON DELETE RESTRICT,
    CONSTRAINT chk_consultations_status
        CHECK (status IN ('booked', 'waiting', 'in_progress', 'completed', 'cancelled', 'no_show')),
    CONSTRAINT chk_consultations_time_order CHECK (ends_at > starts_at),
    CONSTRAINT chk_consultations_price CHECK (price >= 0),
    CONSTRAINT chk_consultations_cancelled_by CHECK (cancelled_by IS NULL OR cancelled_by IN ('patient', 'doctor', 'admin')),
    CONSTRAINT chk_consultations_cancel_shape
        CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL)),
    CONSTRAINT chk_consultations_followup_reason
        CHECK (followup_reason IS NULL OR followup_reason IN ('doctor_suspended', 'schedule_blocked', 'urgent_review')),
    CONSTRAINT uq_consultations_idempotency UNIQUE (patient_user_id, idempotency_key)
);

-- Domain rule 1 — the guarantee (verbatim from CLAUDE.md → Database rules). Half-open ranges allow back-to-back.
ALTER TABLE consultations
  ADD CONSTRAINT excl_consultations_doctor_no_overlap
  EXCLUDE USING gist (doctor_user_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
  WHERE (status NOT IN ('cancelled', 'no_show') AND deleted_at IS NULL);
-- Its GiST index also serves slot computation query 5, conflict detection for schedule changes, and the calendar:
--   WHERE doctor_user_id = $1 AND tstzrange(starts_at, ends_at, '[)') && tstzrange($from, $to, '[)')
--     AND status IN ('booked','waiting','in_progress') AND deleted_at IS NULL
-- (As built, the slot-computation busy statement also counts 'completed': the constraint holds a completed row's planned interval,
--  so every status but 'cancelled' and 'no_show' is busy; availability AV-R4, review 2026-10-23.)
-- No duplicate btree for that query.

-- uq_consultations_idempotency serves the in-transaction replay check:
--   WHERE patient_user_id = $auth.userId AND idempotency_key = $key

-- Patient list GET /consultations?scope=upcoming|past keyset on (starts_at, id):
--   WHERE patient_user_id = $1 AND deleted_at IS NULL AND starts_at >= now() ORDER BY starts_at, id
CREATE INDEX idx_consultations_patient_user_id_starts_at_id ON consultations (patient_user_id, starts_at, id) WHERE deleted_at IS NULL;

-- Doctor list GET /consultations (doctor) and the terminal-inclusive calendar/list:
--   WHERE doctor_user_id = $1 AND deleted_at IS NULL AND starts_at BETWEEN … ORDER BY starts_at, id
CREATE INDEX idx_consultations_doctor_user_id_starts_at_id ON consultations (doctor_user_id, starts_at, id) WHERE deleted_at IS NULL;

-- Doctor↔patient relationship check for GET /patients/:id, /patients/:id/records, /records/:id:
--   EXISTS (SELECT 1 FROM consultations WHERE doctor_user_id = $auth AND patient_user_id = $1
--           AND status IN ('booked','waiting','in_progress','completed') AND deleted_at IS NULL)
CREATE INDEX idx_consultations_doctor_user_id_patient_user_id ON consultations (doctor_user_id, patient_user_id)
    WHERE deleted_at IS NULL AND status IN ('booked', 'waiting', 'in_progress', 'completed');

-- FK index + "type in use" check on type changes: WHERE consultation_type_id = $1
CREATE INDEX idx_consultations_consultation_type_id ON consultations (consultation_type_id);

-- Admin follow-up queue GET /consultations?needsAdminFollowup=true ORDER BY starts_at, id
-- (as built the predicate includes 'in_progress': schedule blocks and suspension flag in_progress rows too)
CREATE INDEX idx_consultations_followup_starts_at_id ON consultations (starts_at, id)
    WHERE needs_admin_followup AND deleted_at IS NULL AND status IN ('booked', 'waiting', 'in_progress');

-- Admin list with no participant filter (as built, added by consultations):
--   WHERE deleted_at IS NULL [scope/status/from/to] ORDER BY starts_at, id LIMIT $n + 1
CREATE INDEX idx_consultations_starts_at_id ON consultations (starts_at, id) WHERE deleted_at IS NULL;

-- Reminder scan (care-worker, every minute, ADR 0011) — NOT created yet; the notification/worker unit adds it with its query:
--   WHERE status = 'booked' AND deleted_at IS NULL AND starts_at BETWEEN now() AND now() + interval '24 hours'
--     AND (reminder_24h_sent_at IS NULL OR reminder_1h_sent_at IS NULL) ORDER BY starts_at LIMIT 200
CREATE INDEX idx_consultations_booked_starts_at ON consultations (starts_at) WHERE status = 'booked' AND deleted_at IS NULL;

-- FK index for follow-up bookings: WHERE follow_up_of_record_id = $1
CREATE INDEX idx_consultations_follow_up_of_record_id ON consultations (follow_up_of_record_id) WHERE follow_up_of_record_id IS NOT NULL;
-- fk_consultations_follow_up_of_record_id is added after medical_records exists (circular reference);
-- built by the records migration 20261017120200 (SET LOCAL lock_timeout = '5s' first: it takes SHARE ROW EXCLUSIVE on consultations):
ALTER TABLE consultations ADD CONSTRAINT fk_consultations_follow_up_of_record_id
    FOREIGN KEY (follow_up_of_record_id) REFERENCES medical_records(id) ON DELETE RESTRICT;
```
**Built** by `consultations` (migrations `20261011130000`, `20261011130100`). As built: everything above, including `idx_consultations_follow_up_of_record_id`, `idx_consultations_booked_starts_at` (reminder scan, migration `20261012120100`) and, since the `records` module (2026-10-18, migration `20261017120200`), `fk_consultations_follow_up_of_record_id` (created by `consultations`' first migration without it, because `medical_records` did not exist yet; the column was unwritable until then, so no row could violate it). A booking with `followUpOfRecordId` is checked against the record in the booking transaction and the insert takes `FOR KEY SHARE` on the record through this FK. `vcare_app` holds `SELECT, INSERT, UPDATE` and sequence `USAGE` (no `DELETE`: soft delete only,
no route sets `deleted_at`). Reads that render a list item use the explicit `CONSULTATION_LIST_COLUMNS` projection (21 columns): it omits
`complaint_text`, `request_hash`, `idempotency_key`, `room_id`, the reminder marks, `no_show_marked_at` and `cancelled_by_user_id`, so clinical text is
not even read by a bulk list; get-one and the write paths use `CONSULTATION_COLUMNS`. Flagging (`needs_admin_followup`, `followup_reason`) skips rows
already flagged with the same reason, so a schedule-change flag notifies a patient once. `urgent_review` (added by migration `20261212120100`, `NOT VALID` then `VALIDATE`) is kept or restored by a reschedule ([consultation-lifecycle.md](./consultation-lifecycle.md)). Detail: [consultations spec](../consultations/spec.md) section 2.
Status updates are guarded: `UPDATE … SET status=$new WHERE id=$1 AND status = ANY($allowedFrom)` — zero rows
updated means `409 InvalidTransition` (Domain rule 9). SQLSTATE `23P01` on insert or reschedule maps to
`409 SlotUnavailable`.

## `patient_profiles`
```sql
CREATE TABLE patient_profiles (
    id                  BIGSERIAL PRIMARY KEY,
    user_id             BIGINT NOT NULL,                -- Identity user id
    date_of_birth       DATE,
    gender              VARCHAR(16),
    blood_type          VARCHAR(8),
    allergies           TEXT[] NOT NULL DEFAULT '{}',   -- clinical; never logged
    chronic_conditions  TEXT[] NOT NULL DEFAULT '{}',   -- clinical; never logged
    timezone            VARCHAR(64) NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at          TIMESTAMPTZ,
    CONSTRAINT chk_patient_profiles_gender CHECK (gender IS NULL OR gender IN ('female', 'male', 'other', 'undisclosed')),
    CONSTRAINT chk_patient_profiles_blood_type
        CHECK (blood_type IS NULL OR blood_type IN ('A+','A-','B+','B-','AB+','AB-','O+','O-','unknown')),
    CONSTRAINT chk_patient_profiles_allergies_len CHECK (cardinality(allergies) <= 50),
    CONSTRAINT chk_patient_profiles_conditions_len CHECK (cardinality(chronic_conditions) <= 50)
);
-- GET/PATCH /patients/me and GET /patients/:patientUserId: WHERE user_id = $1 AND deleted_at IS NULL
CREATE UNIQUE INDEX uq_patient_profiles_user_id ON patient_profiles (user_id) WHERE deleted_at IS NULL;
```
Allergies and conditions are free-text lists that are only displayed, never filtered on, so arrays are adequate here.
As built: migration `20261011120000_create_patient_profiles` (grants `SELECT, INSERT, UPDATE` to `vcare_app`). The `CHECK`s cap the item count only; per-item length, non-blank and duplicate rules are DTO-only (a CHECK cannot iterate an array without a helper function).

## `medical_records`
**Built** by `records` (2026-10-18, migration `20261017120000_create_medical_records`; [spec](../records/spec.md) section 2.1). As built:
```sql
CREATE TABLE medical_records (
    id                  BIGSERIAL PRIMARY KEY,
    consultation_id     BIGINT NOT NULL,
    patient_user_id     BIGINT NOT NULL,                -- Identity user id (denormalized from the consultation)
    doctor_user_id      BIGINT NOT NULL,                -- Identity user id (author = assigned doctor)
    chief_complaint     TEXT NOT NULL,
    examination_notes   TEXT,
    diagnosis_text      TEXT,
    diagnosis_code      VARCHAR(16),                    -- ICD-10 format only (no catalog)
    treatment_plan      TEXT,
    follow_up_in_days   INT,
    locked_at           TIMESTAMPTZ NOT NULL,           -- no default: set in SQL as NOW() + interval '24 hours'
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at          TIMESTAMPTZ,
    CONSTRAINT fk_medical_records_consultation_id FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE RESTRICT,
    CONSTRAINT chk_medical_records_lock CHECK (locked_at = created_at + interval '24 hours'),
    CONSTRAINT chk_medical_records_follow_up CHECK (follow_up_in_days IS NULL OR follow_up_in_days BETWEEN 1 AND 365),
    CONSTRAINT chk_medical_records_diagnosis_code CHECK (diagnosis_code IS NULL OR diagnosis_code ~ '^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$')
);
-- Domain rule 13: one record per consultation (live). Serves the create-gate duplicate check, the hasRecord batch
-- (WHERE consultation_id = ANY($1) AND deleted_at IS NULL) and the concurrent-create guarantee (23505 -> 409 Conflict); covers the consultation_id FK.
CREATE UNIQUE INDEX uq_medical_records_consultation_id ON medical_records (consultation_id) WHERE deleted_at IS NULL;
-- Patient timeline GET /patients/:id/records keyset newest first:
--   WHERE patient_user_id = $1 AND deleted_at IS NULL [AND (created_at, id) < ($t, $id)] ORDER BY created_at DESC, id DESC LIMIT $n + 1
CREATE INDEX idx_medical_records_patient_user_id_created_at_id ON medical_records (patient_user_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

-- Domain rule 15 at the database level. The CONSTRAINT option lets the service recognize the refusal by error.constraint
-- (lib/knex/pg-errors checkViolationConstraint) and map it to 409 RecordLocked:
CREATE OR REPLACE FUNCTION forbid_update_after_lock() RETURNS trigger AS $$
BEGIN
    IF OLD.locked_at <= NOW() THEN
        RAISE EXCEPTION 'record % is locked', OLD.id
            USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_medical_records_forbid_update_after_lock';
    END IF;
    RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_medical_records_forbid_update_after_lock
    BEFORE UPDATE ON medical_records FOR EACH ROW EXECUTE FUNCTION forbid_update_after_lock();

-- Grants (ADR 0018), least privilege: no DELETE, no TRUNCATE; UPDATE is column-level so the app role can never move the lock or re-home a record.
GRANT SELECT, INSERT ON medical_records TO vcare_app;
GRANT UPDATE (chief_complaint, examination_notes, diagnosis_text, diagnosis_code, treatment_plan, follow_up_in_days, updated_at) ON medical_records TO vcare_app;
GRANT USAGE ON SEQUENCE medical_records_id_seq TO vcare_app;
```
As built, beyond the original design: the extra `chk_medical_records_diagnosis_code` (the migration file writes the quantifier escaped because `knex.raw` reads a bare `?` as a binding; the stored pattern is as shown), the trigger `CONSTRAINT` option, and the column-level `UPDATE` grant (an `UPDATE` of `id`, `consultation_id`, `patient_user_id`, `doctor_user_id`, `locked_at`, `created_at` or `deleted_at` fails with `42501`). The trigger refuses every `UPDATE` once `OLD.locked_at <= NOW()`, a soft delete included; no route sets `deleted_at`. `COMMENT ON` marks the clinical columns "Clinical; never logged". The migration was edited in place before merge (the grant was table-level `UPDATE` at first): a dev database that already ran the earlier file needs `npm run migrate:rollback` and `npm run migrate` ([records spec 2.6](../records/spec.md)).

## `medical_record_amendments`
**Built** by `records` (migration `20261017120100_create_medical_record_amendments`; spec 2.2). As built:
```sql
CREATE TABLE medical_record_amendments (
    id                  BIGSERIAL PRIMARY KEY,
    medical_record_id   BIGINT NOT NULL,
    author_user_id      BIGINT NOT NULL,                -- Identity user id (assigned doctor)
    chief_complaint     TEXT,
    examination_notes   TEXT,
    diagnosis_text      TEXT,
    diagnosis_code      VARCHAR(16),
    treatment_plan      TEXT,
    follow_up_in_days   INT,
    reason              TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT fk_medical_record_amendments_medical_record_id FOREIGN KEY (medical_record_id) REFERENCES medical_records(id) ON DELETE RESTRICT,
    CONSTRAINT chk_medical_record_amendments_nonempty CHECK (
        chief_complaint IS NOT NULL OR examination_notes IS NOT NULL OR diagnosis_text IS NOT NULL
     OR diagnosis_code IS NOT NULL OR treatment_plan IS NOT NULL OR follow_up_in_days IS NOT NULL),
    CONSTRAINT chk_medical_record_amendments_follow_up CHECK (follow_up_in_days IS NULL OR follow_up_in_days BETWEEN 1 AND 365),
    CONSTRAINT chk_medical_record_amendments_diagnosis_code CHECK (diagnosis_code IS NULL OR diagnosis_code ~ '^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$')
);
-- Record view and timeline load the amendments of a whole page in ONE query:
--   WHERE medical_record_id = ANY($1) ORDER BY id   (id order is append order: ids are assigned after the record row lock;
--   created_at is the transaction start and can invert under a double submit). Also the index of the FK.
CREATE INDEX idx_medical_record_amendments_medical_record_id_id ON medical_record_amendments (medical_record_id, id);
-- Append-only by grant (ADR 0018); no REVOKE needed because nothing else is granted: SELECT and a column-level INSERT,
-- so the app can never set id or created_at and holds no UPDATE, DELETE or TRUNCATE.
GRANT SELECT ON medical_record_amendments TO vcare_app;
GRANT INSERT (medical_record_id, author_user_id, chief_complaint, examination_notes, diagnosis_text, diagnosis_code, treatment_plan, follow_up_in_days, reason)
    ON medical_record_amendments TO vcare_app;
GRANT USAGE ON SEQUENCE medical_record_amendments_id_seq TO vcare_app;
```
As built, beyond the original design: two extra `CHECK`s (`follow_up_in_days` range and the diagnosis-code format), the positive grants in place of `REVOKE UPDATE, DELETE`, and the index `(medical_record_id, id)` (renamed from `..._created_at` by the in-place edit before merge). `reason` is `NOT NULL` and deliberately outside the non-empty `CHECK`; the `CHECK` is why a field cannot be cleared to null by an amendment (accepted MVP limitation).

## `record_attachments`
**Built** by `record-attachments` (2026-10-20, migration `20261018120000_create_record_attachments`; [spec](../record-attachments/spec.md) section 3.1). As built:
```sql
CREATE TABLE record_attachments (
    id                   BIGSERIAL PRIMARY KEY,
    medical_record_id    BIGINT NOT NULL,
    uploaded_by_user_id  BIGINT NOT NULL,               -- Identity user id (always the record's author)
    object_key           VARCHAR(512) NOT NULL,         -- record-attachments/<uuid>; never a URL; never logged
    file_type            VARCHAR(32) NOT NULL,          -- the DETECTED type
    size_bytes           INT NOT NULL,                  -- the HEAD size
    description          VARCHAR(500),                  -- clinical free text; never logged
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at           TIMESTAMPTZ,
    CONSTRAINT fk_record_attachments_medical_record_id FOREIGN KEY (medical_record_id) REFERENCES medical_records(id) ON DELETE RESTRICT,
    CONSTRAINT uq_record_attachments_object_key UNIQUE (object_key),
    CONSTRAINT chk_record_attachments_file_type CHECK (file_type IN ('application/pdf', 'image/jpeg', 'image/png')),
    CONSTRAINT chk_record_attachments_size CHECK (size_bytes BETWEEN 1 AND 10485760),
    CONSTRAINT chk_record_attachments_description CHECK (description IS NULL OR btrim(description) <> '')
);
-- Record view, timeline page, PATCH 200: WHERE medical_record_id = ANY($1) AND deleted_at IS NULL ORDER BY id
-- the cap count: WHERE medical_record_id = $1 AND deleted_at IS NULL; findLive(id, recordId) is planned on it too
CREATE INDEX idx_record_attachments_medical_record_id ON record_attachments (medical_record_id, id) WHERE deleted_at IS NULL;

-- Removal is refused once the PARENT record is locked, in the database: on the deleted_at NULL -> NOT NULL transition the
-- function reads medical_records.locked_at and raises check_violation with CONSTRAINT = the trigger name when locked_at <= NOW()
-- (the service maps it to 409 RecordLocked). Adding never touches medical_records.
CREATE OR REPLACE FUNCTION forbid_attachment_delete_after_lock() RETURNS trigger AS $$
DECLARE
    parent_locked_at TIMESTAMPTZ;
BEGIN
    IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
        SELECT locked_at INTO parent_locked_at FROM medical_records WHERE id = OLD.medical_record_id;
        IF parent_locked_at <= NOW() THEN
            RAISE EXCEPTION 'record % is locked; attachment % cannot be removed', OLD.medical_record_id, OLD.id
                USING ERRCODE = 'check_violation', CONSTRAINT = 'trg_record_attachments_forbid_delete_after_lock';
        END IF;
    END IF;
    RETURN NEW;
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_record_attachments_forbid_delete_after_lock
    BEFORE UPDATE ON record_attachments FOR EACH ROW EXECUTE FUNCTION forbid_attachment_delete_after_lock();

-- ADR 0018, column level: read, append six columns, set deleted_at. No DELETE, no TRUNCATE, no other UPDATE.
GRANT SELECT ON record_attachments TO vcare_app;
GRANT INSERT (medical_record_id, uploaded_by_user_id, object_key, file_type, size_bytes, description) ON record_attachments TO vcare_app;
GRANT UPDATE (deleted_at) ON record_attachments TO vcare_app;
GRANT USAGE ON SEQUENCE record_attachments_id_seq TO vcare_app;
```
As built, beyond the original design: `chk_record_attachments_description` (mirror of the DTO's not-blank rule), the function `forbid_attachment_delete_after_lock()` and its trigger, column-level grants, and `COMMENT ON` lines. A clinical table: no `ON DELETE CASCADE`. The cap of 20 live attachments per record is not a constraint: the service counts under `FOR NO KEY UPDATE` on the parent row. The delete-lock verdict and the trigger both read the transaction-start `NOW()` (spec section 14.2, K2). The stored object is kept after a soft delete.

## `upload_intents`
Temporary, single-use upload intents ([ADR 0013](../adr/0013-verified-direct-upload-lifecycle.md),
[file-handling.md](./file-handling.md)). Operational, never exposed: a row is **not** a document or attachment; the
real row is inserted only after `complete` verifies the stored object. `file_type` of the real row is the detected
type. `care-worker` (`upload-intent-purge`, every 5 min) closes expired intents of every kind and purges consumed rows older than 7 days. **Built** by verification (migration `20261007120000`); owned by the `upload-intents` module since the ADR 0022 extraction; `complete` serializes on a session advisory lock per intent, so concurrent completes and the purge never act on one intent together.
```sql
CREATE TABLE upload_intents (
    id              BIGSERIAL PRIMARY KEY,
    kind            VARCHAR(32) NOT NULL,
    target_id       BIGINT NOT NULL,                -- doctor_profiles.id or medical_records.id (by kind), re-checked at complete
    owner_user_id   BIGINT NOT NULL,                -- Identity user id
    document_type   VARCHAR(16),                    -- verification documents only
    description     VARCHAR(500),                   -- record attachments only; clinical free text, never logged, purged with the row after 7 days (column comment, migration 20261018120100)
    quarantine_key  VARCHAR(512) NOT NULL,          -- storage key, never a URL; never logged
    max_bytes       INT NOT NULL,
    expires_at      TIMESTAMPTZ NOT NULL,
    consumed_at     TIMESTAMPTZ,                    -- set on success, failed verification, or expiry purge
    result_id       BIGINT,                         -- id of the created document/attachment (replay)
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_upload_intents_quarantine_key UNIQUE (quarantine_key),
    CONSTRAINT chk_upload_intents_kind CHECK (kind IN ('verification_document', 'record_attachment')),
    CONSTRAINT chk_upload_intents_document_type CHECK (
        (kind = 'verification_document' AND document_type IN ('license', 'id', 'degree') AND description IS NULL)
        OR (kind = 'record_attachment' AND document_type IS NULL)),
    CONSTRAINT chk_upload_intents_max_bytes CHECK (max_bytes BETWEEN 1 AND 10485760),
    CONSTRAINT chk_upload_intents_result CHECK (result_id IS NULL OR consumed_at IS NOT NULL)
);
-- Worker purge (every kind; the former kind predicate is gone, ADR 0022): WHERE consumed_at IS NULL AND expires_at < now() ORDER BY expires_at LIMIT 500
CREATE INDEX idx_upload_intents_expires_at_open ON upload_intents (expires_at) WHERE consumed_at IS NULL;
-- Old-row purge: WHERE created_at < now() - interval '7 days'
CREATE INDEX idx_upload_intents_created_at ON upload_intents (created_at);
```
No foreign key on `target_id` (it points at one of two tables by `kind`); `complete` re-loads and re-authorizes the
target. Rows are hard-deleted by the purge because they are operational, not business data (like the outbox).

## `help_articles`
**Built** by `help-articles` (2026-10-29, migration `20261029120000_create_help_articles`; [spec](../help-articles/spec.md) section 2.2, ADR 0027). Admin-authored Markdown, not clinical data. Soft delete only: `vcare_app` holds `SELECT, INSERT, UPDATE` and `USAGE` on `help_articles_id_seq`; no `DELETE`, no `TRUNCATE` (ADR 0018). The table starts empty (no seed).
```sql
CREATE TABLE help_articles (
    id              BIGSERIAL PRIMARY KEY,
    title           VARCHAR(200) NOT NULL,
    body            TEXT NOT NULL,                      -- Markdown, stored and returned verbatim; never logged
    category        VARCHAR(32) NOT NULL,
    audience        VARCHAR(16) NOT NULL,
    is_published    BOOLEAN NOT NULL,
    published_at    TIMESTAMPTZ,                        -- set on the first publish and kept when unpublished
    created_by      BIGINT NOT NULL,                    -- Identity user id (admin); no FK
    updated_by      BIGINT NOT NULL,                    -- Identity user id (admin); no FK
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at      TIMESTAMPTZ,
    CONSTRAINT chk_help_articles_category
        CHECK (category IN ('how-it-works', 'preparing-for-consultation', 'cancellation-policy', 'platform-rules')),
    CONSTRAINT chk_help_articles_audience CHECK (audience IN ('patient', 'doctor')),
    CONSTRAINT chk_help_articles_published CHECK (NOT is_published OR published_at IS NOT NULL),
    CONSTRAINT chk_help_articles_title_length CHECK (char_length(title) >= 3),
    CONSTRAINT chk_help_articles_body_length CHECK (char_length(body) BETWEEN 1 AND 50000)
);
-- Non-admin list GET /help-articles[?category=]: WHERE audience = $1 AND is_published = true AND deleted_at IS NULL
--   [AND category = $2] [AND (published_at, id) < ($3, $4)] ORDER BY published_at DESC, id DESC LIMIT $n
CREATE INDEX idx_help_articles_audience_published_at_id ON help_articles (audience, published_at DESC, id DESC)
    WHERE is_published AND deleted_at IS NULL;
-- Admin list GET /help-articles[?audience=&category=&isPublished=]: WHERE deleted_at IS NULL [AND ...filters...]
--   [AND (updated_at, id) < ($1, $2)] ORDER BY updated_at DESC, id DESC LIMIT $n
CREATE INDEX idx_help_articles_updated_at_id ON help_articles (updated_at DESC, id DESC) WHERE deleted_at IS NULL;
-- Unique live title per audience (POST and PATCH): a 23505 on this name is mapped to 409 Conflict
CREATE UNIQUE INDEX uq_help_articles_audience_title ON help_articles (audience, title) WHERE deleted_at IS NULL;
```
As built (spec decision HA-D12): the earlier design index `(audience, category, published_at DESC, id DESC)` is replaced by `idx_help_articles_audience_published_at_id`, because with `category` second in the key the unfiltered reader list could not read the index in order; a `category` filter is applied to the in-order scan (four categories). Both list queries are EXPLAINed in `tests/integration/help-articles-schema.test.ts`. The unique index is a partial unique **index** (a partial unique cannot be a table constraint); Postgres reports its name as `error.constraint`. `COMMENT ON TABLE` and four `COMMENT ON COLUMN` statements (`body`, `published_at`, `created_by`, `updated_by`) document the rules in the catalog. The migration body avoids the question-mark character (`knex.raw` reads a bare one as a binding).

## `ai_drafts`
**Built by `ai-assist` (2026-12-12)** — migration `20261212130000_create_ai_drafts`; job queue and result store in one
table ([ADR 0034](../adr/0034-ai-drafts-table-and-worker-generation.md)). `content` is clinical text. Rows are never
deleted (no `deleted_at`); retention sets `content` to `NULL` and stamps `content_purged_at`.
```sql
CREATE TABLE ai_drafts (
    id                    BIGSERIAL PRIMARY KEY,
    consultation_id       BIGINT      NOT NULL,
    kind                  VARCHAR(32) NOT NULL,
    status                VARCHAR(16) NOT NULL,
    content               JSONB,                      -- never logged, never shown to patients or admins
    is_red_flag           BOOLEAN     NOT NULL,
    model                 VARCHAR(128),
    prompt_version        VARCHAR(64),
    input_tokens          INT,
    output_tokens         INT,
    attempts              SMALLINT    NOT NULL,
    output_rejections     SMALLINT    NOT NULL,
    next_attempt_at       TIMESTAMPTZ NOT NULL,
    locked_until          TIMESTAMPTZ,                -- worker lease
    failure_code          VARCHAR(32),
    requested_by_user_id  BIGINT      NOT NULL,       -- Identity user id: patient (parse) or doctor (summary)
    reviewed_by_user_id   BIGINT,                     -- Identity user id
    reviewed_at           TIMESTAMPTZ,
    content_purged_at     TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT fk_ai_drafts_consultation_id FOREIGN KEY (consultation_id) REFERENCES consultations (id) ON DELETE RESTRICT,
    CONSTRAINT chk_ai_drafts_kind CHECK (kind IN ('complaint_parse', 'pre_consultation_summary')),
    CONSTRAINT chk_ai_drafts_status CHECK (status IN ('pending', 'ready', 'failed', 'skipped', 'confirmed', 'rejected')),
    CONSTRAINT chk_ai_drafts_content_object CHECK (content IS NULL OR jsonb_typeof(content) = 'object'),
    CONSTRAINT chk_ai_drafts_content_size CHECK (content IS NULL OR octet_length(content::text) <= 32768),
    CONSTRAINT chk_ai_drafts_content_status CHECK (content IS NULL OR status IN ('ready', 'confirmed', 'rejected')),
    CONSTRAINT chk_ai_drafts_content_present
        CHECK (status NOT IN ('ready', 'confirmed', 'rejected') OR content IS NOT NULL OR content_purged_at IS NOT NULL),
    CONSTRAINT chk_ai_drafts_content_purged CHECK (content_purged_at IS NULL OR content IS NULL),
    CONSTRAINT chk_ai_drafts_review
        CHECK ((status IN ('confirmed', 'rejected')) = (reviewed_by_user_id IS NOT NULL AND reviewed_at IS NOT NULL)),
    CONSTRAINT chk_ai_drafts_counters CHECK (attempts BETWEEN 0 AND 3 AND output_rejections BETWEEN 0 AND 2)
);
-- One pending job per consultation and kind; also the race guard of the summary request
CREATE UNIQUE INDEX uq_ai_drafts_consultation_id_kind_pending ON ai_drafts (consultation_id, kind) WHERE status = 'pending';
-- FK index; the draft list (keyset on created_at, id) and the generation count
CREATE INDEX idx_ai_drafts_consultation_id_created_at_id ON ai_drafts (consultation_id, created_at, id);
-- Worker claim: status = 'pending' AND next_attempt_at <= NOW() ... FOR UPDATE SKIP LOCKED
CREATE INDEX idx_ai_drafts_pending_next_attempt_at ON ai_drafts (next_attempt_at, id) WHERE status = 'pending';
-- Retention purge of never-confirmed and of confirmed text
CREATE INDEX idx_ai_drafts_unconfirmed_content ON ai_drafts (consultation_id)
    WHERE content IS NOT NULL AND status IN ('ready', 'rejected');
CREATE INDEX idx_ai_drafts_confirmed_reviewed_at ON ai_drafts (reviewed_at) WHERE status = 'confirmed' AND content IS NOT NULL;
-- Cap of 5 parse jobs per patient per 24 h
CREATE INDEX idx_ai_drafts_parse_requester_created_at ON ai_drafts (requested_by_user_id, created_at)
    WHERE kind = 'complaint_parse';
GRANT SELECT, INSERT, UPDATE ON ai_drafts TO vcare_app;          -- no DELETE
GRANT USAGE ON SEQUENCE ai_drafts_id_seq TO vcare_app;
```

## `ai_usage_daily`
**Built by `ai-assist`** — migration `20261212120000_create_ai_usage_daily`. Daily counters for the token budget and
metrics: no person ids and no text.
```sql
CREATE TABLE ai_usage_daily (
    id             BIGSERIAL PRIMARY KEY,
    usage_date     DATE        NOT NULL,              -- UTC day, from the application clock
    feature        VARCHAR(32) NOT NULL,
    requests       INT         NOT NULL,
    failures       INT         NOT NULL,
    input_tokens   BIGINT      NOT NULL,
    output_tokens  BIGINT      NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- budget read (WHERE usage_date = $1), the upsert, and the retention delete (usage_date < $1)
    CONSTRAINT uq_ai_usage_daily_usage_date_feature UNIQUE (usage_date, feature),
    CONSTRAINT chk_ai_usage_daily_feature CHECK (feature IN ('triage', 'complaint_parse', 'pre_consultation_summary')),
    CONSTRAINT chk_ai_usage_daily_counters CHECK (requests >= 0 AND failures >= 0 AND input_tokens >= 0 AND output_tokens >= 0)
);
GRANT SELECT, INSERT, UPDATE ON ai_usage_daily TO vcare_app;
GRANT USAGE ON SEQUENCE ai_usage_daily_id_seq TO vcare_app;
GRANT DELETE ON ai_usage_daily TO vcare_app;   -- migration 20261212140000: the recorded exception (ADR 0036), counters older than 2 years
```

## `audit_logs`
**Built by `access` (2026-10-02)** — migrations `20261002120100_create_audit_logs` and
`20261002120200_create_audit_logs_ensure_partitions`, amended by its fix-review (2026-10-03):
`20261003120000_audit_logs_column_insert_grants` (column-level `INSERT`) and
`20261003120100_audit_logs_partitions_attach` (`LIKE` + `ATTACH PARTITION`, `lock_timeout` 200 ms). Range-partitioned by month from the first migration
([ADR 0009](../adr/0009-audit-logs-monthly-partitions.md)); `care-worker` keeps the current UTC month and the next
`AUDIT_PARTITION_MONTHS_AHEAD` months through `audit_logs_ensure_partitions(int)`; the `DEFAULT` partition must stay
empty (alert otherwise); retention ≥ 6 years (detach + archive, never `DELETE`). Append-only **by grant**
([ADR 0018](../adr/0018-db-role-split-explicit-grants-partition-function.md)): `vcare_app` holds `SELECT` and a
column-level `INSERT (actor_user_id, actor_role, action, entity_type, entity_id, request_id, metadata)` on the
parent, the default partition, and every monthly partition, plus `USAGE` on the sequence — it can never set `id` or
`created_at` — no `UPDATE`, `DELETE`, or
`TRUNCATE` anywhere. Rows are written only by `lib/audit` `AuditRecorder.record(trx, entry)` inside the caller's
transaction.
```sql
CREATE TABLE audit_logs (
    id              BIGSERIAL,
    actor_user_id   BIGINT,                             -- Identity user id (no FK); NULL for service and system actors
    actor_role      VARCHAR(16) NOT NULL,
    action          VARCHAR(64) NOT NULL,               -- <entity>.<verb>, e.g. record.read, consultation.cancelled
    entity_type     VARCHAR(64) NOT NULL,               -- snake_case, e.g. medical_record
    entity_id       BIGINT NOT NULL,                    -- polymorphic by entity_type: no FK
    request_id      UUID,                               -- the request's X-Request-Id; NULL for worker actors
    metadata        JSONB NOT NULL,                     -- ids, statuses, reasons only; never clinical text or PII
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT pk_audit_logs PRIMARY KEY (id, created_at),
    CONSTRAINT chk_audit_logs_actor_role CHECK (actor_role IN ('patient', 'doctor', 'admin', 'service', 'system')),
    CONSTRAINT chk_audit_logs_actor_user_id CHECK ((actor_role IN ('patient', 'doctor', 'admin')) = (actor_user_id IS NOT NULL)),
    CONSTRAINT chk_audit_logs_entity_id_positive CHECK (entity_id > 0),
    CONSTRAINT chk_audit_logs_metadata_object CHECK (jsonb_typeof(metadata) = 'object'),
    CONSTRAINT chk_audit_logs_metadata_size CHECK (octet_length(metadata::text) <= 4096)
) PARTITION BY RANGE (created_at);
CREATE TABLE audit_logs_default PARTITION OF audit_logs DEFAULT;
-- As of 20261003120000 (column-level INSERT; the app never writes id or created_at):
GRANT SELECT, INSERT (actor_user_id, actor_role, action, entity_type, entity_id, request_id, metadata) ON audit_logs TO vcare_app;
GRANT SELECT, INSERT (actor_user_id, actor_role, action, entity_type, entity_id, request_id, metadata) ON audit_logs_default TO vcare_app;
GRANT USAGE ON SEQUENCE audit_logs_id_seq TO vcare_app;

-- Owner-defined SECURITY DEFINER. Bounded 0..12, search_path pinned, lock_timeout 200 ms (20261003120100).
-- Creates audit_logs_yYYYYmMM for the current UTC month + p_months_ahead as a standalone table
-- (LIKE audit_logs INCLUDING DEFAULTS INCLUDING CONSTRAINTS), ATTACHes it (SHARE UPDATE EXCLUSIVE on the parent: never
-- blocks audit inserts), and grants the same SELECT + column-level INSERT to vcare_app.
CREATE OR REPLACE FUNCTION audit_logs_ensure_partitions(p_months_ahead integer)
    RETURNS TABLE (partition_name text, created boolean) LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp SET lock_timeout = '200ms' AS $fn$ … $fn$;
REVOKE ALL ON FUNCTION audit_logs_ensure_partitions(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit_logs_ensure_partitions(integer) TO vcare_app;
SELECT partition_name, created FROM audit_logs_ensure_partitions(2);   -- the migration creates current + 2 months
```
The three `chk_audit_logs_actor_user_id`, `chk_audit_logs_entity_id_positive`, and `chk_audit_logs_metadata_size`
checks turn `lib/audit` validation rules into database guarantees (the recorder itself caps metadata at 2 KB, ≤ 20
flat scalar keys, no redacted key names).

**Retention — built by `ai-assist` (2026-12-12, [ADR 0036](../adr/0036-ai-and-audit-retention.md))**: migration
`20261212140100_create_audit_logs_detach_partitions` adds `audit_logs_detach_partitions(p_retention_months integer)
RETURNS text`, the second owner-defined `SECURITY DEFINER` function (`search_path` pinned, `lock_timeout` 200 ms,
`EXECUTE` for `vcare_app` only). One call detaches at most one monthly partition whose whole month is older than the
retention, revokes all access of `vcare_app` to it and returns its name (`NULL` when nothing is due). It refuses an
argument under 72 or over 1200, takes the cutoff from the database clock, and never drops a table or touches
`audit_logs_default`. The `audit-retention` worker loop calls it daily with `AUDIT_RETENTION_MONTHS`.

**Read indexes — built by the `audit` module** (migration `20261009120000_add_audit_logs_read_indexes`; decision D1, access spec §14.1: indexes exist only for a query in
code). Created on the partitioned parent (they cascade to every partition, including the default, and to partitions attached later). Non-concurrent: on a table
larger than about 5 M rows use the runbook procedure "Build the audit read indexes on a large table" instead. Every `GET /api/audit-logs` query is bounded by
`created_at >= from AND created_at < to` with application-computed bound parameters, so monthly partitions are pruned at plan time:
```sql
-- GET /audit-logs?entityType=&entityId= newest first
CREATE INDEX idx_audit_logs_entity_type_entity_id_created_at ON audit_logs (entity_type, entity_id, created_at DESC, id DESC);
-- GET /audit-logs?actorUserId= newest first
CREATE INDEX idx_audit_logs_actor_user_id_created_at ON audit_logs (actor_user_id, created_at DESC, id DESC);
-- GET /audit-logs (unfiltered, or action/time-range filtered) newest first
CREATE INDEX idx_audit_logs_created_at_id ON audit_logs (created_at DESC, id DESC);
```

## `identity_sync_jobs`
Durable retry for Integration Cases 1, 3, and 4 (restarts do not lose them). Polled by `care-worker` (`identity-sync` loop). Table created by verification (migration `20261007120200`); the **`identity-sync` module** (ADR 0021) is its single writer for all three kinds (`verification`, `suspension`, `reinstatement`), while `verification` and `admin-doctors` enqueue through its service. The job row is inserted in the **decision transaction** (including the inline-success path); the worker loop serves every kind (suspension first). No migration was needed for `admin-doctors`. `reason` is confidential (needed to retry) and never appears in responses, logs, or audit metadata.
`kind='reinstatement'` has `target_status = 'active'` ([ADR 0012](../adr/0012-doctor-reinstatement.md)); `reason` is the admin's full text (up to 2000), clamped to 500 code points only on the way to Identity.
```sql
CREATE TABLE identity_sync_jobs (
    id                    BIGSERIAL PRIMARY KEY,
    doctor_profile_id     BIGINT NOT NULL,
    doctor_user_id        BIGINT NOT NULL,              -- Identity user id (target of the status change)
    kind                  VARCHAR(16) NOT NULL,
    target_status         VARCHAR(16) NOT NULL,
    reason                TEXT,
    actor_user_id         BIGINT NOT NULL,              -- Identity user id (admin), sent as data
    request_id            UUID,                         -- forwarded on every attempt
    status                VARCHAR(16) NOT NULL,
    attempts              INT NOT NULL DEFAULT 0,
    consecutive_failures  INT NOT NULL DEFAULT 0,
    last_error_code       VARCHAR(32),                  -- HTTP status or error class, never a body
    next_attempt_at       TIMESTAMPTZ NOT NULL,
    succeeded_at          TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT fk_identity_sync_jobs_doctor_profile_id FOREIGN KEY (doctor_profile_id) REFERENCES doctor_profiles(id) ON DELETE RESTRICT,
    CONSTRAINT chk_identity_sync_jobs_kind CHECK (kind IN ('verification', 'suspension', 'reinstatement')),
    CONSTRAINT chk_identity_sync_jobs_target_status
        CHECK ((kind = 'verification' AND target_status IN ('active', 'rejected', 'pending'))
            OR (kind = 'suspension' AND target_status = 'suspended')
            OR (kind = 'reinstatement' AND target_status = 'active')),
    CONSTRAINT chk_identity_sync_jobs_status CHECK (status IN ('pending', 'succeeded', 'failed', 'superseded'))
);
-- Retrier poll: SELECT … WHERE status='pending' AND next_attempt_at <= :now ORDER BY (kind='suspension') DESC, next_attempt_at, id
--   LIMIT 50 (as built a plain read; a per-doctor session advisory lock and a re-check of next_attempt_at serialize workers, no SKIP LOCKED)
CREATE INDEX idx_identity_sync_jobs_pending_next_attempt_at ON identity_sync_jobs (next_attempt_at) WHERE status = 'pending';
-- At most one open job per doctor; a newer decision marks the older job 'superseded' in the same transaction.
-- Also covers the doctor_profile_id FK and the runbook lookup by profile.
CREATE UNIQUE INDEX uq_identity_sync_jobs_doctor_profile_id_open ON identity_sync_jobs (doctor_profile_id) WHERE status = 'pending';
CREATE INDEX idx_identity_sync_jobs_doctor_profile_id_created_at ON identity_sync_jobs (doctor_profile_id, created_at DESC);
-- Runbook: inspect jobs by doctor user id newest first
CREATE INDEX idx_identity_sync_jobs_doctor_user_id_id ON identity_sync_jobs (doctor_user_id, id DESC);
```
`status='failed'` is set only on a non-retryable Identity answer (`409 InvalidStatusTransition`, or `400` / `403` / `422` with `last_error_code='HTTP_<n>'`); it mirrors
`doctor_profiles.identity_sync_status='failed'` and is requeued by an operator after reconciliation.

## `notification_outbox`
Transactional outbox for emails ([ADR 0011](../adr/0011-notification-outbox-and-reminders.md)); inserted in the same
transaction as the triggering write; delivered by `care-worker`.
```sql
CREATE TABLE notification_outbox (
    id                  BIGSERIAL PRIMARY KEY,
    kind                VARCHAR(32) NOT NULL,
    consultation_id     BIGINT,
    recipient_user_id   BIGINT NOT NULL,              -- Identity user id; email resolved at send time, never stored
    payload             JSONB NOT NULL,               -- ids and non-clinical render params only; never email or complaint text
    status              VARCHAR(16) NOT NULL,
    attempts            INT NOT NULL DEFAULT 0,
    next_attempt_at     TIMESTAMPTZ NOT NULL,
    last_error_code     VARCHAR(32),                  -- HTTP status or error class, never a body
    request_id          UUID,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at             TIMESTAMPTZ,
    CONSTRAINT fk_notification_outbox_consultation_id FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE RESTRICT,
    CONSTRAINT chk_notification_outbox_kind CHECK (kind IN ('booking_confirmed', 'reminder_24h', 'reminder_1h',
        'rescheduled', 'cancelled', 'schedule_blocked', 'doctor_joined', 'doctor_suspended')),   -- widened by 20261012120000 (was seven kinds)
    CONSTRAINT chk_notification_outbox_status CHECK (status IN ('pending', 'sent', 'dead', 'skipped')),
    CONSTRAINT chk_notification_outbox_payload_object CHECK (jsonb_typeof(payload) = 'object'),
    CONSTRAINT chk_notification_outbox_sent_shape CHECK ((status = 'sent') = (sent_at IS NOT NULL)),   -- 20261012120000
    CONSTRAINT chk_notification_outbox_attempts CHECK (attempts >= 0)                                  -- 20261012120000
);
-- Worker claim and lag: WHERE status='pending' AND next_attempt_at <= $now ORDER BY next_attempt_at, id
--   LIMIT 20 FOR UPDATE SKIP LOCKED (one autocommit statement that also leases the row); lag = MIN(next_attempt_at) of the due rows
CREATE INDEX idx_notification_outbox_pending_next_attempt_at_id ON notification_outbox (next_attempt_at, id) WHERE status = 'pending';
-- FK index + support lookup by consultation
CREATE INDEX idx_notification_outbox_consultation_id ON notification_outbox (consultation_id) WHERE consultation_id IS NOT NULL;
-- Purge: WHERE status='sent' AND sent_at < now() - OUTBOX_RETENTION_DAYS, batches of 5 000
CREATE INDEX idx_notification_outbox_sent_at ON notification_outbox (sent_at) WHERE status = 'sent';
```
**Built.** Insert side (`consultations`, migration `20261011130100`): the table, the original three CHECKs and `idx_notification_outbox_consultation_id`;
writers are `NotificationsService.enqueue` calls inside the booking, reschedule, cancel and schedule-block transactions, the `ReminderScanService`
(reminders) and the suspension impact provider (`doctor_suspended`); payloads are an allowlist of ids, ISO instants and roles (`OUTBOX_PAYLOAD_KEYS`).
Delivery side (`notifications`, migration `20261012120000_notification_outbox_delivery`, 2026-10-12): the kind CHECK widened to eight kinds, `chk_notification_outbox_sent_shape`,
`chk_notification_outbox_attempts`, the claim index (replaces the planned name `idx_notification_outbox_pending_next_attempt_at`) and the purge index.
Grants to `vcare_app`: `SELECT, INSERT`, **column-level `UPDATE (status, attempts, next_attempt_at, last_error_code, sent_at)`** (payload, kind, recipient, consultation and request id stay immutable; `42501` otherwise) and `DELETE`
(used only by the purge of `sent` rows). Delivery state machine: a claim leases a row by moving `next_attempt_at` 300 s ahead and increments `attempts` (the claim number is the lease token); results are written only with
the guard `status='pending' AND attempts = <claim number>`. `pending` -> `sent` | `skipped` | `dead`; `last_error_code` holds a fixed vocabulary (`contacts_unavailable`, `email_timeout`, `email_error`, `email_rejected`,
`recipient_unknown`, `recipient_inactive`, `consultation_missing`, `consultation_changed`, `reminder_expired`, `template_missing`, `lease_expired`), never a provider message. Only `sent` rows older than `OUTBOX_RETENTION_DAYS` are purged;
`pending`, `dead` and `skipped` rows are kept, and a `BEFORE DELETE` trigger (`trg_notification_outbox_delete_sent_only`, migration `20261015120100`) makes the database refuse deleting any other status although `DELETE` is granted table-wide. Review index `idx_notification_outbox_pending_created_at ON (created_at) WHERE status = 'pending'` (migration `20261015120000`) serves the stale-pending gauge `SELECT MIN(created_at) ... WHERE status = 'pending'`. Companion index on `consultations` (`20261012120100_consultations_reminder_index`):
`idx_consultations_booked_starts_at ON consultations (starts_at) WHERE status = 'booked' AND deleted_at IS NULL` for the reminder scan.
Measured on a 750 k-row outbox (manual QA 2026-10-14): claim 0.87 ms, lag 0.03 ms, guarded finish 0.10 ms, steady-state purge 6.4 ms. **Watch item:** the purge `DELETE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)`
is planned as a Hash Semi Join over a sequential scan of the whole table (about 150 ms per 5 000-row batch while draining a large backlog; no effect in steady state). Acceptable; if a faster drain is ever needed,
rewrite as `DELETE ... USING (subquery)` so the outer relation is not scanned.

## Not stored
- **Slots / availability** — computed per request ([scheduling-slots.md](./scheduling-slots.md)).
- **Names, emails, phones, avatars** — hydrated from Identity with a 300 s Redis TTL; recipient emails for
  notifications are fetched at send time and held in worker memory only (hub ADR 0010).
- **Signed URLs** — issued per request, never persisted.
- **Triage text and result, prompts and raw model output** — never persisted; only validated draft content is stored (`ai_drafts`).
