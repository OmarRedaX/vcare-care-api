import { AppError } from "../../lib/error/AppError";

/** AI off, the daily budget spent, or the provider failed. No `Retry-After`. */
export const AiUnavailable = new AppError("AiUnavailable", 503, "The AI assistant is temporarily unavailable");

/** A summary is only made for a `booked`, `waiting` or `in_progress` consultation. */
export const SummaryConsultationClosed = new AppError("InvalidTransition", 409, "A summary can only be requested for an open consultation");

export const SummaryLimitReached = new AppError("Conflict", 409, "This consultation already has the maximum number of summary drafts");

/** Confirm or reject of a draft that is pending, failed, skipped, already reviewed, or whose text was erased. */
export const DraftNotReviewable = new AppError("InvalidTransition", 409, "Only a ready draft can be confirmed or rejected");
