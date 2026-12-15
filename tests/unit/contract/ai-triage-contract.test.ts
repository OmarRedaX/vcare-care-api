import { TRIAGE_COMPLAINT_MAX_LENGTH, TRIAGE_COMPLAINT_MIN_LENGTH } from "../../../src/app/ai-assist/constants";
import { AiAuditAction, Urgency } from "../../../src/app/ai-assist/enums";
import { AiUnavailable } from "../../../src/app/ai-assist/errors";
import { buildAiAssistPolicies } from "../../../src/app/ai-assist/policies";
import { FollowupReason } from "../../../src/app/consultations/enums";
import { contractErrorCodes, contractOperationBlock, contractResponseCodes, inlineLists, schemaBlock } from "../../helpers/contract";

const PATH = "/api/complaint-triages";

describe("ai-assist contract (createComplaintTriage)", () => {
    const block = contractOperationBlock(PATH, "post");

    it("should declare the operation with the patient role, self ownership, the triage audit action and its response set", () => {
        expect(block).toContain("operationId: createComplaintTriage");
        expect(block).toContain("x-ownership: self");
        expect(block).not.toContain("IdempotencyKey");
        expect(inlineLists(block, "x-roles")).toEqual([[...buildAiAssistPolicies({} as never, {} as never, {} as never, {} as never).triage.roles]]);
        expect(inlineLists(block, "x-audit-actions")).toEqual([[AiAuditAction.TriageRequested]]);
        expect(contractResponseCodes(PATH, "post").sort()).toEqual(["200", "400", "401", "403", "429", "500", "503"]);
    });

    it("should bound the request as the DTO does and forbid other members", () => {
        const request = schemaBlock("ComplaintTriageRequest");
        expect(request).toContain("additionalProperties: false");
        expect(request).toContain(`minLength: ${TRIAGE_COMPLAINT_MIN_LENGTH}`);
        expect(request).toContain(`maxLength: ${TRIAGE_COMPLAINT_MAX_LENGTH}`);
    });

    it("should use the same urgency and follow-up reason values as the code, and carry AiUnavailable as 503", () => {
        expect(inlineLists(schemaBlock("ComplaintTriageResult"), "enum")).toEqual([Object.values(Urgency)]);
        expect(inlineLists(schemaBlock("Consultation"), "enum").flat()).toEqual(expect.arrayContaining(Object.values(FollowupReason)));
        expect(contractErrorCodes()).toContain(AiUnavailable.code);
        expect(AiUnavailable.status).toBe(503);
    });
});
