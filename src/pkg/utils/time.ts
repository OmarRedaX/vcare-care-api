import { DateTime } from "luxon";
import type { DurationUnit } from "./types";

const UNIT_MS: Record<DurationUnit, number> = {
    ms: 1,
    s: 1_000,
    min: 60_000,
    h: 3_600_000,
    d: 86_400_000,
};

/** Pure duration maths — no clock, no Date arithmetic. Schedule maths lives in `pkg/slots` with luxon. */
export function toMs(value: number, unit: DurationUnit): number {
    if (!Number.isFinite(value) || value < 0) {
        throw new RangeError("Duration must be a finite, non-negative number");
    }
    return value * UNIT_MS[unit];
}

export function toSeconds(value: number, unit: DurationUnit): number {
    return Math.floor(toMs(value, unit) / 1_000);
}

/** An instant rendered as ISO-8601 with the offset of an IANA `timezone` (seconds precision, no milliseconds). Throws `RangeError` for an invalid zone or instant. */
export function toIsoInZone(instantMs: number, timezone: string): string {
    const iso = DateTime.fromMillis(instantMs, { zone: timezone }).toISO({ suppressMilliseconds: true });
    if (iso === null) {
        throw new RangeError("Invalid instant or timezone");
    }
    return iso;
}

/** Completed calendar years from a `YYYY-MM-DD` date to an instant, both read in `timezone`; `null` when invalid or negative. */
export function wholeYearsBetween(date: string, instantMs: number, timezone: string): number | null {
    const from = DateTime.fromISO(date, { zone: timezone });
    const to = DateTime.fromMillis(instantMs, { zone: timezone });
    if (!from.isValid || !to.isValid) return null;
    const years = Math.floor(to.diff(from, "years").years);
    return years >= 0 ? years : null;
}

/** The instant that many calendar days or years before `instantMs`, counted in UTC (retention cutoffs; 29 February falls back to the 28th). */
export function utcInstantBefore(instantMs: number, amount: { days?: number; years?: number }): number {
    return DateTime.fromMillis(instantMs, { zone: "utc" }).minus(amount).toMillis();
}

/** Milliseconds from an instant to the next UTC midnight (the daily counters are per UTC day). */
export function msUntilNextUtcDay(instantMs: number): number {
    return DateTime.fromMillis(instantMs, { zone: "utc" }).plus({ days: 1 }).startOf("day").toMillis() - instantMs;
}
