import { containsArabic } from "../../pkg/utils/red-flags";

export const TRIAGE_COMPLAINT_MIN_LENGTH = 3;
export const TRIAGE_COMPLAINT_MAX_LENGTH = 4000;
/** Active specialties offered to the model. */
export const TRIAGE_SPECIALTY_LIMIT = 100;
/** The schema sentinel for "no specialty"; not a valid slug. */
export const NO_SPECIALTY = "_none";
/** `ai_triage.requested` is recorded against the calling patient. */
export const AI_TRIAGE_ENTITY_TYPE = "patient";

const TRIAGE_DISCLAIMER_EN =
    "This is automated guidance, not a diagnosis or medical advice. If you think this is an emergency, contact your local emergency number now.";
const TRIAGE_DISCLAIMER_AR =
    "هذه إرشادات آلية وليست تشخيصا أو نصيحة طبية. إذا كنت تعتقد أنها حالة طارئة فاتصل برقم الطوارئ المحلي الآن.";

/** The fixed disclaimer in the language of the complaint. */
export function triageDisclaimerFor(complaintText: string): string {
    return containsArabic(complaintText) ? TRIAGE_DISCLAIMER_AR : TRIAGE_DISCLAIMER_EN;
}

/** Triage limits (spec 7). A keyword hit is counted only by the hit limiter; every other request by the other four. */
export const TRIAGE_HIT_IP_LIMIT = 60;
export const TRIAGE_IP_LIMIT = 10;
export const TRIAGE_USER_MINUTE_LIMIT = 5;
export const TRIAGE_USER_DAY_LIMIT = 30;
export const AI_MINUTE_WINDOW_MS = 60_000;
export const AI_DAY_WINDOW_MS = 86_400_000;
export const TRIAGE_HIT_IP_RATE_NAME = "ai-triage-hit-ip";
export const TRIAGE_IP_RATE_NAME = "ai-triage-ip";
export const TRIAGE_USER_MINUTE_RATE_NAME = "ai-triage-user-min";
export const TRIAGE_USER_DAY_RATE_NAME = "ai-triage-user-day";
export const TRIAGE_GLOBAL_RATE_NAME = "ai-triage-global";

/** Parse jobs one patient's bookings may queue per rolling window; past it the booking succeeds without one (spec 3.8.2). */
export const AI_PARSE_CAP = 5;
export const AI_PARSE_CAP_WINDOW_HOURS = 24;
/** First key of the two-key advisory lock that serializes a patient's parse queue. */
export const AI_PARSE_QUEUE_LOCK_CLASS = 731_142;

/** Entity type of the `ai_draft.*` audit rows. */
export const AI_DRAFT_ENTITY_TYPE = "ai_draft";
export const UQ_AI_DRAFTS_PENDING = "uq_ai_drafts_consultation_id_kind_pending";
/** Non-`skipped` summary rows a consultation may have; the next request is `409 Conflict`. */
export const SUMMARY_GENERATION_LIMIT = 3;
/** Shown with every draft the doctor reads. */
export const AI_DRAFT_DISCLAIMER = "AI-generated draft. Unverified. It is not a diagnosis; check it against the record before you confirm.";

/** care-worker loop `ai-drafts` (spec 3.9). */
export const AI_DRAFTS_LOOP_NAME = "ai-drafts";
export const AI_DRAFTS_LOOP_INTERVAL_MS = 2_000;
/** Jobs claimed and run concurrently per tick. */
export const AI_DRAFTS_BATCH = 5;
/** A tick refills free slots for this long, then drains: it must stay well short of `WorkerHeartbeatStale` (2 min). */
export const AI_DRAFTS_REFILL_WINDOW_MS = 30_000;
/** Longer than the 30 s provider deadline plus the two store transactions. */
export const AI_DRAFTS_LEASE_SECONDS = 120;
export const AI_DRAFT_MAX_ATTEMPTS = 3;
export const AI_DRAFT_MAX_OUTPUT_REJECTIONS = 2;
export const AI_DRAFT_BACKOFF_BASE_MS = 30_000;
export const AI_DRAFT_BACKOFF_CAP_MS = 900_000;
/** A job released because the circuit breaker is open or no call slot is free. */
export const AI_DRAFT_GATE_DELAY_MS = 30_000;
/** Spread of the jobs released at the next UTC midnight when the daily budget is spent. */
export const AI_DRAFT_BUDGET_JITTER_MS = 300_000;

/** Visits sent with a summary, newest first. */
export const SUMMARY_HISTORY_LIMIT = 5;
/** Code points of all string values of the summary input. */
export const SUMMARY_INPUT_MAX_CODE_POINTS = 16_000;

export const AI_SUMMARY_MINUTE_LIMIT = 10;
export const AI_SUMMARY_DAY_LIMIT = 100;
export const AI_DRAFTS_READ_LIMIT = 120;
export const AI_DRAFTS_REVIEW_LIMIT = 30;
export const AI_SUMMARY_MINUTE_RATE_NAME = "ai-summary-user-min";
export const AI_SUMMARY_DAY_RATE_NAME = "ai-summary-user-day";
export const AI_DRAFTS_READ_RATE_NAME = "ai-drafts-read-user";
export const AI_DRAFTS_REVIEW_RATE_NAME = "ai-drafts-review-user";

/** care-worker loop `ai-retention` (spec 3.10, ADR 0036). */
export const AI_RETENTION_LOOP_NAME = "ai-retention";
/** Daily; the LoopRunner runs the first tick at start. */
export const AI_RETENTION_INTERVAL_MS = 86_400_000;
/** bigint advisory-lock key reserved for the purge batches (transaction-scoped). */
export const AI_RETENTION_LOCK_KEY = 7_311_420_003;
export const AI_RETENTION_BATCH = 500;
/** Never-confirmed text lives this long after the consultation's `ends_at`. */
export const AI_UNCONFIRMED_RETENTION_DAYS = 30;
/** Confirmed text lives this long after the review. */
export const AI_CONFIRMED_RETENTION_YEARS = 6;
/** `ai_usage_daily` rows are kept this long. */
export const AI_USAGE_RETENTION_YEARS = 2;
