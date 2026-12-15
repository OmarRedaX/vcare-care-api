import type Redis from "ioredis";
import { CircuitBreaker } from "../async/circuit-breaker";
import type { RedisBreakerOptions } from "./types";

/** Consecutive command failures that open the breaker (fix #10; constants, not env). */
export const REDIS_BREAKER_FAILURE_THRESHOLD = 3;
/** How long an open breaker keeps Redis out of the request path before admitting one probe. */
export const REDIS_BREAKER_OPEN_MS = 5_000;

/**
 * Circuit breaker for a Redis that stalls while `status === "ready"` (fix #10). Without it every idempotency and
 * rate-limit command would wait the full 500 ms `commandTimeout`; with it the worst case is `threshold × 500 ms` per
 * `openMs` window per process. The readiness `PING` probe does not feed it. The state machine is
 * `lib/async/circuit-breaker.ts`.
 */
export class RedisBreaker extends CircuitBreaker {
    constructor(options?: RedisBreakerOptions) {
        super({
            failureThreshold: options?.failureThreshold ?? REDIS_BREAKER_FAILURE_THRESHOLD,
            openMs: options?.openMs ?? REDIS_BREAKER_OPEN_MS,
            openedEvent: "redis_breaker_open",
            closedEvent: "redis_breaker_closed",
            now: options?.now,
        });
    }
}

const breakers = new WeakMap<Redis, RedisBreaker>();

/** One breaker per client. */
export function breakerFor(client: Redis): RedisBreaker {
    let breaker = breakers.get(client);
    if (breaker === undefined) {
        breaker = new RedisBreaker();
        breakers.set(client, breaker);
    }
    return breaker;
}
