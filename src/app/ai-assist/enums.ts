/** Matches `chk_ai_usage_daily_feature` exactly. */
export enum AiFeature {
    Triage = "triage",
    ComplaintParse = "complaint_parse",
    PreConsultationSummary = "pre_consultation_summary",
}

export enum Urgency {
    Emergency = "emergency",
    Urgent = "urgent",
    Routine = "routine",
}

export enum AiAuditAction {
    TriageRequested = "ai_triage.requested",
    DraftRequested = "ai_draft.requested",
    DraftInputSent = "ai_draft.input_sent",
    DraftGenerated = "ai_draft.generated",
    DraftFailed = "ai_draft.failed",
    DraftSkipped = "ai_draft.skipped",
    DraftRead = "ai_draft.read",
    DraftConfirmed = "ai_draft.confirmed",
    DraftRejected = "ai_draft.rejected",
    DraftPurged = "ai_draft.purged",
}

/** Audit metadata `rule` of `ai_draft.purged`: which retention clock erased the text (ADR 0036). */
export enum AiPurgeRule {
    UnconfirmedExpired = "unconfirmed_expired",
    ConfirmedExpired = "confirmed_expired",
}

/** Matches `chk_ai_drafts_kind` exactly; each value is also the `AiFeature` its usage is counted under. */
export enum AiDraftKind {
    ComplaintParse = "complaint_parse",
    PreConsultationSummary = "pre_consultation_summary",
}

/** Matches `chk_ai_drafts_status` exactly. */
export enum AiDraftStatus {
    Pending = "pending",
    Ready = "ready",
    Failed = "failed",
    Skipped = "skipped",
    Confirmed = "confirmed",
    Rejected = "rejected",
}

/**
 * `ai_drafts.failure_code` values the worker adds to the provider failure codes of `lib/llm` (at most 32 characters). The first
 * three end a job as `skipped` before anything is sent.
 */
export enum AiDraftFailure {
    ConsultationClosed = "consultation_closed",
    DoctorSuspended = "doctor_suspended",
    DoctorUnassigned = "doctor_unassigned",
    AttemptsExhausted = "attempts_exhausted",
    InternalError = "internal_error",
}

export enum SymptomSeverity {
    Mild = "mild",
    Moderate = "moderate",
    Severe = "severe",
    Unspecified = "unspecified",
}
