import "reflect-metadata";
import type { Knex } from "knex";
import { AiFeature } from "../../../../src/app/ai-assist/enums";
import * as repo from "../../../../src/app/ai-assist/repository/ai-usage.repo";
import { AiBudgetService } from "../../../../src/app/ai-assist/service/ai-budget.service";
import type { Env } from "../../../../src/lib/config/types";
import type { Logger } from "../../../../src/lib/logger/logger";

const increment = jest.spyOn(repo, "incrementUsage");
const sum = jest.spyOn(repo, "sumTokensForDay");
const trx = { id: "trx" } as unknown as Knex.Transaction;
const db = { id: "db" } as unknown as Knex;

function setup(budget = 1_000, now = Date.parse("2030-03-15T23:59:59.999Z")) {
    const logger = { metric: jest.fn(), error: jest.fn() };
    const service = new AiBudgetService(db, { AI_DAILY_TOKEN_BUDGET: budget } as Env, { now: () => now }, logger as unknown as Logger);
    return { service, logger };
}

describe("AiBudgetService", () => {
    beforeEach(() => {
        increment.mockReset().mockResolvedValue(undefined);
        sum.mockReset().mockResolvedValue(0);
    });

    it.each([[999, false], [1_000, true], [1_001, true]])("should report %d of 1000 tokens used as spent=%s for the UTC day", async (used, spent) => {
        sum.mockResolvedValue(used);
        const { service, logger } = setup();
        expect(await service.isSpent(trx)).toBe(spent);
        expect(sum).toHaveBeenCalledWith("2030-03-15", trx);
        expect(logger.metric).toHaveBeenCalledWith("ai_budget_used_ratio", used / 1_000);
    });

    it("should treat a budget of 0 as spent before any call", async () => {
        const { service, logger } = setup(0);
        expect(await service.isSpent(trx)).toBe(true);
        expect(logger.metric).toHaveBeenCalledWith("ai_budget_used_ratio", 1);
    });

    it("should count one request inside the caller's transaction", async () => {
        const { service } = setup();
        await service.recordRequest(trx, AiFeature.Triage);
        expect(increment).toHaveBeenCalledWith({ usageDate: "2030-03-15", feature: "triage", requests: 1, failures: 0, inputTokens: 0, outputTokens: 0 }, trx);
    });

    it("should add tokens and a failure after the call, and write nothing for a success without usage", async () => {
        const { service, logger } = setup();
        await service.recordOutcome(AiFeature.Triage, { inputTokens: 10, outputTokens: 5 }, true);
        expect(increment).toHaveBeenLastCalledWith({ usageDate: "2030-03-15", feature: "triage", requests: 0, failures: 1, inputTokens: 10, outputTokens: 5 }, db);
        expect(logger.metric).toHaveBeenCalledWith("ai_tokens", 10, { feature: "triage", direction: "input" });
        await service.recordOutcome(AiFeature.Triage, null, true);
        expect(increment).toHaveBeenLastCalledWith(expect.objectContaining({ failures: 1, inputTokens: 0, outputTokens: 0 }), db);
        increment.mockClear();
        await service.recordOutcome(AiFeature.Triage, null, false);
        expect(increment).not.toHaveBeenCalled();
    });

    it("should log and not throw when the outcome cannot be written", async () => {
        increment.mockRejectedValue(new Error("db down"));
        const { service, logger } = setup();
        await expect(service.recordOutcome(AiFeature.Triage, { inputTokens: 1, outputTokens: 1 }, false)).resolves.toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith("ai_usage_write_failed", expect.objectContaining({ feature: "triage" }));
    });
});
