/**
 * Re-validation of the model's answers (unknown members rejected by `validateBody`, at every level). Properties mirror the JSON schemas
 * of `prompts/`; lengths, counts and safety of the text are enforced here, not by the schema.
 */
import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsObject, IsString, Max, Min, ValidateIf, ValidateNested } from "class-validator";
import { IsSafeModelText } from "../../../lib/validation/string-decorators";
import { SUMMARY_HISTORY_LIMIT } from "../constants";
import { SymptomSeverity, Urgency } from "../enums";

export class TriageOutputDto {
    @IsIn(Object.values(Urgency))
    urgency!: Urgency;

    /** `_none` or a slug that was sent; the service checks which. */
    @IsString()
    specialtySlug!: string;
}

export class SymptomOutputDto {
    @IsSafeModelText(1, 100)
    name!: string;

    /** Required: a string or an explicit `null`. */
    @ValidateIf((symptom: SymptomOutputDto) => symptom.duration !== null)
    @IsSafeModelText(1, 60)
    duration!: string | null;

    @IsIn(Object.values(SymptomSeverity))
    severity!: SymptomSeverity;
}

export class ParseOutputDto {
    @IsSafeModelText(1, 200)
    chiefComplaint!: string;

    @IsArray()
    @ArrayMaxSize(10)
    @IsObject({ each: true })
    @ValidateNested({ each: true })
    @Type(() => SymptomOutputDto)
    symptoms!: SymptomOutputDto[];

    @IsArray()
    @ArrayMaxSize(10)
    @IsSafeModelText(1, 150, { each: true })
    mentionedBackground!: string[];

    @IsIn(Object.values(Urgency))
    urgency!: Urgency;
}

export class SummaryHistoryOutputDto {
    /** The service also checks that the number was sent and is not repeated. */
    @IsInt()
    @Min(1)
    @Max(SUMMARY_HISTORY_LIMIT)
    visit!: number;

    @IsArray()
    @ArrayMaxSize(5)
    @IsSafeModelText(1, 200, { each: true })
    points!: string[];
}

export class SummaryOutputDto {
    @IsSafeModelText(1, 600)
    overview!: string;

    @IsSafeModelText(1, 600)
    currentComplaint!: string;

    @IsArray()
    @ArrayMaxSize(SUMMARY_HISTORY_LIMIT)
    @IsObject({ each: true })
    @ValidateNested({ each: true })
    @Type(() => SummaryHistoryOutputDto)
    history!: SummaryHistoryOutputDto[];

    @IsArray()
    @ArrayMaxSize(5)
    @IsSafeModelText(1, 200, { each: true })
    openPoints!: string[];
}
