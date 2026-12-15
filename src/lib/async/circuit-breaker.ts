import { logger } from "../logger/logger";
import type { BreakerState, CircuitBreakerOptions } from "./types";

/**
 * Consecutive-failure circuit breaker, per process. Used by Redis (`lib/redis/breaker.ts`, ADR 0017) and the LLM port
 * (`lib/llm`, ADR 0033); thresholds, window and event names are the caller's.
 *
 * closed → (threshold consecutive failures) → open → (openMs elapsed) → half_open: exactly one caller is admitted;
 * its success closes the breaker, its failure reopens it. A half-open probe that never reports is replaced after
 * another `openMs`, so the breaker can never stay half-open forever.
 */
export class CircuitBreaker {
    private current: BreakerState = "closed";
    private consecutiveFailures = 0;
    private openedAt = 0;
    private probeStartedAt = 0;
    private readonly now: () => number;

    constructor(private readonly options: CircuitBreakerOptions) {
        this.now = options.now ?? Date.now;
    }

    get state(): BreakerState {
        return this.current;
    }

    /** Read-only form of `canAttempt()`: never changes state, so a pre-check never uses up the half-open probe. */
    isAvailable(): boolean {
        switch (this.current) {
            case "closed":
                return true;
            case "open":
                return this.now() - this.openedAt >= this.options.openMs;
            case "half_open":
                return this.now() - this.probeStartedAt >= this.options.openMs;
        }
    }

    /** Whether a call may go out now; in the open and half-open states a `true` answer takes the probe. */
    canAttempt(): boolean {
        if (!this.isAvailable()) return false;
        if (this.current !== "closed") {
            this.current = "half_open";
            this.probeStartedAt = this.now();
        }
        return true;
    }

    /**
     * `canAttempt()` for a caller that may still decide not to call: `undefined` when refused, else a function that hands an
     * unused half-open probe back, so the next caller can take it at once. Never call it after the outcome was recorded.
     */
    tryReserve(): (() => void) | undefined {
        if (!this.canAttempt()) return undefined;
        if (this.current === "closed") return () => undefined;
        const probe = this.probeStartedAt;
        return () => {
            // `openedAt` is unchanged, so the cooldown has still elapsed. A newer probe is left alone.
            if (this.current === "half_open" && this.probeStartedAt === probe) this.current = "open";
        };
    }

    recordSuccess(): void {
        this.consecutiveFailures = 0;
        if (this.current !== "closed") {
            this.current = "closed";
            logger.info(this.options.closedEvent);
        }
    }

    recordFailure(): void {
        this.consecutiveFailures += 1;
        if (this.current === "half_open" || (this.current === "closed" && this.consecutiveFailures >= this.options.failureThreshold)) {
            this.current = "open";
            this.openedAt = this.now();
            logger.warn(this.options.openedEvent, { consecutiveFailures: this.consecutiveFailures });
            logger.metric(this.options.openedEvent, 1);
        }
    }
}
