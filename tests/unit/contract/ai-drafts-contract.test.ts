import { SUMMARY_GENERATION_LIMIT } from "../../../src/app/ai-assist/constants";
import { AiAuditAction, AiDraftKind, AiDraftStatus } from "../../../src/app/ai-assist/enums";
import { DraftNotReviewable, SummaryConsultationClosed, SummaryLimitReached } from "../../../src/app/ai-assist/errors";
import { buildAiAssistPolicies } from "../../../src/app/ai-assist/policies";
import { contractErrorCodes, contractOperationBlock, inlineLists, schemaBlock } from "../../helpers/contract";

const policies = buildAiAssistPolicies({} as never, {} as never, {} as never, {} as never);

const OPERATIONS = [
    { id: "requestAiSummary", path: "/api/consultations/{id}/ai-summaries", method: "post", policy: policies.requestSummary,
        audit: AiAuditAction.DraftRequested, ownership: "assigned-doctor" },
    { id: "listAiDrafts", path: "/api/consultations/{id}/ai-drafts", method: "get", policy: policies.listDrafts,
        audit: AiAuditAction.DraftRead, ownership: "assigned-doctor-with-patient-relationship" },
    { id: "confirmAiDraft", path: "/api/ai-drafts/{id}/confirm", method: "patch", policy: policies.confirmDraft,
        audit: AiAuditAction.DraftConfirmed, ownership: "assigned-doctor-with-patient-relationship" },
    { id: "rejectAiDraft", path: "/api/ai-drafts/{id}/reject", method: "patch", policy: policies.rejectDraft,
        audit: AiAuditAction.DraftRejected, ownership: "assigned-doctor-with-patient-relationship" },
] as const;

describe("ai-assist contract (drafts)", () => {
    it.each(OPERATIONS)("should declare $id with the roles, ownership and audit action the code uses", (operation) => {
        const block = contractOperationBlock(operation.path, operation.method);
        expect(block).toContain(`operationId: ${operation.id}`);
        expect(block).toContain(`x-ownership: ${operation.ownership}`);
        expect(inlineLists(block, "x-roles")).toEqual([[...operation.policy.roles]]);
        expect(inlineLists(block, "x-audit-actions")).toEqual([[operation.audit]]);
    });

    it("should use the same kinds and statuses as the database and the code", () => {
        const enums = inlineLists(schemaBlock("AiDraft"), "enum").map((list) => [...list].sort());
        expect(enums).toEqual(expect.arrayContaining([Object.values(AiDraftKind).sort(), Object.values(AiDraftStatus).sort()]));
    });

    it("should carry the three 409 refusals under codes the contract declares", () => {
        for (const error of [SummaryConsultationClosed, SummaryLimitReached, DraftNotReviewable]) {
            expect(contractErrorCodes()).toContain(error.code);
            expect(error.status).toBe(409);
        }
        expect(SUMMARY_GENERATION_LIMIT).toBe(3);
    });
});
