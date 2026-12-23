// Rules covered: AI-R28 (at most 5 parse jobs per patient per rolling 24 h; past it nothing is queued and nothing fails).
import "reflect-metadata";
import type { Knex } from "knex";
import * as repo from "../../../../src/app/ai-assist/repository/ai-drafts.repo";
import { AiDraftQueueService } from "../../../../src/app/ai-assist/service/ai-draft-queue.service";
import type { AiDraft } from "../../../../src/app/ai-assist/entity/ai-draft.entity";
import type { AuditRecorder } from "../../../../src/lib/audit/audit";
import type { Env } from "../../../../src/lib/config/types";
import type { Logger } from "../../../../src/lib/logger/logger";

const trx = { id: "trx" } as unknown as Knex.Transaction;
const input = { consultationId: 7, patientUserId: 101, isRedFlag: true, actor: { kind: "user", userId: 101, role: "patient" } } as const;

function setup(queued: number, provider: Env["AI_PROVIDER"] = "fake") {
    const record = jest.fn().mockResolvedValue(undefined);
    const metric = jest.fn();
    const mocks = {
        lock: jest.spyOn(repo, "lockParseQueue").mockResolvedValue(undefined),
        count: jest.spyOn(repo, "countRecentParseJobs").mockResolvedValue(queued),
        insert: jest.spyOn(repo, "insertPendingDraft").mockResolvedValue({ id: 11, kind: "complaint_parse" } as AiDraft),
    };
    const service = new AiDraftQueueService({ AI_PROVIDER: provider } as Env, { record } as unknown as AuditRecorder, { metric } as unknown as Logger);
    return { service, record, metric, mocks };
}

afterEach(() => { jest.restoreAllMocks(); });

describe("AiDraftQueueService", () => {
    it("should queue the fifth job of the window, counting after the patient's lock", async () => {
        const { service, record, metric, mocks } = setup(4);
        await service.queueComplaintParse(trx, input);
        expect(mocks.lock).toHaveBeenCalledWith(101, trx);
        expect(mocks.count).toHaveBeenCalledWith(101, 24, trx);
        expect(mocks.lock.mock.invocationCallOrder[0]).toBeLessThan(mocks.count.mock.invocationCallOrder[0] ?? 0);
        expect(mocks.insert).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledTimes(1);
        expect(metric).not.toHaveBeenCalled();
    });

    it.each([5, 6])("should queue nothing, audit nothing and emit the metric when %d jobs are in the window", async (queued) => {
        const { service, record, metric, mocks } = setup(queued);
        await expect(service.queueComplaintParse(trx, input)).resolves.toBeUndefined();
        expect(mocks.insert).not.toHaveBeenCalled();
        expect(record).not.toHaveBeenCalled();
        expect(metric).toHaveBeenCalledWith("ai_parse_capped", 1, {});
    });

    it("should do nothing at all with AI off", async () => {
        const { service, mocks } = setup(0, "off");
        await service.queueComplaintParse(trx, input);
        expect(mocks.lock).not.toHaveBeenCalled();
        expect(mocks.insert).not.toHaveBeenCalled();
    });
});
