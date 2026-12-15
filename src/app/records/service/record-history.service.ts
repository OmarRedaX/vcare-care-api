import type { Knex } from "knex";
import { inject, injectable } from "tsyringe";
import { TOKENS } from "../../../lib/di/tokens";
import type { MedicalRecordAmendment } from "../entity/medical-record-amendment.entity";
import type { MedicalRecord } from "../entity/medical-record.entity";
import { listByRecordIds } from "../repository/medical-record-amendments.repo";
import { listTimeline } from "../repository/medical-records.repo";
import type { EffectiveHistory, EffectiveRecord } from "../types";

/**
 * The record as it stands today: the original overlaid with its amendments in append order, every non-null amended field replacing the
 * earlier value. Superseded values, amendment reasons, the follow-up interval and attachments are left out.
 */
export function effectiveRecord(record: MedicalRecord, amendments: readonly MedicalRecordAmendment[]): EffectiveRecord {
    const effective: EffectiveRecord = {
        recordId: record.id, recordedAt: record.createdAt, chiefComplaint: record.chiefComplaint, examinationNotes: record.examinationNotes,
        diagnosisText: record.diagnosisText, diagnosisCode: record.diagnosisCode, treatmentPlan: record.treatmentPlan,
    };
    for (const amendment of amendments) {
        effective.chiefComplaint = amendment.chiefComplaint ?? effective.chiefComplaint;
        effective.examinationNotes = amendment.examinationNotes ?? effective.examinationNotes;
        effective.diagnosisText = amendment.diagnosisText ?? effective.diagnosisText;
        effective.diagnosisCode = amendment.diagnosisCode ?? effective.diagnosisCode;
        effective.treatmentPlan = amendment.treatmentPlan ?? effective.treatmentPlan;
    }
    return effective;
}

/**
 * A patient's effective clinical history for another module (`ai-assist`). Database only. It writes NO audit row: the caller must write
 * its own access row, with the record ids, before the values leave Care or reach a viewer.
 */
@injectable()
export class RecordHistoryService {
    constructor(@inject(TOKENS.Db) private readonly db: Knex) {}

    /** Newest first, all authors, at most `limit`; `hasMore` says older records exist. One timeline and one amendment query. */
    async listEffective(patientUserId: number, limit: number, conn: Knex = this.db): Promise<EffectiveHistory> {
        const entries = await listTimeline({ patientUserId, after: null, fetch: limit + 1 }, conn);
        const records = entries.slice(0, limit).map((entry) => entry.record);
        const amendments = await listByRecordIds(records.map((record) => record.id), conn);
        return { records: records.map((record) => effectiveRecord(record, amendments.get(record.id) ?? [])), hasMore: entries.length > limit };
    }
}
