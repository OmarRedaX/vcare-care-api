import type { Request, RequestHandler } from "express";
import { rateLimit } from "../../lib/rate-limit/rate-limit";
import { byIp, byUser } from "../../lib/rate-limit/subjects";
import { matchRedFlags } from "../../pkg/utils/red-flags";
import {
    AI_DRAFTS_READ_LIMIT, AI_DRAFTS_READ_RATE_NAME, AI_DRAFTS_REVIEW_LIMIT, AI_DRAFTS_REVIEW_RATE_NAME, AI_SUMMARY_DAY_LIMIT,
    AI_SUMMARY_DAY_RATE_NAME, AI_SUMMARY_MINUTE_LIMIT, AI_SUMMARY_MINUTE_RATE_NAME,
    TRIAGE_COMPLAINT_MAX_LENGTH, AI_DAY_WINDOW_MS, TRIAGE_GLOBAL_RATE_NAME, TRIAGE_HIT_IP_LIMIT, TRIAGE_HIT_IP_RATE_NAME, TRIAGE_IP_LIMIT,
    TRIAGE_IP_RATE_NAME, AI_MINUTE_WINDOW_MS, TRIAGE_USER_DAY_LIMIT, TRIAGE_USER_DAY_RATE_NAME, TRIAGE_USER_MINUTE_LIMIT,
    TRIAGE_USER_MINUTE_RATE_NAME,
} from "./constants";

const keywordHits = new WeakMap<Request, boolean>();

/** Classified before DTO validation: a string of at most 4 000 code points that the matcher matches. Computed once per request. */
function isKeywordHit(req: Request): boolean {
    let hit = keywordHits.get(req);
    if (hit === undefined) {
        const text: unknown = (req.body as { complaintText?: unknown } | undefined)?.complaintText;
        hit = typeof text === "string" && [...text].length <= TRIAGE_COMPLAINT_MAX_LENGTH && matchRedFlags(text);
        keywordHits.set(req, hit);
    }
    return hit;
}

const forHits = (subject: (req: Request) => string | null) => (req: Request): string | null => (isKeywordHit(req) ? subject(req) : null);
const forOthers = (subject: (req: Request) => string | null) => (req: Request): string | null => (isKeywordHit(req) ? null : subject(req));

/**
 * The five triage limiters, in order. A keyword hit is counted only by the loose per-IP one, so a patient in danger still gets
 * the warning when over a limit; the others stop one patient before global capacity is used.
 */
export function triageLimits(globalPerMinute: number): RequestHandler[] {
    return [
        rateLimit({ name: TRIAGE_HIT_IP_RATE_NAME, limit: TRIAGE_HIT_IP_LIMIT, windowMs: AI_MINUTE_WINDOW_MS, subject: forHits(byIp) }),
        rateLimit({ name: TRIAGE_IP_RATE_NAME, limit: TRIAGE_IP_LIMIT, windowMs: AI_MINUTE_WINDOW_MS, subject: forOthers(byIp) }),
        rateLimit({ name: TRIAGE_USER_MINUTE_RATE_NAME, limit: TRIAGE_USER_MINUTE_LIMIT, windowMs: AI_MINUTE_WINDOW_MS, subject: forOthers(byUser) }),
        rateLimit({ name: TRIAGE_USER_DAY_RATE_NAME, limit: TRIAGE_USER_DAY_LIMIT, windowMs: AI_DAY_WINDOW_MS, subject: forOthers(byUser) }),
        rateLimit({ name: TRIAGE_GLOBAL_RATE_NAME, limit: globalPerMinute, windowMs: AI_MINUTE_WINDOW_MS, subject: forOthers(() => "all") }),
    ];
}

/** Summary requests: 10/min and 100 per 24 h per doctor. */
export function summaryLimits(): RequestHandler[] {
    return [
        rateLimit({ name: AI_SUMMARY_MINUTE_RATE_NAME, limit: AI_SUMMARY_MINUTE_LIMIT, windowMs: AI_MINUTE_WINDOW_MS, subject: byUser }),
        rateLimit({ name: AI_SUMMARY_DAY_RATE_NAME, limit: AI_SUMMARY_DAY_LIMIT, windowMs: AI_DAY_WINDOW_MS, subject: byUser }),
    ];
}

/** Draft reads: 120/min per doctor. */
export function draftReadLimit(): RequestHandler {
    return rateLimit({ name: AI_DRAFTS_READ_RATE_NAME, limit: AI_DRAFTS_READ_LIMIT, windowMs: AI_MINUTE_WINDOW_MS, subject: byUser });
}

/** Confirm and reject share one bucket of 30/min per doctor: build it once and mount it on both routes. */
export function draftReviewLimit(): RequestHandler {
    return rateLimit({ name: AI_DRAFTS_REVIEW_RATE_NAME, limit: AI_DRAFTS_REVIEW_LIMIT, windowMs: AI_MINUTE_WINDOW_MS, subject: byUser });
}
