import type { TickOutcome, WorkerLoop } from "../worker/types";
import {
    AUDIT_RETENTION_INTERVAL_MS,
    AUDIT_RETENTION_LOCK_KEY,
    AUDIT_RETENTION_LOOP_NAME,
    AUDIT_RETENTION_MAX_PER_TICK,
} from "./constants";
import type { AuditRetentionLoopDeps, DetachStep } from "./types";

/**
 * care-worker loop `audit-retention` (ai-assist spec 3.10, ADR 0036): daily, detach the monthly `audit_logs` partitions whose whole
 * month is older than the retention, oldest first. A detached table keeps its rows (archiving is an ops step); the app role loses its
 * access to it. Nothing is ever dropped or deleted.
 *
 * The worker connects as `care_app`, so it goes through the owner-defined `audit_logs_detach_partitions(int)`, one partition per
 * transaction so each exclusive lock on `audit_logs` is short. Concurrent workers serialize on a TRANSACTION-scoped advisory lock.
 * A lock timeout (55P03, an audit write in flight) or any other error ends the tick as `"incomplete"`; the next tick retries.
 */
export function buildAuditRetentionLoop(deps: AuditRetentionLoopDeps): WorkerLoop {
    const { db, logger, retentionMonths } = deps;

    const detachOne = (): Promise<DetachStep> =>
        db.transaction(async (trx): Promise<DetachStep> => {
            const lock = await trx.raw<{ rows: Array<{ locked: boolean }> }>(
                "SELECT pg_try_advisory_xact_lock(?) AS locked",
                [AUDIT_RETENTION_LOCK_KEY],
            );
            if (lock.rows[0]?.locked !== true) {
                return { locked: true };
            }
            const result = await trx.raw<{ rows: Array<{ partition: string | null }> }>(
                "SELECT audit_logs_detach_partitions(?) AS partition",
                [retentionMonths],
            );
            return { locked: false, partition: result.rows[0]?.partition ?? null };
        });

    return {
        name: AUDIT_RETENTION_LOOP_NAME,
        intervalMs: AUDIT_RETENTION_INTERVAL_MS,
        tick: async (signal: AbortSignal): Promise<TickOutcome> => {
            try {
                for (let detached = 0; detached < AUDIT_RETENTION_MAX_PER_TICK; detached += 1) {
                    if (signal.aborted) {
                        return "done";
                    }
                    const step = await detachOne();
                    if (step.locked) {
                        logger.debug("audit_retention_locked_elsewhere");
                        return "incomplete";
                    }
                    if (step.partition === null) {
                        return "done";
                    }
                    // After the commit: the partition is detached.
                    logger.info("audit_partition_detached", { partition: step.partition });
                }
                // More may be due; `--once` reports it so an operator can run the loop again.
                return "incomplete";
            } catch (error) {
                // The error is serialized without its message for database errors.
                logger.error("audit_retention_failed", { error });
                return "incomplete";
            }
        },
    };
}
