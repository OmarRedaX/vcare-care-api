import { CircuitBreaker } from "../async/circuit-breaker";
import { Semaphore } from "../async/semaphore";
import { LLM_BREAKER_FAILURE_THRESHOLD, LLM_BREAKER_OPEN_MS, LLM_MAX_IN_FLIGHT } from "./constants";
import type { GuardedLlmPortOptions, LlmAdapter, LlmFailureCode, LlmPort, LlmRequest, LlmReservation, LlmResult } from "./types";

const TRANSPORT_FAILURES: ReadonlySet<LlmFailureCode> = new Set(["timeout", "connection", "rate_limited", "provider_error", "auth", "bad_request"]);
/** The provider answered: the transport works even though the output is unusable. */
const OUTPUT_FAILURES: ReadonlySet<LlmFailureCode> = new Set(["refusal", "truncated", "content_filter", "incomplete", "invalid_output"]);

/**
 * Per-process concurrency cap (no queue) and circuit breaker around any adapter (spec 3.7). `aborted`, `disabled` and `busy`
 * count as nothing for the breaker.
 */
export class GuardedLlmPort implements LlmPort {
    private readonly slots: Semaphore;
    private readonly breaker: CircuitBreaker;

    constructor(private readonly inner: LlmAdapter, options: GuardedLlmPortOptions = {}) {
        this.slots = new Semaphore(options.maxInFlight ?? LLM_MAX_IN_FLIGHT);
        this.breaker = new CircuitBreaker({
            failureThreshold: options.failureThreshold ?? LLM_BREAKER_FAILURE_THRESHOLD,
            openMs: options.openMs ?? LLM_BREAKER_OPEN_MS,
            openedEvent: "ai_circuit_open",
            closedEvent: "ai_circuit_closed",
            now: options.now,
        });
    }

    canAttempt(): boolean {
        return this.inner.canAttempt() && this.slots.available && this.breaker.isAvailable();
    }

    reserve(): LlmReservation | undefined {
        if (!this.inner.canAttempt()) return undefined;
        // The slot is taken first, so a full port never uses up the half-open probe.
        const releaseSlot = this.slots.tryAcquire();
        if (releaseSlot === undefined) return undefined;
        const releaseProbe = this.breaker.tryReserve();
        if (releaseProbe === undefined) {
            releaseSlot();
            return undefined;
        }
        let spent = false;
        return {
            generateStructured: async (request: LlmRequest): Promise<LlmResult> => {
                if (spent) throw new Error("llm_reservation_spent");
                spent = true;
                return this.send(request, releaseSlot);
            },
            release: (): void => {
                if (spent) return;
                spent = true;
                releaseProbe();
                releaseSlot();
            },
        };
    }

    async generateStructured(request: LlmRequest): Promise<LlmResult> {
        const refused = (code: LlmFailureCode): LlmResult => ({ ok: false, code, model: null, usage: null });
        const releaseSlot = this.slots.tryAcquire();
        if (releaseSlot === undefined) return refused("busy");
        if (!this.breaker.canAttempt()) {
            releaseSlot();
            return refused("circuit_open");
        }
        return this.send(request, releaseSlot);
    }

    /** One call that holds its slot already; its outcome feeds the breaker. */
    private async send(request: LlmRequest, releaseSlot: () => void): Promise<LlmResult> {
        try {
            const result = await this.inner.generateStructured(request);
            if (result.ok || OUTPUT_FAILURES.has(result.code)) this.breaker.recordSuccess();
            else if (TRANSPORT_FAILURES.has(result.code)) this.breaker.recordFailure();
            return result;
        } finally {
            releaseSlot();
        }
    }
}
