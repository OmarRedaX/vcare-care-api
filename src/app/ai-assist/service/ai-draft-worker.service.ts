import type { Knex } from "knex";
import { exponentialBackoffMs } from "../../../lib/async/backoff";
import { settleWithin } from "../../../lib/async/settle-within";
import type { LlmRequest, LlmResult } from "../../../lib/llm/types";
import type { TickOutcome } from "../../../lib/worker/types";
import { msUntilNextUtcDay, wholeYearsBetween } from "../../../pkg/utils/time";
import { CONSULTATION_ENTITY_TYPE } from "../../consultations/constants";
import type { Consultation } from "../../consultations/entity/consultation.entity";
import { ConsultationAuditAction, ConsultationStatus } from "../../consultations/enums";
import {
    AI_DRAFT_BACKOFF_BASE_MS, AI_DRAFT_BACKOFF_CAP_MS, AI_DRAFT_BUDGET_JITTER_MS, AI_DRAFT_ENTITY_TYPE, AI_DRAFT_GATE_DELAY_MS,
    AI_DRAFT_MAX_ATTEMPTS, AI_DRAFT_MAX_OUTPUT_REJECTIONS, AI_DRAFTS_BATCH, AI_DRAFTS_LEASE_SECONDS, AI_DRAFTS_LOOP_INTERVAL_MS,
    AI_DRAFTS_REFILL_WINDOW_MS, SUMMARY_HISTORY_LIMIT,
} from "../constants";
import { ParseOutputDto, SummaryOutputDto } from "../dto/ai-output.dto";
import type { AiDraft } from "../entity/ai-draft.entity";
import { AiAuditAction, AiDraftFailure, AiDraftKind, AiFeature, Urgency } from "../enums";
import { configuredModel, observeLlmCall, OUTPUT_FAILURE_CODES, readModelOutput } from "../llm-call";
import { buildComplaintParseRequest, COMPLAINT_PARSE_PROMPT_VERSION } from "../prompts/complaint-parse.v1";
import { buildSummaryRequest, SUMMARY_PROMPT_VERSION } from "../prompts/pre-consultation-summary.v1";
import {
    claimDueDrafts, failAttempt, oldestPendingAgeSeconds, releaseDraft, skipDraft, startAttempt, storeReadyDraft,
} from "../repository/ai-drafts.repo";
import { buildSummaryInput } from "../summary-input";
import type {
    AiDraftContent, AiDraftWorkerDeps, ComplaintParseContent, ConsultationSummaryContent, FailedAttempt, PreparedDraftRequest,
    ReservedDraftRequest, SentVisit, SummaryHistoryContent,
} from "../types";

const OPEN_STATUSES: ReadonlySet<ConsultationStatus> = new Set([ConsultationStatus.Booked, ConsultationStatus.Waiting, ConsultationStatus.InProgress]);
/** Only the closed `urgency` value of a rejected answer is read; no text of it is used. */
function saysEmergency(data: unknown): boolean {
    return typeof data === "object" && data !== null && "urgency" in data && data.urgency === Urgency.Emergency;
}

const FEATURE_OF: Readonly<Record<AiDraftKind, AiFeature>> = {
    [AiDraftKind.ComplaintParse]: AiFeature.ComplaintParse,
    [AiDraftKind.PreConsultationSummary]: AiFeature.PreConsultationSummary,
};

/**
 * The `ai-drafts` loop of `care-worker` (spec 3.9, ADR 0034). Jobs are leased by one statement and free slots are refilled while others
 * run; for each job: state check, poison check, gates, inputs through the owning services, the call slot (and breaker probe), then ONE
 * transaction with the attempt and the `ai_draft.input_sent` audit row (rollback means nothing is sent), the provider call outside any
 * transaction, and a second transaction for the outcome. Delivery is at least once. No content, prompt or answer is ever logged.
 */
export class AiDraftWorkerService {
    constructor(private readonly deps: AiDraftWorkerDeps) {}

    async tick(signal: AbortSignal): Promise<TickOutcome> {
        const { env, db, logger, llm, timing } = this.deps;
        if (env.AI_PROVIDER === "off" || signal.aborted) return "done";
        logger.metric("ai_draft_queue_age_seconds", await oldestPendingAgeSeconds(db), {});

        const running = new Set<Promise<void>>();
        let outcome: TickOutcome = "done";
        const start = (job: AiDraft): void => {
            const task: Promise<void> = this.run(job, signal)
                .catch((error: unknown) => {
                    outcome = "incomplete";
                    logger.error("ai_draft_job_failed", { draftId: job.id, kind: job.kind, error });
                })
                .finally(() => { running.delete(task); });
            running.add(task);
        };
        const claim = async (): Promise<void> => {
            const jobs = await claimDueDrafts(AI_DRAFTS_BATCH - running.size, AI_DRAFTS_LEASE_SECONDS, db);
            jobs.forEach(start);
        };

        const startedAt = timing.now();
        await claim();
        let refilling = true;
        while (running.size > 0) {
            // Until a job finishes, and no longer than the loop interval, so a job that became due meanwhile is picked up.
            await settleWithin(Promise.race(running), AI_DRAFTS_LOOP_INTERVAL_MS, undefined);
            refilling &&= !signal.aborted && timing.now() - startedAt < AI_DRAFTS_REFILL_WINDOW_MS;
            if (!refilling || running.size === 0 || running.size >= AI_DRAFTS_BATCH || !llm.canAttempt()) continue;
            try {
                await claim();
            } catch (error) {
                // The jobs in flight are still awaited.
                refilling = false;
                outcome = "incomplete";
                logger.error("ai_draft_claim_failed", { error });
            }
        }
        return outcome;
    }

    private async run(job: AiDraft, signal: AbortSignal): Promise<void> {
        let prepared: ReservedDraftRequest | undefined;
        try {
            prepared = await this.prepare(job, signal);
        } catch (error) {
            // An error before the send also consumes an attempt, so a poison job ends.
            const attempts = Math.min(job.attempts + 1, AI_DRAFT_MAX_ATTEMPTS);
            await this.fail(job, job.attempts, attempts, this.retryable(job, attempts, AiDraftFailure.InternalError));
            throw error;
        }
        if (prepared === undefined) return;

        const attempt = job.attempts + 1;
        const startedAt = this.deps.timing.now();
        let result: LlmResult;
        try {
            // Outside any transaction, on the slot reserved before the audit row.
            result = await prepared.reservation.generateStructured(prepared.request);
        } catch (error) {
            await this.fail(job, attempt, attempt, this.retryable(job, attempt, AiDraftFailure.InternalError));
            throw error;
        }
        await this.store(job, attempt, prepared, result, this.deps.timing.now() - startedAt);
    }

    /** Steps 1 to 5. `undefined`: the job ended here, was released, or the loop is stopping, and nothing is sent. */
    private async prepare(job: AiDraft, signal: AbortSignal): Promise<ReservedDraftRequest | undefined> {
        const { db, budget, llm } = this.deps;
        const consultation = await this.deps.consultations.find(job.consultationId);
        const skip = await this.skipReason(job, consultation);
        if (consultation === undefined || skip !== undefined) {
            await this.skip(job, skip ?? AiDraftFailure.ConsultationClosed);
            return undefined;
        }
        if (job.attempts >= AI_DRAFT_MAX_ATTEMPTS) {
            await this.fail(job, job.attempts, job.attempts, { failureCode: AiDraftFailure.AttemptsExhausted, outputRejections: job.outputRejections,
                final: true, retryDelayMs: 0 });
            return undefined;
        }
        if (!llm.canAttempt()) {
            await releaseDraft(job.id, job.attempts, job.attempts, AI_DRAFT_GATE_DELAY_MS, db);
            return undefined;
        }
        if (await budget.isSpent(db)) {
            const { timing } = this.deps;
            const delayMs = msUntilNextUtcDay(timing.now()) + Math.floor(timing.random() * AI_DRAFT_BUDGET_JITTER_MS);
            await releaseDraft(job.id, job.attempts, job.attempts, delayMs, db);
            return undefined;
        }
        const prepared = await this.buildRequest(job, consultation, signal);
        if (signal.aborted) return undefined;
        // The slot and the half-open probe are held BEFORE the audit row says the input left: no row for a call that cannot go out.
        const reservation = llm.reserve();
        if (reservation === undefined) {
            await releaseDraft(job.id, job.attempts, job.attempts, AI_DRAFT_GATE_DELAY_MS, db);
            return undefined;
        }
        let committed = false;
        try {
            committed = await this.recordSend(job, consultation, prepared);
        } finally {
            if (!committed) reservation.release();
        }
        return committed ? { ...prepared, reservation } : undefined;
    }

    private async skipReason(job: AiDraft, consultation: Consultation | undefined): Promise<AiDraftFailure | undefined> {
        if (consultation === undefined || !OPEN_STATUSES.has(consultation.status)) return AiDraftFailure.ConsultationClosed;
        if (await this.deps.doctors.isLocallySuspended(consultation.doctorUserId)) return AiDraftFailure.DoctorSuspended;
        if (job.kind === AiDraftKind.PreConsultationSummary && job.requestedByUserId !== consultation.doctorUserId) return AiDraftFailure.DoctorUnassigned;
        return undefined;
    }

    /** The inputs, read through the owning modules' services; only the fields of spec 3.9 reach the request. */
    private async buildRequest(job: AiDraft, consultation: Consultation, signal: AbortSignal): Promise<PreparedDraftRequest> {
        if (job.kind === AiDraftKind.ComplaintParse) {
            return { request: buildComplaintParseRequest(consultation.complaintText, signal), promptVersion: COMPLAINT_PARSE_PROMPT_VERSION,
                sentVisits: [], historyTruncated: false };
        }
        const profile = await this.deps.patients.findProfile(consultation.patientUserId);
        const history = await this.deps.history.listEffective(consultation.patientUserId, SUMMARY_HISTORY_LIMIT);
        const dateOfBirth = profile?.dateOfBirth ?? null;
        const { input, sentVisits } = buildSummaryInput({
            ageYears: profile === undefined || dateOfBirth === null ? null : wholeYearsBetween(dateOfBirth, consultation.startsAt.getTime(), profile.timezone),
            gender: profile?.gender ?? null, allergies: profile?.allergies ?? [], chronicConditions: profile?.chronicConditions ?? [],
            complaint: consultation.complaintText, visits: history.records, hasOlderVisits: history.hasMore,
        });
        const request: LlmRequest = buildSummaryRequest(input, signal);
        return { request, promptVersion: SUMMARY_PROMPT_VERSION, sentVisits, historyTruncated: input.historyTruncated };
    }

    /** No send without its committed audit row: attempt, audit row and usage counter commit together, or nothing is sent. */
    private recordSend(job: AiDraft, consultation: Consultation, prepared: PreparedDraftRequest): Promise<boolean> {
        const { db, audit, budget, env } = this.deps;
        return db.transaction(async (trx) => {
            if (!await startAttempt(job.id, job.attempts, trx)) return false;
            await audit.record(trx, { actor: { kind: "system" }, action: AiAuditAction.DraftInputSent, entityType: AI_DRAFT_ENTITY_TYPE, entityId: job.id,
                metadata: { consultationId: job.consultationId, patientUserId: consultation.patientUserId, kind: job.kind,
                    recordIds: prepared.sentVisits.map((visit) => visit.recordId).join(","), model: configuredModel(env),
                    promptVersion: prepared.promptVersion, attempt: job.attempts + 1 } });
            await budget.recordRequest(trx, FEATURE_OF[job.kind]);
            return true;
        });
    }

    /** Step 7. */
    private async store(job: AiDraft, attempt: number, prepared: PreparedDraftRequest, result: LlmResult, durationMs: number): Promise<void> {
        const { logger } = this.deps;
        if (!result.ok && result.code === "aborted") return;
        const feature = FEATURE_OF[job.kind];
        const content = result.ok ? await this.readContent(job.kind, result.data, prepared) : null;
        observeLlmCall(logger, feature, result, content !== null, durationMs);
        // Counted before the outcome is stored: the tokens were spent even when the result is discarded.
        await this.deps.budget.recordOutcome(feature, result.usage, content === null);

        if (result.ok && content !== null) {
            await this.storeReady(job, attempt, prepared, content, result);
            return;
        }
        const rejected = result.ok || OUTPUT_FAILURE_CODES.has(result.code);
        const failureCode = result.ok ? "invalid_output" : result.code === "disabled" ? AiDraftFailure.InternalError : result.code;
        const rejections = job.outputRejections + (rejected ? 1 : 0);
        // Rules beat the sanitiser too: a rejected parse that says emergency still flags (nothing of the answer is stored).
        const flags = result.ok && job.kind === AiDraftKind.ComplaintParse && !job.isRedFlag && saysEmergency(result.data);
        await this.fail(job, attempt, attempt, { ...this.retryable(job, attempt, failureCode, rejections), ...(flags ? { isRedFlag: true } : {}) });
    }

    private async storeReady(job: AiDraft, attempt: number, prepared: PreparedDraftRequest, content: AiDraftContent,
        result: Extract<LlmResult, { ok: true }>): Promise<void> {
        const { db, audit, logger } = this.deps;
        const parse = job.kind === AiDraftKind.ComplaintParse ? content as ComplaintParseContent : undefined;
        const flags = parse?.urgency === Urgency.Emergency && !job.isRedFlag;
        const isRedFlag = job.isRedFlag || parse?.urgency === Urgency.Emergency;
        // Rules beat the model: a booking keyword hit is never lowered by the answer.
        const stored: AiDraftContent = parse !== undefined && isRedFlag ? { ...parse, urgency: Urgency.Emergency } : content;
        let flagged = false;
        await db.transaction(async (trx) => {
            // Lock order everywhere: the consultation row, then the draft row.
            if (flags) await this.deps.consultations.lockForUpdate(job.consultationId, trx);
            const written = await storeReadyDraft(job.id, attempt, { content: stored, isRedFlag, model: result.model,
                promptVersion: prepared.promptVersion, usage: result.usage }, trx);
            if (!written) return;
            await audit.record(trx, { actor: { kind: "system" }, action: AiAuditAction.DraftGenerated, entityType: AI_DRAFT_ENTITY_TYPE, entityId: job.id,
                metadata: { consultationId: job.consultationId, kind: job.kind, model: result.model, promptVersion: prepared.promptVersion } });
            if (flags) flagged = await this.flagFromModel(job, trx);
        });
        if (flagged) logger.metric("ai_red_flag_flagged", 1, { source: "model" });
    }

    /** `null` when the answer is not exactly what was asked for: unknown members, unsafe text, or a visit that was not sent. */
    private async readContent(kind: AiDraftKind, data: unknown, prepared: PreparedDraftRequest): Promise<AiDraftContent | null> {
        return kind === AiDraftKind.ComplaintParse ? this.readParse(data) : this.readSummary(data, prepared.sentVisits, prepared.historyTruncated);
    }

    private async readParse(data: unknown): Promise<ComplaintParseContent | null> {
        const output = await readModelOutput(ParseOutputDto, data);
        if (output === null) return null;
        return {
            chiefComplaint: output.chiefComplaint,
            symptoms: output.symptoms.map((symptom) => ({ name: symptom.name, duration: symptom.duration, severity: symptom.severity })),
            mentionedBackground: [...output.mentionedBackground],
            urgency: output.urgency,
        };
    }

    /** The server replaces each `visit` number with the record's id and date: the model never writes ids or dates. */
    private async readSummary(data: unknown, sentVisits: readonly SentVisit[], historyTruncated: boolean): Promise<ConsultationSummaryContent | null> {
        const output = await readModelOutput(SummaryOutputDto, data);
        if (output === null) return null;
        const byNumber = new Map(sentVisits.map((visit) => [visit.visit, visit]));
        const history: SummaryHistoryContent[] = [];
        for (const entry of output.history) {
            const sent = byNumber.get(entry.visit);
            if (sent === undefined) return null;
            byNumber.delete(entry.visit);
            history.push({ recordId: sent.recordId, recordedAt: sent.recordedAt.toISOString(), points: [...entry.points] });
        }
        return { overview: output.overview, currentComplaint: output.currentComplaint, history, openPoints: [...output.openPoints], historyTruncated };
    }

    private retryable(job: AiDraft, attempts: number, failureCode: string, outputRejections: number = job.outputRejections): FailedAttempt {
        return {
            failureCode, outputRejections,
            final: attempts >= AI_DRAFT_MAX_ATTEMPTS || outputRejections >= AI_DRAFT_MAX_OUTPUT_REJECTIONS,
            retryDelayMs: exponentialBackoffMs(AI_DRAFT_BACKOFF_BASE_MS, attempts - 1, AI_DRAFT_BACKOFF_CAP_MS, () => this.deps.timing.random()),
        };
    }

    /**
     * A final failure is audited in the same transaction; a retry is not. A rejected answer that raised the red flag flags the
     * consultation in that transaction too. Guarded on the claimed attempt number.
     */
    private async fail(job: AiDraft, claimedAttempts: number, attempts: number, failure: FailedAttempt): Promise<void> {
        const { db, audit, logger } = this.deps;
        const flags = failure.isRedFlag === true;
        logger.warn("ai_draft_attempt_failed", { draftId: job.id, kind: job.kind, failureCode: failure.failureCode, attempt: attempts, final: failure.final });
        if (!failure.final && !flags) {
            await failAttempt(job.id, claimedAttempts, attempts, failure, db);
            return;
        }
        let flagged = false;
        await db.transaction(async (trx) => {
            // Lock order everywhere: the consultation row, then the draft row.
            if (flags) await this.deps.consultations.lockForUpdate(job.consultationId, trx);
            if (!await failAttempt(job.id, claimedAttempts, attempts, failure, trx)) return;
            if (failure.final) {
                await audit.record(trx, { actor: { kind: "system" }, action: AiAuditAction.DraftFailed, entityType: AI_DRAFT_ENTITY_TYPE, entityId: job.id,
                    metadata: { consultationId: job.consultationId, kind: job.kind, failureCode: failure.failureCode } });
            }
            if (flags) flagged = await this.flagFromModel(job, trx);
        });
        if (flagged) logger.metric("ai_red_flag_flagged", 1, { source: "model" });
    }

    /** Flags the locked consultation for a model `emergency` and audits it; `false` when it was already flagged or is closed. */
    private async flagFromModel(job: AiDraft, trx: Knex.Transaction): Promise<boolean> {
        const { audit, consultations } = this.deps;
        if (!await consultations.flagForRedFlag(job.consultationId, trx)) return false;
        await audit.record(trx, { actor: { kind: "system" }, action: ConsultationAuditAction.UrgentFollowupFlagged,
            entityType: CONSULTATION_ENTITY_TYPE, entityId: job.consultationId, metadata: { source: "model", draftId: job.id } });
        return true;
    }

    private async skip(job: AiDraft, reason: AiDraftFailure): Promise<void> {
        const { db, audit } = this.deps;
        await db.transaction(async (trx) => {
            if (!await skipDraft(job.id, job.attempts, reason, trx)) return;
            await audit.record(trx, { actor: { kind: "system" }, action: AiAuditAction.DraftSkipped, entityType: AI_DRAFT_ENTITY_TYPE, entityId: job.id,
                metadata: { consultationId: job.consultationId, kind: job.kind, failureCode: reason } });
        });
    }
}
