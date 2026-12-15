import { isIP } from "node:net";
import { z } from "zod";
import type { Env, EnvSource, MigrationEnv } from "./types";

/** Thrown when the environment is invalid. Carries KEYS ONLY — never values (CLAUDE.md → Security rules). */
export class InvalidEnvError extends Error {
    constructor(readonly keys: string[]) {
        super(`Invalid environment configuration: ${keys.join(", ")}`);
        this.name = "InvalidEnvError";
    }
}

/** TTL of the availability name index and its build stamp (ADR 0025). Owned here so the env bound below and `availability/constants.ts` share one value. */
export const NAME_INDEX_TTL_SECONDS = 900;
/** Spare seconds the rebuild cadence must leave before the name index expires (one slow sweep tick). */
const NAME_INDEX_REBUILD_MARGIN_SECONDS = 60;

const port = z.coerce.number().int().min(1).max(65535);
const positiveSeconds = z.coerce.number().int().min(1).max(86400);
const strictBoolean = z.enum(["true", "false"]).transform((value) => value === "true");

const urlWithScheme = (schemes: string[], label: string) =>
    z
        .string()
        .min(1)
        .refine(
            (value) => {
                try {
                    return schemes.includes(new URL(value).protocol);
                } catch {
                    return false;
                }
            },
            { message: `must be a ${label} URL` },
        );

/**
 * Session settings Care sets per pool (spec §3.4.1 / §3.4.8). pg merges the connection string OVER the explicit
 * config, so one of these in `DATABASE_URL` would silently replace `TimeZone=UTC`, a timeout, or the pool's name.
 */
const CARE_OWNED_PG_PARAMS = ["options", "statement_timeout", "query_timeout", "application_name"] as const;

const databaseUrl = urlWithScheme(["postgres:", "postgresql:"], "postgres").refine(
    (value) => {
        let params: URLSearchParams;
        try {
            params = new URL(value).searchParams;
        } catch {
            return true; // already reported by the scheme refine
        }
        return CARE_OWNED_PG_PARAMS.every((name) => !params.has(name));
    },
    { message: `must not set ${CARE_OWNED_PG_PARAMS.join(", ")} — Care sets them per pool` },
);

/** The decoded user name of a postgres URL, or `undefined` when the URL cannot be parsed. */
function databaseUser(value: string): string | undefined {
    try {
        return decodeURIComponent(new URL(value).username);
    } catch {
        return undefined;
    }
}

/** An IPv4 or IPv6 literal — never a host name (the internal listener must bind exactly where configured). */
const ipv4Or6 = z.string().refine((value) => isIP(value) !== 0, {
    message: "must be an IPv4 or IPv6 address",
});

const corsOrigins = z
    .string()
    .default("")
    .transform((value, ctx) => {
        const origins: string[] = [];
        for (const entry of value.split(",").map((part) => part.trim())) {
            if (entry.length === 0) {
                continue;
            }
            let origin: string | null = null;
            try {
                origin = new URL(entry).origin;
            } catch {
                origin = null;
            }
            if (origin === null || origin !== entry) {
                ctx.addIssue({
                    code: "custom",
                    message: "must be a comma-separated list of origins (scheme://host[:port], no path)",
                });
                continue;
            }
            origins.push(origin);
        }
        return origins;
    });

export const envSchema = z
    .object({
        NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
        PORT: port.default(3001),
        INTERNAL_PORT: port.default(3101),
        INTERNAL_HOST: ipv4Or6.default("127.0.0.1"),
        TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
        /** The app login (`care_app`, member of `vcare_app`) for `care-api` and `care-worker` (ADR 0018). */
        DATABASE_URL: databaseUrl,
        /** The owner credential: only `care-migrate` and the integration-test setup need it (ADR 0018). */
        MIGRATION_DATABASE_URL: databaseUrl.optional(),
        DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(20),
        REDIS_URL: urlWithScheme(["redis:", "rediss:"], "redis"),
        /** No default: a wrong default would answer 401 to every request silently (access spec §3.10). */
        IDENTITY_JWKS_URL: urlWithScheme(["http:", "https:"], "http(s)"),
        IDENTITY_INTERNAL_URL: urlWithScheme(["http:", "https:"], "http(s)"),
        SERVICE_CLIENT_ID: z.string().min(1),
        SERVICE_CLIENT_SECRET: z.string().min(1),
        STORAGE_BUCKET: z.string().min(1),
        STORAGE_REGION: z.string().min(1),
        STORAGE_ENDPOINT: urlWithScheme(["http:", "https:"], "http(s)").optional(),
        STORAGE_ACCESS_KEY_ID: z.string().min(1).optional(),
        STORAGE_SECRET_ACCESS_KEY: z.string().min(1).optional(),
        STORAGE_FORCE_PATH_STYLE: strictBoolean.default(false),
        UPLOAD_POLICY_TTL_SECONDS: positiveSeconds.default(300),
        UPLOAD_INTENT_TTL_SECONDS: positiveSeconds.default(900),
        DOWNLOAD_URL_TTL_SECONDS: positiveSeconds.default(60),
        IDENTITY_SYNC_POLL_SECONDS: positiveSeconds.default(10),
        IDENTITY_SYNC_RETRY_CAP_SECONDS: positiveSeconds.default(60),
        IDENTITY_SYNC_ALERT_AFTER_SECONDS: positiveSeconds.default(900),
        UPLOAD_INTENT_PURGE_SECONDS: positiveSeconds.default(300),
        /** Notification delivery (ADR 0011): outbox poll, claim batch, attempts before `dead`, sent-row retention, purge and reminder-scan cadence. */
        OUTBOX_POLL_SECONDS: positiveSeconds.default(5),
        /** Max 59: a batch of sequential sends (5 s timeout each) plus 2 s for the contacts call must stay below the 300 s claim lease (spec N-D3, `OUTBOX_LEASE_SECONDS`). */
        OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(59).default(20),
        OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(8),
        OUTBOX_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
        OUTBOX_PURGE_SECONDS: positiveSeconds.default(3600),
        REMINDER_SCAN_SECONDS: positiveSeconds.default(60),
        /** Furthest bookable start, in days from now (Domain rule 3). */
        BOOKING_HORIZON_DAYS: z.coerce.number().int().min(1).max(365).default(60),
        SLOT_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(60).default(60),
        /** Availability worker (ADR 0024): full rank-index sweep cadence, name-index rebuild cadence (used from slice 3; refresh + sweep interval + 60 s must stay below the 900 s name-index TTL, see the superRefine), and doctors computed inline per search request when the index misses. */
        AVAILABILITY_SWEEP_INTERVAL_SECONDS: positiveSeconds.default(120),
        AVAILABILITY_NAME_REFRESH_SECONDS: positiveSeconds.default(300),
        AVAILABILITY_INLINE_MISS_CAP: z.coerce.number().int().min(0).max(100).default(20),
        /** A patient may not cancel or reschedule within this many minutes of the start (Domain rule 10). */
        CANCELLATION_POLICY_MINUTES: z.coerce.number().int().min(0).max(10080).default(120),
        /** Session window and no-show grace (Domain rules 11 and 12): minutes before the start the room opens, after the end it stays open, and after the start before a no-show may be marked. */
        NO_SHOW_GRACE_MINUTES: z.coerce.number().int().min(0).max(1440).default(10),
        WAITING_ROOM_OPEN_MINUTES: z.coerce.number().int().min(0).max(240).default(10),
        SESSION_OVERRUN_MINUTES: z.coerce.number().int().min(0).max(240).default(15),
        /** Video room provider behind `lib/video`: no default (a wrong provider must fail the boot), and the key is a secret. */
        VIDEO_PROVIDER: z.enum(["fake", "livekit"]),
        VIDEO_PROVIDER_KEY: z.string().min(32),
        VIDEO_PROVIDER_KEY_ID: z.string().min(1).max(128).optional(),
        VIDEO_PROVIDER_URL: urlWithScheme(["ws:", "wss:"], "ws(s)").optional(),
        VIDEO_PROVIDER_API_URL: urlWithScheme(["http:", "https:"], "http(s)").optional(),
        VIDEO_JOIN_TOKEN_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
        /** Notification email (ADR 0030): `log` is the local default; the Resend key is a secret and has no default. */
        EMAIL_PROVIDER: z.enum(["log", "resend"]).default("log"),
        EMAIL_PROVIDER_API_KEY: z.string().min(1).optional(),
        EMAIL_PROVIDER_FROM: z.email().optional(),
        EMAIL_PROVIDER_BASE_URL: urlWithScheme(["http:", "https:"], "http(s)").default("https://api.resend.com"),
        /** LLM features (ADR 0033, ADR 0035). `off` (default) is the kill switch: no text leaves Care. `fake` is refused in production. */
        AI_PROVIDER: z.enum(["off", "fake", "openai"]).default("off"),
        /** SECRET (project-scoped key): required for `openai`, never logged, no default. */
        OPENAI_API_KEY: z.string().min(1).optional(),
        OPENAI_MODEL: z.string().min(1).max(128).optional(),
        /** Input plus output tokens per UTC day across all AI features. */
        AI_DAILY_TOKEN_BUDGET: z.coerce.number().int().min(0).default(2_000_000),
        AI_TRIAGE_GLOBAL_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(60),
        /** Must be unset: the OpenAI SDK would read them and send clinical text elsewhere or with extra headers. */
        OPENAI_BASE_URL: z.string().optional(),
        OPENAI_CUSTOM_HEADERS: z.string().optional(),
        AUDIT_PARTITION_MONTHS_AHEAD: z.coerce.number().int().min(1).max(12).default(2),
        /** Audit partitions older than this many months are detached, never dropped (ADR 0036). The database function refuses under 72 too. */
        AUDIT_RETENTION_MONTHS: z.coerce.number().int().min(72).max(1200).default(72),
        CORS_ORIGINS: corsOrigins,
        LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
        RATE_LIMIT_FALLBACK_DIVISOR: z.coerce.number().int().min(1).default(2),
        SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
        WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(1000),
        ALLOWED_CURRENCIES: z.string().default("EGP").transform((value, ctx) => {
            const currencies = value.split(",");
            if (currencies.length === 0 || currencies.some((item) => !/^[A-Z]{3}$/.test(item)) || new Set(currencies).size !== currencies.length) {
                ctx.addIssue({ code: "custom", message: "must be unique comma-separated uppercase three-letter currency codes" });
            }
            return currencies;
        }),
    })
    .superRefine((value, ctx) => {
        if ((value.STORAGE_ACCESS_KEY_ID === undefined) !== (value.STORAGE_SECRET_ACCESS_KEY === undefined)) {
            for (const key of ["STORAGE_ACCESS_KEY_ID", "STORAGE_SECRET_ACCESS_KEY"] as const) {
                ctx.addIssue({ code: "custom", path: [key], message: "storage credentials must be supplied together" });
            }
        }
        if (value.NODE_ENV !== "production" && (value.STORAGE_ACCESS_KEY_ID === undefined || value.STORAGE_SECRET_ACCESS_KEY === undefined)) {
            for (const key of ["STORAGE_ACCESS_KEY_ID", "STORAGE_SECRET_ACCESS_KEY"] as const) {
                ctx.addIssue({ code: "custom", path: [key], message: "required for local and test storage" });
            }
        }
        if (value.NODE_ENV !== "production" && value.STORAGE_ENDPOINT === undefined) {
            ctx.addIssue({ code: "custom", path: ["STORAGE_ENDPOINT"], message: "required for local and test storage" });
        }
        if (value.NODE_ENV !== "test") {
            for (const [key, expected] of [["UPLOAD_POLICY_TTL_SECONDS", 300], ["UPLOAD_INTENT_TTL_SECONDS", 900], ["DOWNLOAD_URL_TTL_SECONDS", 60]] as const) {
                if (value[key] !== expected) ctx.addIssue({ code: "custom", path: [key], message: "security TTL is fixed outside tests" });
            }
        }
        // A rebuild is due NAME_REFRESH after the last one but only runs on a sweep tick, so the worst gap is refresh + sweep interval;
        // it must stay below the index TTL or the name filter goes headline-only between builds.
        if (value.AVAILABILITY_NAME_REFRESH_SECONDS + value.AVAILABILITY_SWEEP_INTERVAL_SECONDS + NAME_INDEX_REBUILD_MARGIN_SECONDS >= NAME_INDEX_TTL_SECONDS) {
            for (const key of ["AVAILABILITY_NAME_REFRESH_SECONDS", "AVAILABILITY_SWEEP_INTERVAL_SECONDS"] as const) {
                ctx.addIssue({ code: "custom", path: [key], message: `name refresh + sweep interval + ${NAME_INDEX_REBUILD_MARGIN_SECONDS} s must be below the ${NAME_INDEX_TTL_SECONDS} s name-index TTL` });
            }
        }
        if (value.INTERNAL_PORT === value.PORT) {
            ctx.addIssue({
                code: "custom",
                path: ["INTERNAL_PORT"],
                message: "must differ from PORT",
            });
        }
        if (value.MIGRATION_DATABASE_URL !== undefined) {
            const owner = databaseUser(value.MIGRATION_DATABASE_URL);
            if (owner !== undefined && owner === databaseUser(value.DATABASE_URL)) {
                ctx.addIssue({
                    code: "custom",
                    path: ["MIGRATION_DATABASE_URL"],
                    message: "must use a different role than DATABASE_URL",
                });
            }
        }
        if (value.VIDEO_PROVIDER === "livekit") {
            for (const key of ["VIDEO_PROVIDER_KEY_ID", "VIDEO_PROVIDER_URL"] as const) {
                if (value[key] === undefined) ctx.addIssue({ code: "custom", path: [key], message: "required when VIDEO_PROVIDER is livekit" });
            }
            if (value.NODE_ENV === "production") {
                if (value.VIDEO_PROVIDER_URL !== undefined && !value.VIDEO_PROVIDER_URL.startsWith("wss://")) {
                    ctx.addIssue({ code: "custom", path: ["VIDEO_PROVIDER_URL"], message: "must be wss when NODE_ENV is production" });
                }
                if (value.VIDEO_PROVIDER_API_URL !== undefined && !value.VIDEO_PROVIDER_API_URL.startsWith("https://")) {
                    ctx.addIssue({ code: "custom", path: ["VIDEO_PROVIDER_API_URL"], message: "must be https when NODE_ENV is production" });
                }
            }
        }
        if (value.EMAIL_PROVIDER === "resend") {
            for (const key of ["EMAIL_PROVIDER_API_KEY", "EMAIL_PROVIDER_FROM"] as const) {
                if (value[key] === undefined) ctx.addIssue({ code: "custom", path: [key], message: "required when EMAIL_PROVIDER is resend" });
            }
        }
        if (value.NODE_ENV === "production") {
            if (value.EMAIL_PROVIDER === "log") {
                ctx.addIssue({ code: "custom", path: ["EMAIL_PROVIDER"], message: "log is not allowed when NODE_ENV is production" });
            }
            if (!value.EMAIL_PROVIDER_BASE_URL.startsWith("https://")) {
                ctx.addIssue({ code: "custom", path: ["EMAIL_PROVIDER_BASE_URL"], message: "must be https when NODE_ENV is production" });
            }
        }
        if (value.AI_PROVIDER === "openai") {
            for (const key of ["OPENAI_API_KEY", "OPENAI_MODEL"] as const) {
                if (value[key] === undefined) ctx.addIssue({ code: "custom", path: [key], message: "required when AI_PROVIDER is openai" });
            }
        }
        if (value.AI_PROVIDER === "fake" && value.NODE_ENV === "production") {
            ctx.addIssue({ code: "custom", path: ["AI_PROVIDER"], message: "fake is not allowed when NODE_ENV is production" });
        }
        for (const key of ["OPENAI_BASE_URL", "OPENAI_CUSTOM_HEADERS"] as const) {
            if (value[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: "must be unset" });
        }
        if (value.NODE_ENV === "production" && value.LOG_LEVEL === "debug") {
            ctx.addIssue({
                code: "custom",
                path: ["LOG_LEVEL"],
                message: "debug is not allowed when NODE_ENV is production",
            });
        }
    });

/** Empty strings are treated as unset, so `FOO=` falls back to the default (or fails as missing). */
function withoutEmptyValues(source: EnvSource): EnvSource {
    const cleaned: EnvSource = {};
    for (const [key, value] of Object.entries(source)) {
        if (value !== undefined && (value !== "" || key === "ALLOWED_CURRENCIES")) {
            cleaned[key] = value;
        }
    }
    return cleaned;
}

export function parseEnv(source: EnvSource): Env {
    const result = envSchema.safeParse(withoutEmptyValues(source));
    if (!result.success) {
        const keys = [
            ...new Set(result.error.issues.map((issue) => (issue.path.length > 0 ? issue.path.join(".") : "ENV"))),
        ].sort();
        throw new InvalidEnvError(keys);
    }
    const env: Env = result.data;
    return env;
}

/** `env` narrowed to a migration environment, or throws naming `MIGRATION_DATABASE_URL` (never its value). */
export function parseMigrationEnv(env: Env): MigrationEnv {
    const url = env.MIGRATION_DATABASE_URL;
    if (url === undefined) {
        throw new InvalidEnvError(["MIGRATION_DATABASE_URL"]);
    }
    return { ...env, MIGRATION_DATABASE_URL: url };
}

/** ONE JSON line naming the offending keys (never their values), then exit 1. */
function exitInvalid(error: InvalidEnvError): never {
    process.stderr.write(
        `${JSON.stringify({
            level: "error",
            message: "invalid_environment",
            timestamp: new Date().toISOString(),
            service: "care-service",
            keys: error.keys,
        })}
`,
    );
    process.exit(1);
}

let cached: Env | undefined;
let cachedMigration: MigrationEnv | undefined;

/**
 * Memoized process environment. On invalid env it writes ONE JSON line naming the offending keys
 * (never their values) and exits 1 — the process must not start half-configured.
 */
export function getEnv(): Env {
    if (cached !== undefined) {
        return cached;
    }
    try {
        cached = parseEnv(process.env);
        return cached;
    } catch (error) {
        if (error instanceof InvalidEnvError) {
            exitInvalid(error);
        }
        throw error;
    }
}

/**
 * Memoized environment of `care-migrate`: `getEnv()` plus a required `MIGRATION_DATABASE_URL` (the owner
 * credential). `care-api` and `care-worker` never call it, so they never need the owner secret (ADR 0018).
 */
export function getMigrationEnv(): MigrationEnv {
    if (cachedMigration !== undefined) {
        return cachedMigration;
    }
    try {
        cachedMigration = parseMigrationEnv(getEnv());
        return cachedMigration;
    } catch (error) {
        if (error instanceof InvalidEnvError) {
            exitInvalid(error);
        }
        throw error;
    }
}
