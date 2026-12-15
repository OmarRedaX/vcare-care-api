// Rules covered: AI-R23 (one partition per transaction, the retry path, the per-tick cap).
import type { Knex } from "knex";
import { buildAuditRetentionLoop } from "../../../../src/lib/audit/retention-loop";
import type { Logger } from "../../../../src/lib/logger/logger";

/** A partition name, `null` (nothing due), the string "locked" (advisory lock refused) or the error the function raises. */
type Step = string | null | Error;

function setup(steps: Step[], retentionMonths = 72) {
    const bindings: unknown[][] = [];
    let transactions = 0;
    const db = {
        transaction: async (run: (trx: unknown) => Promise<unknown>) => {
            transactions += 1;
            const step: Step = steps.length > 0 ? steps.shift() as Step : null;
            return run({
                raw: (sql: string, values: unknown[]) => {
                    bindings.push(values);
                    if (sql.includes("pg_try_advisory_xact_lock")) return Promise.resolve({ rows: [{ locked: step !== "locked" }] });
                    return step instanceof Error ? Promise.reject(step) : Promise.resolve({ rows: [{ partition: step }] });
                },
            });
        },
    } as unknown as Knex;
    const logger = { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(), metric: jest.fn() };
    const loop = buildAuditRetentionLoop({ db, logger: logger as unknown as Logger, retentionMonths });
    return { loop, logger, bindings, transactions: () => transactions };
}

const tick = (loop: ReturnType<typeof setup>["loop"], signal = new AbortController().signal) => loop.tick(signal);

describe("audit-retention loop", () => {
    it("should be a daily loop named audit-retention", () => {
        expect(setup([]).loop).toMatchObject({ name: "audit-retention", intervalMs: 86_400_000 });
    });

    it("should detach one partition per transaction until the function returns NULL, logging each name", async () => {
        const { loop, logger, transactions, bindings } = setup(["audit_logs_y2019m01", "audit_logs_y2019m02", null], 84);
        await expect(tick(loop)).resolves.toBe("done");
        expect(transactions()).toBe(3);
        expect(logger.info.mock.calls).toEqual([
            ["audit_partition_detached", { partition: "audit_logs_y2019m01" }],
            ["audit_partition_detached", { partition: "audit_logs_y2019m02" }],
        ]);
        expect(bindings).toContainEqual([84]);
    });

    it("should stop at 24 detaches and report incomplete", async () => {
        const { loop, transactions } = setup(Array.from({ length: 30 }, (_value, index) => `audit_logs_p${index}`));
        await expect(tick(loop)).resolves.toBe("incomplete");
        expect(transactions()).toBe(24);
    });

    it("should report a lock timeout as audit_retention_failed, not throw, and succeed at the next tick", async () => {
        const timeout = Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
        const { loop, logger } = setup([timeout, "audit_logs_y2019m01", null]);
        await expect(tick(loop)).resolves.toBe("incomplete");
        expect(logger.error).toHaveBeenCalledWith("audit_retention_failed", { error: timeout });
        expect(logger.info).not.toHaveBeenCalled();
        await expect(tick(loop)).resolves.toBe("done");
        expect(logger.info).toHaveBeenCalledWith("audit_partition_detached", { partition: "audit_logs_y2019m01" });
    });

    it("should report incomplete and not call the function while another worker holds the lock", async () => {
        const { loop, logger, bindings } = setup(["locked"]);
        await expect(tick(loop)).resolves.toBe("incomplete");
        expect(logger.debug).toHaveBeenCalledWith("audit_retention_locked_elsewhere");
        expect(bindings).toHaveLength(1);
    });

    it("should start nothing once the loop is stopping", async () => {
        const { loop, transactions } = setup(["audit_logs_y2019m01"]);
        const stopping = new AbortController();
        stopping.abort();
        await expect(tick(loop, stopping.signal)).resolves.toBe("done");
        expect(transactions()).toBe(0);
    });
});
