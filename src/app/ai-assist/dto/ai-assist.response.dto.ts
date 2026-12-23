import type { Role } from "../../../lib/types/types";
import { AI_DRAFT_DISCLAIMER } from "../constants";
import type { AiDraft } from "../entity/ai-draft.entity";
import type { AiDraftContent, TriageResult, TriageSpecialty } from "../types";

/** Patient form only; it never carries model-written text. */
export class ComplaintTriageResponseDto {
    urgency!: string;
    suggestedSpecialty!: TriageSpecialty | null;
    emergencyMessage!: string | null;
    disclaimer!: string;

    static from(result: TriageResult): ComplaintTriageResponseDto {
        const specialty = result.suggestedSpecialty;
        return {
            urgency: result.urgency,
            suggestedSpecialty: specialty === null ? null : { id: specialty.id, slug: specialty.slug, name: specialty.name },
            emergencyMessage: result.emergencyMessage,
            disclaimer: result.disclaimer,
        };
    }
}

/**
 * A draft as the assigned doctor reads it. There is no other form: admins and patients never reach a draft, so any other viewer is a
 * programming error. Tokens, attempts, lease and requester ids are not exposed.
 */
export class AiDraftResponseDto {
    id!: number;
    consultationId!: number;
    kind!: string;
    status!: string;
    isRedFlag!: boolean;
    content!: AiDraftContent | null;
    disclaimer!: string;
    model!: string | null;
    promptVersion!: string | null;
    failureCode!: string | null;
    reviewedAt!: string | null;
    contentPurgedAt!: string | null;
    createdAt!: string;
    updatedAt!: string;

    static from(draft: AiDraft, viewer: Role): AiDraftResponseDto {
        if (viewer !== "doctor") throw new Error("ai_draft_viewer_not_doctor");
        return {
            id: draft.id,
            consultationId: draft.consultationId,
            kind: draft.kind,
            status: draft.status,
            isRedFlag: draft.isRedFlag,
            content: draft.content,
            disclaimer: AI_DRAFT_DISCLAIMER,
            model: draft.model,
            promptVersion: draft.promptVersion,
            failureCode: draft.failureCode,
            reviewedAt: draft.reviewedAt?.toISOString() ?? null,
            contentPurgedAt: draft.contentPurgedAt?.toISOString() ?? null,
            createdAt: draft.createdAt.toISOString(),
            updatedAt: draft.updatedAt.toISOString(),
        };
    }
}
