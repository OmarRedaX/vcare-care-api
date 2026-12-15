import { IsIn, IsOptional, IsString } from "class-validator";
import { PaginationQueryDto } from "../../../lib/http/pagination/pagination.request.dto";
import { CodePointLength, NoControlCharacters, NotBlank } from "../../../lib/validation/string-decorators";
import { TRIAGE_COMPLAINT_MAX_LENGTH, TRIAGE_COMPLAINT_MIN_LENGTH } from "../constants";
import { AiDraftKind, AiDraftStatus } from "../enums";

export class ComplaintTriageRequestDto {
    @IsString()
    @NotBlank()
    @CodePointLength(TRIAGE_COMPLAINT_MIN_LENGTH, TRIAGE_COMPLAINT_MAX_LENGTH)
    @NoControlCharacters("nul")
    complaintText!: string;
}

/** `GET /consultations/{id}/ai-drafts`: cursor, limit and two whitelisted filters. */
export class ListAiDraftsQueryDto extends PaginationQueryDto {
    @IsOptional()
    @IsIn(Object.values(AiDraftKind))
    kind?: AiDraftKind;

    @IsOptional()
    @IsIn(Object.values(AiDraftStatus))
    status?: AiDraftStatus;
}
