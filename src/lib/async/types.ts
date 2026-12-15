/** In-process de-duplication of concurrent work per key (see `createSingleFlight`). */
export interface SingleFlight<K, V> {
    /** The in-flight promise for `key` if one exists, otherwise the result of `start()` (registered until it settles). */
    run(key: K, start: () => Promise<V>): Promise<V>;
    /** Registers an already started promise for `key` unless one is in flight; returns the one that wins. Removed when it settles. */
    adopt(key: K, work: Promise<V>): Promise<V>;
    /** Keys currently in flight. */
    size(): number;
}

export type BreakerState = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
    /** Consecutive failures that open the breaker. */
    failureThreshold: number;
    /** Open period before one half-open probe is admitted. */
    openMs: number;
    /** Warn line and metric name on opening (snake_case). */
    openedEvent: string;
    /** Info line on closing. */
    closedEvent: string;
    now?: () => number;
}
