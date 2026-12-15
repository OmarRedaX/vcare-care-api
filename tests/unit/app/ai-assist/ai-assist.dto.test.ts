import "reflect-metadata";
import { ComplaintTriageRequestDto } from "../../../../src/app/ai-assist/dto/ai-assist.request.dto";
import { ComplaintTriageResponseDto } from "../../../../src/app/ai-assist/dto/ai-assist.response.dto";
import { Urgency } from "../../../../src/app/ai-assist/enums";
import type { TriageResult } from "../../../../src/app/ai-assist/types";
import { validateBody } from "../../../../src/lib/validation/validate";

const check = (body: unknown) => validateBody(ComplaintTriageRequestDto, body);

describe("ComplaintTriageRequestDto", () => {
    it.each([["3 code points", "abc"], ["4 000 code points", "a".repeat(4_000)], ["4 000 astral code points", "\u{1F600}".repeat(4_000)]])(
        "should accept %s", async (_case, complaintText) => {
            await expect(check({ complaintText })).resolves.toMatchObject({ complaintText });
        });

    it.each([
        ["2 code points", { complaintText: "ab" }], ["4 001 code points", { complaintText: "a".repeat(4_001) }], ["only blanks", { complaintText: "     " }],
        ["a NUL character", { complaintText: "abc\u0000def" }], ["a number", { complaintText: 12345 }], ["an array", { complaintText: ["abc"] }],
        ["no member", {}], ["an unknown member", { complaintText: "abcd", patientId: 1 }], ["a non-object", "abcd"],
    ])("should reject %s as ValidationFailed", async (_case, body) => {
        await expect(check(body)).rejects.toMatchObject({ code: "ValidationFailed", status: 400 });
    });
});

describe("ComplaintTriageResponseDto", () => {
    it("should copy only the four contract members and the three specialty members", () => {
        const result = {
            urgency: Urgency.Urgent, suggestedSpecialty: { id: 1, slug: "synthetic", name: "Synthetic", nameAr: "extra" },
            emergencyMessage: null, disclaimer: "d", modelNote: "SYNTHETIC-MODEL-TEXT",
        } as unknown as TriageResult;
        expect(ComplaintTriageResponseDto.from(result)).toEqual({ urgency: "urgent", suggestedSpecialty: { id: 1, slug: "synthetic", name: "Synthetic" },
            emergencyMessage: null, disclaimer: "d" });
    });
});
