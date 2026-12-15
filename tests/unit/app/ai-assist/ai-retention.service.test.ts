// Rules covered: AI-R21 (the two retention clocks, one audit row per erased draft in the same transaction), AI-R22 (usage cutoff).
import type { Knex } from "knex";
import * as draftsRepo from "../../../../src/app/ai-assist/repository/ai-drafts.repo";
import * as usageRepo from "../../../../src/app/ai-assist/repository/ai-usage.repo";
import { AiRetentionService } from "../../../../src/app/ai-assist/service/ai-retention.service";
import type { AiRetentionDeps, ExpiredDraftText } from "../../../../src/app/ai-assist/types";
import { buildAiRetentionLoop } from "../../../../src/app/ai-assist/worker/ai.loops";
import { AiDraftKind } from "../../../../src/app/ai-assist/enums";

const NOW = Date.parse("2028-02-29T12:00:00.000Z");

const drafts = (count: number, from = 1): ExpiredDraftText[] =>
    Array.from({ length: count }, (_value, index) => ({ id: from + index, consultationId: 7, kind: AiDraftKind.ComplaintParse }));

function setup(options: { locked?: boolean; unconfirmed?: ExpiredDraftText[][]; confirmed?: ExpiredDraftText[][] } = {}) {
    let open: object | null = null;
    let commits = 0;
    const db = {
        transaction: async (run: (trx: unknown) => Promise<unknown>) => {
            const trx = { raw: jest.fn().mockResolvedValue({ rows: [{ locked: options.locked ?? true }] }) };
            open = trx;
            try {
                const result = await run(trx);
                commits += 1;
                return result;
            } finally { open = null; }
        },
    } as unknown as Knex;
    const events: string[] = [];
    const audit = { record: jest.fn((trx: unknown, entry: { entityId: number; metadata: Record<string, unknown> }) => {
        events.push(`audit:${entry.entityId}:${trx === open}`);
        return Promise.resolve();
    }) };
    const logger = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(), metric: jest.fn() };
    const unconfirmed = [...(options.unconfirmed ?? [])];
    const confirmed = [...(options.confirmed ?? [])];
    const mocks = {
        unconfirmed: jest.spyOn(draftsRepo, "lockExpiredUnconfirmedDrafts").mockImplementation(() => Promise.resolve(unconfirmed.shift() ?? [])),
        confirmed: jest.spyOn(draftsRepo, "lockExpiredConfirmedDrafts").mockImplementation(() => Promise.resolve(confirmed.shift() ?? [])),
        erase: jest.spyOn(draftsRepo, "eraseDraftContent").mockImplementation((ids, trx) => {
            events.push(`erase:${ids.length}:${(trx as unknown) === open}`);
            return Promise.resolve(ids.length);
        }),
        usage: jest.spyOn(usageRepo, "deleteUsageBefore").mockResolvedValue(3),
    };
    const service = new AiRetentionService({ db, audit, logger, timing: { now: () => NOW } } as unknown as AiRetentionDeps);
    return { service, db, audit, logger, mocks, events, commits: () => commits };
}

const signal = (): AbortSignal => new AbortController().signal;

afterEach(() => { jest.restoreAllMocks(); });

describe("AiRetentionService", () => {
    it("should cut unconfirmed text 30 days, confirmed text 6 years and usage rows 2 years before now", async () => {
        const { service, mocks } = setup();
        await expect(service.tick(signal())).resolves.toBe("done");
        expect(mocks.unconfirmed).toHaveBeenCalledWith(new Date("2028-01-30T12:00:00.000Z"), 500, expect.anything());
        expect(mocks.confirmed).toHaveBeenCalledWith(new Date("2022-02-28T12:00:00.000Z"), 500, expect.anything());
        expect(mocks.usage).toHaveBeenCalledWith("2026-02-28", expect.anything());
    });

    it("should erase and audit each draft inside one transaction, with the rule in the metadata and no text", async () => {
        const { service, events, audit } = setup({ unconfirmed: [drafts(2)], confirmed: [drafts(1, 9)] });
        await service.tick(signal());
        expect(events).toEqual(["erase:2:true", "audit:1:true", "audit:2:true", "erase:1:true", "audit:9:true"]);
        expect(audit.record.mock.calls[0]?.[1]).toEqual({ actor: { kind: "system" }, action: "ai_draft.purged", entityType: "ai_draft", entityId: 1,
            metadata: { consultationId: 7, kind: "complaint_parse", rule: "unconfirmed_expired" } });
        expect(audit.record.mock.calls[2]?.[1]?.metadata).toMatchObject({ rule: "confirmed_expired" });
    });

    it("should take full batches until a short one", async () => {
        const { service, mocks, logger } = setup({ unconfirmed: [drafts(500), drafts(500, 501), drafts(3, 1001)] });
        await service.tick(signal());
        expect(mocks.unconfirmed).toHaveBeenCalledTimes(3);
        expect(logger.info).toHaveBeenCalledWith("ai_retention_completed", { unconfirmedPurged: 1003, confirmedPurged: 0, usageRowsDeleted: 3 });
    });

    it("should stop after the current batch and delete nothing more when the loop is stopping", async () => {
        const { service, mocks } = setup({ unconfirmed: [drafts(500), drafts(500, 501)] });
        const stopping = new AbortController();
        mocks.erase.mockImplementationOnce((ids) => { stopping.abort(); return Promise.resolve(ids.length); });
        await service.tick(stopping.signal);
        expect(mocks.unconfirmed).toHaveBeenCalledTimes(1);
        expect(mocks.confirmed).not.toHaveBeenCalled();
        expect(mocks.usage).not.toHaveBeenCalled();
    });

    it("should report incomplete and change nothing while another worker holds the lock", async () => {
        const { service, mocks } = setup({ locked: false, unconfirmed: [drafts(1)] });
        await expect(service.tick(signal())).resolves.toBe("incomplete");
        expect(mocks.unconfirmed).not.toHaveBeenCalled();
        expect(mocks.erase).not.toHaveBeenCalled();
        expect(mocks.usage).not.toHaveBeenCalled();
    });

    it("should fail the batch, so nothing of it commits, when an audit row cannot be written", async () => {
        const { service, audit, commits, logger } = setup({ unconfirmed: [drafts(2)] });
        audit.record.mockRejectedValueOnce(new Error("audit down"));
        await expect(service.tick(signal())).resolves.toBe("incomplete");
        // Only the (empty) confirmed batch committed.
        expect(commits()).toBe(1);
        expect(logger.error).toHaveBeenCalledWith("ai_retention_failed", expect.objectContaining({ step: "unconfirmed_expired" }));
        expect(logger.info).not.toHaveBeenCalled();
    });

    it.each(["unconfirmed", "confirmed", "usage"] as const)("should still run the other steps when the %s step fails", async (failing) => {
        const { service, mocks, logger } = setup({ confirmed: [drafts(1, 9)] });
        mocks[failing].mockRejectedValue(new Error("statement timeout"));
        await expect(service.tick(signal())).resolves.toBe("incomplete");
        expect(mocks.unconfirmed).toHaveBeenCalled();
        expect(mocks.confirmed).toHaveBeenCalled();
        expect(mocks.usage).toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it("should build a daily ai-retention loop that delegates its tick", async () => {
        const tick = jest.fn().mockResolvedValue("done");
        const loop = buildAiRetentionLoop({ service: { tick } });
        const aborted = signal();
        expect(loop).toMatchObject({ name: "ai-retention", intervalMs: 86_400_000 });
        await expect(loop.tick(aborted)).resolves.toBe("done");
        expect(tick).toHaveBeenCalledWith(aborted);
    });
});
