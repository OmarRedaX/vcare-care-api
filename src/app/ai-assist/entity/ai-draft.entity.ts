import type { AiDraftKind, AiDraftStatus } from "../enums";
import type { AiDraftContent } from "../types";

export class AiDraft {
    id!: number;
    consultationId!: number;
    kind!: AiDraftKind;
    status!: AiDraftStatus;
    /** Clinical text: never logged; `null` until generated and after retention erased it. */
    content!: AiDraftContent | null;
    isRedFlag!: boolean;
    model!: string | null;
    promptVersion!: string | null;
    inputTokens!: number | null;
    outputTokens!: number | null;
    attempts!: number;
    outputRejections!: number;
    nextAttemptAt!: Date;
    lockedUntil!: Date | null;
    failureCode!: string | null;
    /** Identity user id: the patient (parse) or the doctor (summary). */
    requestedByUserId!: number;
    /** Identity user id. */
    reviewedByUserId!: number | null;
    reviewedAt!: Date | null;
    contentPurgedAt!: Date | null;
    createdAt!: Date;
    updatedAt!: Date;

    constructor(data: Partial<AiDraft>) { Object.assign(this, data); }
}
