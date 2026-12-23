import type { Knex } from "knex";
import type { AuditRecorder } from "../../lib/audit/audit";
import type { AuditActor } from "../../lib/audit/types";
import type { Env } from "../../lib/config/types";
import type { LlmPort, LlmRequest, LlmReservation, LlmUsage } from "../../lib/llm/types";
import type { Logger } from "../../lib/logger/logger";
import type { PageMeta } from "../../lib/http/pagination/types";
import type { UserPolicy } from "../../lib/rbac/types";
import type { ConsultationRowsService } from "../consultations/service/consultation-rows.service";
import type { DoctorStatusReader } from "../doctors/service/doctor-status.reader";
import type { DoctorsService } from "../doctors/service/doctors.service";
import type { PatientsService } from "../patients/service/patients.service";
import type { RecordHistoryService } from "../records/service/record-history.service";
import type { AiDraft } from "./entity/ai-draft.entity";
import type { AiDraftKind, AiDraftStatus, AiFeature, SymptomSeverity, Urgency } from "./enums";
import type { AiBudgetService } from "./service/ai-budget.service";

/** An active catalog row as triage returns it. */
export interface TriageSpecialty {
    id: number;
    slug: string;
    name: string;
}

export interface TriageResult {
    urgency: Urgency;
    suggestedSpecialty: TriageSpecialty | null;
    emergencyMessage: string | null;
    disclaimer: string;
}

/** A model answer that passed validation. */
export interface TriageSuggestion {
    urgency: Urgency;
    specialty: TriageSpecialty | null;
}

/** Counters added to the `(usage_date, feature)` row. */
export interface AiUsageIncrement {
    /** UTC day `YYYY-MM-DD`. */
    usageDate: string;
    feature: AiFeature;
    requests: number;
    failures: number;
    inputTokens: number;
    outputTokens: number;
}

export interface SymptomContent {
    name: string;
    duration: string | null;
    severity: SymptomSeverity;
}

export interface ComplaintParseContent {
    chiefComplaint: string;
    symptoms: SymptomContent[];
    mentionedBackground: string[];
    urgency: Urgency;
}

/** `recordId` and `recordedAt` are written by the server, never by the model. */
export interface SummaryHistoryContent {
    recordId: number;
    recordedAt: string;
    points: string[];
}

export interface ConsultationSummaryContent {
    overview: string;
    currentComplaint: string;
    history: SummaryHistoryContent[];
    openPoints: string[];
    historyTruncated: boolean;
}

export type AiDraftContent = ComplaintParseContent | ConsultationSummaryContent;

/** One earlier visit as the summary input takes it: effective (amended) clinical values. Never ids of people. */
export interface SummaryVisitSource {
    recordId: number;
    recordedAt: Date;
    chiefComplaint: string;
    examinationNotes: string | null;
    diagnosisText: string | null;
    diagnosisCode: string | null;
    treatmentPlan: string | null;
}

/** Everything a summary may send: no name, id, contact, date of birth, blood type or attachment. */
export interface SummarySource {
    ageYears: number | null;
    gender: string | null;
    allergies: readonly string[];
    chronicConditions: readonly string[];
    complaint: string;
    /** Newest first. */
    visits: readonly SummaryVisitSource[];
    /** Older visits exist than the ones listed. */
    hasOlderVisits: boolean;
}

export interface SummaryInputVisit {
    visit: number;
    chiefComplaint: string | null;
    examinationNotes: string | null;
    diagnosisText: string | null;
    diagnosisCode: string | null;
    treatmentPlan: string | null;
}

export interface SummaryInput {
    patient: { ageYears: number | null; gender: string | null; allergies: string[]; chronicConditions: string[] };
    todaysComplaint: string;
    visits: SummaryInputVisit[];
    historyTruncated: boolean;
}

/** Maps the `visit` number the model sees back to the record it stands for. */
export interface SentVisit {
    visit: number;
    recordId: number;
    recordedAt: Date;
}

export interface SummaryInputResult {
    input: SummaryInput;
    sentVisits: SentVisit[];
}

/** A booking's parse job. */
export interface QueueComplaintParseInput {
    consultationId: number;
    patientUserId: number;
    /** The booking keyword result. */
    isRedFlag: boolean;
    actor: AuditActor;
}

/** An `ai_drafts` row as `pg` returns it. */
export interface AiDraftRow {
    id: number;
    consultation_id: number;
    kind: AiDraftKind;
    status: AiDraftStatus;
    content: AiDraftContent | null;
    is_red_flag: boolean;
    model: string | null;
    prompt_version: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    attempts: number;
    output_rejections: number;
    next_attempt_at: Date;
    locked_until: Date | null;
    failure_code: string | null;
    requested_by_user_id: number;
    reviewed_by_user_id: number | null;
    reviewed_at: Date | null;
    content_purged_at: Date | null;
    created_at: Date;
    updated_at: Date;
}

export interface NewAiDraft {
    consultationId: number;
    kind: AiDraftKind;
    isRedFlag: boolean;
    requestedByUserId: number;
}

export interface AiDraftListFilter {
    consultationId: number;
    kind: AiDraftKind | null;
    status: AiDraftStatus | null;
    after: { sortValue: string; id: number } | null;
    fetch: number;
}

export interface AiDraftListEntry {
    draft: AiDraft;
    /** `created_at` at Postgres microsecond precision. */
    cursorTimestamp: string;
}

export interface ListAiDraftsQuery {
    cursor?: string;
    limit?: number;
    kind?: AiDraftKind;
    status?: AiDraftStatus;
}

export interface AiDraftPage {
    items: AiDraft[];
    meta: PageMeta;
}

/** A job's request, with what the answer is checked against. */
export interface PreparedDraftRequest {
    request: LlmRequest;
    promptVersion: string;
    /** Empty for a parse and for a summary without history. */
    sentVisits: readonly SentVisit[];
    historyTruncated: boolean;
}

/** A request whose send is audited and whose call slot is held. */
export interface ReservedDraftRequest extends PreparedDraftRequest {
    reservation: LlmReservation;
}

/** The guarded result write of a successful generation. */
export interface ReadyDraft {
    content: AiDraftContent;
    isRedFlag: boolean;
    model: string;
    promptVersion: string;
    usage: LlmUsage | null;
}

/** The guarded result write of a failed attempt. */
export interface FailedAttempt {
    failureCode: string;
    outputRejections: number;
    /** A rejected parse that said `emergency`: the draft carries the red flag (no model text is stored). */
    isRedFlag?: boolean;
    /** `true` ends the job; otherwise it is retried after `retryDelayMs`. */
    final: boolean;
    retryDelayMs: number;
}

/** The columns the retention purge reads from `ai_drafts`. */
export type ExpiredDraftRow = Pick<AiDraftRow, "id" | "consultation_id" | "kind">;

/** The repository query of one retention clock: locks up to `limit` drafts whose text expired before `cutoff`. */
export type LockExpiredDrafts = (cutoff: Date, limit: number, trx: Knex.Transaction) => Promise<ExpiredDraftText[]>;

/** A draft whose text has expired, row-locked by the purge batch. */
export interface ExpiredDraftText {
    id: number;
    consultationId: number;
    kind: AiDraftKind;
}

export interface AiRetentionDeps {
    db: Knex;
    audit: AuditRecorder;
    logger: Logger;
    timing: Pick<AiWorkerTiming, "now">;
}

/** Clock and randomness of the worker; tests bind a fake. */
export interface AiWorkerTiming {
    now(): number;
    random(): number;
}

export interface AiDraftWorkerDeps {
    db: Knex;
    env: Env;
    audit: AuditRecorder;
    logger: Logger;
    llm: LlmPort;
    budget: AiWorkerBudget;
    consultations: AiWorkerConsultations;
    doctors: AiWorkerDoctors;
    patients: AiWorkerPatients;
    history: AiWorkerHistory;
    timing: AiWorkerTiming;
}

/* The slices of other services the worker uses (cross-module calls go through services). */
export type AiWorkerBudget = Pick<AiBudgetService, "isSpent" | "recordRequest" | "recordOutcome">;
export type AiWorkerConsultations = Pick<ConsultationRowsService, "find" | "lockForUpdate" | "flagForRedFlag">;
export type AiWorkerDoctors = Pick<DoctorStatusReader, "isLocallySuspended">;
export type AiWorkerPatients = Pick<PatientsService, "findProfile">;
export type AiWorkerHistory = Pick<RecordHistoryService, "listEffective">;

/* What the ownership resolvers of the draft routes ask. */
export type AiPolicyDoctors = Pick<DoctorsService, "isLocallySuspended">;
export type AiPolicyConsultations = Pick<ConsultationRowsService, "findParties">;

export type AiAssistRoute = "triage" | "requestSummary" | "listDrafts" | "confirmDraft" | "rejectDraft";
export type AiAssistPolicies = Readonly<Record<AiAssistRoute, UserPolicy>>;
