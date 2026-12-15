/**
 * The input of a pre-consultation summary (spec 3.9). Pure. It takes only the fields that may leave Care, normalises every string, and
 * keeps the total of all string values within 16 000 code points: the complaint, gender and allergies always in full, then whole chronic
 * conditions while they fit, then visits newest first while they fit. Anything dropped or cut sets `historyTruncated`.
 */
import { truncateCodePoints } from "../../pkg/utils/code-points";
import { normaliseForModel } from "../../pkg/utils/model-text";
import { SUMMARY_INPUT_MAX_CODE_POINTS } from "./constants";
import type { SentVisit, SummaryInputResult, SummaryInputVisit, SummarySource, SummaryVisitSource } from "./types";

const codePoints = (value: string | null): number => (value === null ? 0 : [...value].length);
const normalise = (value: string | null): string | null => (value === null ? null : normaliseForModel(value));

/** The order in which room is given to the fields of a newest visit that does not fit: the long free text goes last. */
const CUT_ORDER = ["chiefComplaint", "diagnosisCode", "diagnosisText", "treatmentPlan", "examinationNotes"] as const;

function visitOf(source: SummaryVisitSource, visit: number): SummaryInputVisit {
    return { visit, chiefComplaint: normaliseForModel(source.chiefComplaint), examinationNotes: normalise(source.examinationNotes),
        diagnosisText: normalise(source.diagnosisText), diagnosisCode: normalise(source.diagnosisCode), treatmentPlan: normalise(source.treatmentPlan) };
}

const sizeOf = (visit: SummaryInputVisit): number => CUT_ORDER.reduce((total, field) => total + codePoints(visit[field]), 0);

function cutVisit(visit: SummaryInputVisit, room: number): SummaryInputVisit {
    const cut: SummaryInputVisit = { ...visit };
    let left = room;
    for (const field of CUT_ORDER) {
        const value = visit[field];
        if (value === null) continue;
        const kept = truncateCodePoints(value, left);
        cut[field] = kept.length === 0 ? null : kept;
        left -= codePoints(kept);
    }
    return cut;
}

export function buildSummaryInput(source: SummarySource): SummaryInputResult {
    const todaysComplaint = normaliseForModel(source.complaint);
    const gender = normalise(source.gender);
    const allergies = source.allergies.map(normaliseForModel);
    let room = SUMMARY_INPUT_MAX_CODE_POINTS - codePoints(todaysComplaint) - codePoints(gender)
        - allergies.reduce((total, item) => total + codePoints(item), 0);
    let truncated = source.hasOlderVisits;

    const chronicConditions: string[] = [];
    for (const condition of source.chronicConditions.map(normaliseForModel)) {
        if (codePoints(condition) > room) { truncated = true; break; }
        chronicConditions.push(condition);
        room -= codePoints(condition);
    }

    const visits: SummaryInputVisit[] = [];
    const sentVisits: SentVisit[] = [];
    for (const [index, earlier] of source.visits.entries()) {
        let visit = visitOf(earlier, index + 1);
        if (sizeOf(visit) > room) {
            truncated = true;
            if (visits.length > 0 || room <= 0) break;
            visit = cutVisit(visit, room);
        }
        visits.push(visit);
        sentVisits.push({ visit: visit.visit, recordId: earlier.recordId, recordedAt: earlier.recordedAt });
        room -= sizeOf(visit);
    }

    return {
        input: { patient: { ageYears: source.ageYears, gender, allergies, chronicConditions }, todaysComplaint, visits, historyTruncated: truncated },
        sentVisits,
    };
}
