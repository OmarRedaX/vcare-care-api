import "reflect-metadata";
import type { Knex } from "knex";
import { AiDraft } from "../../../../src/app/ai-assist/entity/ai-draft.entity";
import { AiDraftKind, AiDraftStatus } from "../../../../src/app/ai-assist/enums";
import * as repo from "../../../../src/app/ai-assist/repository/ai-drafts.repo";
import { AiDraftsService } from "../../../../src/app/ai-assist/service/ai-drafts.service";
import { Consultation } from "../../../../src/app/consultations/entity/consultation.entity";
import { ConsultationStatus } from "../../../../src/app/consultations/enums";
import type { Env } from "../../../../src/lib/config/types";
import type { AuthContext } from "../../../../src/lib/types/types";

const ACTOR = { userId: 202, role: "doctor", status: "active", emailVerified: true } as unknown as AuthContext;
const PENDING = new AiDraft({ id: 11, consultationId: 7, kind: AiDraftKind.PreConsultationSummary, status: AiDraftStatus.Pending, content: null });

const uniqueViolation = (constraint: string): Error => Object.assign(new Error("duplicate"), { code: "23505", constraint });

function setup(options: { provider?: Env["AI_PROVIDER"]; doctorUserId?: number } = {}) {
    const trx = { id: "trx" } as unknown as Knex.Transaction;
    const db = { transaction: jest.fn((callback: (conn: Knex.Transaction) => Promise<unknown>) => callback(trx)) };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const consultations = {
        lockForUpdate: jest.fn().mockResolvedValue(new Consultation({ id: 7, doctorUserId: options.doctorUserId ?? 202, status: ConsultationStatus.Booked })),
    };
    const budget = { isSpent: jest.fn().mockResolvedValue(false) };
    const mocks = {
        pending: jest.spyOn(repo, "findPending").mockResolvedValue(undefined),
        count: jest.spyOn(repo, "countGenerations").mockResolvedValue(0),
        insert: jest.spyOn(repo, "insertPendingDraft").mockResolvedValue(PENDING),
    };
    const service = new AiDraftsService(db as unknown as Knex, audit as never, { AI_PROVIDER: options.provider ?? "fake" } as Env,
        consultations as never, budget as never);
    return { service, db, audit, budget, consultations, mocks };
}

afterEach(() => { jest.restoreAllMocks(); });

describe("AiDraftsService.requestSummary", () => {
    it("should answer AiUnavailable without opening a transaction when AI is off", async () => {
        const { service, db } = setup({ provider: "off" });
        await expect(service.requestSummary(ACTOR, 7)).rejects.toMatchObject({ code: "AiUnavailable", status: 503 });
        expect(db.transaction).not.toHaveBeenCalled();
    });

    it("should answer NotFound when the consultation belongs to another doctor once the row is locked", async () => {
        const { service, mocks, audit } = setup({ doctorUserId: 204 });
        await expect(service.requestSummary(ACTOR, 7)).rejects.toMatchObject({ code: "NotFound" });
        expect(mocks.insert).not.toHaveBeenCalled();
        expect(audit.record).not.toHaveBeenCalled();
    });

    it("should return the row a second writer created when the pending index refuses the insert", async () => {
        const { service, mocks, audit } = setup();
        mocks.insert.mockRejectedValue(uniqueViolation("uq_ai_drafts_consultation_id_kind_pending"));
        mocks.pending.mockResolvedValueOnce(undefined).mockResolvedValueOnce(PENDING);
        await expect(service.requestSummary(ACTOR, 7)).resolves.toBe(PENDING);
        expect(audit.record).not.toHaveBeenCalled();
    });

    it("should rethrow the violation when no pending row can be read back", async () => {
        const { service, mocks } = setup();
        const error = uniqueViolation("uq_ai_drafts_consultation_id_kind_pending");
        mocks.insert.mockRejectedValue(error);
        await expect(service.requestSummary(ACTOR, 7)).rejects.toBe(error);
    });

    it.each([["another constraint", uniqueViolation("uq_other")], ["a lost connection", new Error("connection lost")]])(
        "should rethrow %s", async (_name, error) => {
            const { service, mocks } = setup();
            mocks.insert.mockRejectedValue(error);
            await expect(service.requestSummary(ACTOR, 7)).rejects.toBe(error);
            expect(mocks.pending).toHaveBeenCalledTimes(1);
        });
});
