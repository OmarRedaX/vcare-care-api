import type { AccessContext, OwnershipDecision, OwnershipRule } from "../../lib/rbac/types";
import { parsePositiveId } from "../../pkg/utils/id";
import type { PatientRelationshipChecker } from "../patients/types";
import type { AiDraftsService } from "./service/ai-drafts.service";
import type { AiAssistPolicies, AiPolicyConsultations, AiPolicyDoctors } from "./types";

/**
 * `x-ownership: assigned-doctor` (`ai_summary_requester`): the consultation exists, the caller is its doctor and is not locally
 * suspended. Everything else is the same `404`.
 */
function summaryRequester(rows: AiPolicyConsultations, doctors: AiPolicyDoctors): OwnershipRule {
    return {
        kind: "resolver", name: "ai_summary_requester",
        resolve: async ({ auth, params }: AccessContext): Promise<OwnershipDecision> => {
            const id = parsePositiveId(params.id);
            if (id === undefined) return "deny-not-found";
            const row = await rows.findParties(id);
            if (row === undefined || row.doctorUserId !== auth.userId) return "deny-not-found";
            return await doctors.isLocallySuspended(auth.userId) ? "deny-not-found" : "allow";
        },
    };
}

/**
 * A draft restates the patient's records, so reading one needs the assigned, unsuspended doctor AND a consultation relationship with
 * the patient: cancelled and no-show rows grant nothing.
 */
async function mayReadDrafts(doctorUserId: number, consultationId: number, rows: AiPolicyConsultations, doctors: AiPolicyDoctors,
    relationship: PatientRelationshipChecker): Promise<OwnershipDecision> {
    const row = await rows.findParties(consultationId);
    if (row === undefined || row.doctorUserId !== doctorUserId) return "deny-not-found";
    if (await doctors.isLocallySuspended(doctorUserId)) return "deny-not-found";
    return await relationship.hasConsultationRelationship(doctorUserId, row.patientUserId) ? "allow" : "deny-not-found";
}

/** `x-ownership: assigned-doctor-with-patient-relationship` on the draft list (`ai_draft_reader`, path id = consultation). */
function draftReader(rows: AiPolicyConsultations, doctors: AiPolicyDoctors, relationship: PatientRelationshipChecker): OwnershipRule {
    return {
        kind: "resolver", name: "ai_draft_reader",
        resolve: async ({ auth, params }: AccessContext): Promise<OwnershipDecision> => {
            const id = parsePositiveId(params.id);
            return id === undefined ? "deny-not-found" : mayReadDrafts(auth.userId, id, rows, doctors, relationship);
        },
    };
}

/** The same rule for confirm and reject (`ai_draft_reviewer`, path id = draft). */
function draftReviewer(drafts: Pick<AiDraftsService, "findConsultationId">, rows: AiPolicyConsultations, doctors: AiPolicyDoctors,
    relationship: PatientRelationshipChecker): OwnershipRule {
    return {
        kind: "resolver", name: "ai_draft_reviewer",
        resolve: async ({ auth, params }: AccessContext): Promise<OwnershipDecision> => {
            const id = parsePositiveId(params.id);
            if (id === undefined) return "deny-not-found";
            const consultationId = await drafts.findConsultationId(id);
            return consultationId === undefined ? "deny-not-found" : mayReadDrafts(auth.userId, consultationId, rows, doctors, relationship);
        },
    };
}

/**
 * Roles, ownership and audit class of the five routes (mirrors the contract). Triage acts only for the token's own patient and stores
 * no text; a verified email is not required. The four draft routes are doctor-only, so admins and patients are `403` at the role step
 * before any lookup; local suspension is folded into the resolvers (`404`).
 */
export function buildAiAssistPolicies(doctors: AiPolicyDoctors, rows: AiPolicyConsultations, drafts: Pick<AiDraftsService, "findConsultationId">,
    relationship: PatientRelationshipChecker): AiAssistPolicies {
    const reviewer = draftReviewer(drafts, rows, doctors, relationship);
    return {
        triage: { kind: "user", roles: ["patient"], owner: { kind: "self" } },
        requestSummary: { kind: "user", roles: ["doctor"], owner: summaryRequester(rows, doctors), audit: "clinical-write" },
        listDrafts: { kind: "user", roles: ["doctor"], owner: draftReader(rows, doctors, relationship), audit: "clinical-read" },
        confirmDraft: { kind: "user", roles: ["doctor"], owner: reviewer, audit: "clinical-write" },
        rejectDraft: { kind: "user", roles: ["doctor"], owner: reviewer, audit: "clinical-write" },
    };
}
