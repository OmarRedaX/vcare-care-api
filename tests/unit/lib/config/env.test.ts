import { InvalidEnvError, envSchema, parseEnv as parseEnvRaw, parseMigrationEnv } from "../../../../src/lib/config/env";
import type * as EnvModule from "../../../../src/lib/config/env";
import type { EnvSource } from "../../../../src/lib/config/types";

const SECRET_DB = "postgres://synthetic-user:synthetic-pass-9931@localhost:5434/care_test";
const SECRET_REDIS = "redis://:synthetic-redis-pass-4417@localhost:6381/0";
const JWKS_URL = "http://127.0.0.1:1/.well-known/jwks.json";
const newRequired = { IDENTITY_INTERNAL_URL: "http://localhost:3100", SERVICE_CLIENT_ID: "synthetic-care",
    SERVICE_CLIENT_SECRET: "synthetic-secret", STORAGE_BUCKET: "care-test", STORAGE_REGION: "us-east-1",
    STORAGE_ENDPOINT: "http://localhost:9003", STORAGE_ACCESS_KEY_ID: "synthetic-access", STORAGE_SECRET_ACCESS_KEY: "synthetic-storage-secret",
    VIDEO_PROVIDER: "fake", VIDEO_PROVIDER_KEY: "synthetic-video-provider-key-0123456789abcdef" };
const resendEmail = { EMAIL_PROVIDER: "resend", EMAIL_PROVIDER_API_KEY: "synthetic-resend-key-0001", EMAIL_PROVIDER_FROM: "care@example.test" };
const parseEnv = (source: EnvSource) => parseEnvRaw({ ...newRequired, ...source });

const secretsOnly = (): EnvSource => ({ DATABASE_URL: SECRET_DB, REDIS_URL: SECRET_REDIS, IDENTITY_JWKS_URL: JWKS_URL });

function captureInvalid(source: EnvSource): InvalidEnvError {
    try {
        parseEnv(source);
    } catch (error) {
        if (error instanceof InvalidEnvError) {
            return error;
        }
        throw error;
    }
    throw new Error("expected parseEnv to throw InvalidEnvError");
}

describe("lib/config/env parseEnv", () => {
    it("should apply defaults when only the secrets are set (F2)", () => {
        expect(parseEnv(secretsOnly())).toEqual({
            NODE_ENV: "development",
            PORT: 3001,
            INTERNAL_PORT: 3101,
            INTERNAL_HOST: "127.0.0.1",
            TRUST_PROXY_HOPS: 0,
            DATABASE_URL: SECRET_DB,
            DATABASE_POOL_MAX: 20,
            REDIS_URL: SECRET_REDIS,
            IDENTITY_JWKS_URL: JWKS_URL,
            ...newRequired,
            STORAGE_FORCE_PATH_STYLE: false,
            UPLOAD_POLICY_TTL_SECONDS: 300,
            UPLOAD_INTENT_TTL_SECONDS: 900,
            DOWNLOAD_URL_TTL_SECONDS: 60,
            IDENTITY_SYNC_POLL_SECONDS: 10,
            IDENTITY_SYNC_RETRY_CAP_SECONDS: 60,
            IDENTITY_SYNC_ALERT_AFTER_SECONDS: 900,
            UPLOAD_INTENT_PURGE_SECONDS: 300,
            OUTBOX_POLL_SECONDS: 5,
            OUTBOX_BATCH_SIZE: 20,
            OUTBOX_MAX_ATTEMPTS: 8,
            OUTBOX_RETENTION_DAYS: 30,
            OUTBOX_PURGE_SECONDS: 3600,
            REMINDER_SCAN_SECONDS: 60,
            BOOKING_HORIZON_DAYS: 60,
            SLOT_CACHE_TTL_SECONDS: 60,
            AVAILABILITY_SWEEP_INTERVAL_SECONDS: 120,
            AVAILABILITY_NAME_REFRESH_SECONDS: 300,
            AVAILABILITY_INLINE_MISS_CAP: 20,
            CANCELLATION_POLICY_MINUTES: 120,
            NO_SHOW_GRACE_MINUTES: 10,
            WAITING_ROOM_OPEN_MINUTES: 10,
            SESSION_OVERRUN_MINUTES: 15,
            VIDEO_JOIN_TOKEN_TTL_SECONDS: 300,
            EMAIL_PROVIDER: "log",
            EMAIL_PROVIDER_BASE_URL: "https://api.resend.com",
            AI_PROVIDER: "off",
            AI_DAILY_TOKEN_BUDGET: 2_000_000,
            AI_TRIAGE_GLOBAL_PER_MINUTE: 60,
            AUDIT_PARTITION_MONTHS_AHEAD: 2,
            AUDIT_RETENTION_MONTHS: 72,
            CORS_ORIGINS: [],
            LOG_LEVEL: "info",
            RATE_LIMIT_FALLBACK_DIVISOR: 2,
            SHUTDOWN_TIMEOUT_MS: 10000,
            WORKER_POLL_INTERVAL_MS: 1000,
            ALLOWED_CURRENCIES: ["EGP"],
        });
    });

    it("should throw InvalidEnvError naming DATABASE_URL when it is missing (F1)", () => {
        const error = captureInvalid({ REDIS_URL: SECRET_REDIS, IDENTITY_JWKS_URL: JWKS_URL });
        expect(error.keys).toEqual(["DATABASE_URL"]);
    });

    it("should throw naming REDIS_URL when it is missing (F2: no default on secrets)", () => {
        expect(captureInvalid({ DATABASE_URL: SECRET_DB, IDENTITY_JWKS_URL: JWKS_URL }).keys).toEqual(["REDIS_URL"]);
    });

    it("should bound the availability slot cache TTL to 1..60 seconds", () => {
        expect(parseEnv({ ...secretsOnly(), SLOT_CACHE_TTL_SECONDS: "1" }).SLOT_CACHE_TTL_SECONDS).toBe(1);
        expect(captureInvalid({ ...secretsOnly(), SLOT_CACHE_TTL_SECONDS: "0" }).keys).toEqual(["SLOT_CACHE_TTL_SECONDS"]);
        expect(captureInvalid({ ...secretsOnly(), SLOT_CACHE_TTL_SECONDS: "61" }).keys).toEqual(["SLOT_CACHE_TTL_SECONDS"]);
    });

    it("should default and bound the availability sweep, name refresh and inline miss cap variables", () => {
        expect(parseEnv({ ...secretsOnly(), AVAILABILITY_SWEEP_INTERVAL_SECONDS: "30", AVAILABILITY_NAME_REFRESH_SECONDS: "600", AVAILABILITY_INLINE_MISS_CAP: "0" })).toMatchObject({
            AVAILABILITY_SWEEP_INTERVAL_SECONDS: 30, AVAILABILITY_NAME_REFRESH_SECONDS: 600, AVAILABILITY_INLINE_MISS_CAP: 0 });
        expect(parseEnv({ ...secretsOnly(), AVAILABILITY_INLINE_MISS_CAP: "100" }).AVAILABILITY_INLINE_MISS_CAP).toBe(100);
        expect(captureInvalid({ ...secretsOnly(), AVAILABILITY_INLINE_MISS_CAP: "101" }).keys).toEqual(["AVAILABILITY_INLINE_MISS_CAP"]);
        expect(captureInvalid({ ...secretsOnly(), AVAILABILITY_INLINE_MISS_CAP: "-1" }).keys).toEqual(["AVAILABILITY_INLINE_MISS_CAP"]);
        expect(captureInvalid({ ...secretsOnly(), AVAILABILITY_SWEEP_INTERVAL_SECONDS: "0" }).keys).toEqual(["AVAILABILITY_SWEEP_INTERVAL_SECONDS"]);
        expect(captureInvalid({ ...secretsOnly(), AVAILABILITY_NAME_REFRESH_SECONDS: "86401" }).keys).toContain("AVAILABILITY_NAME_REFRESH_SECONDS");
    });

    it("should accept a name refresh plus sweep interval plus 60 s margin below the 900 s name-index TTL", () => {
        expect(parseEnv({ ...secretsOnly(), AVAILABILITY_NAME_REFRESH_SECONDS: "720", AVAILABILITY_SWEEP_INTERVAL_SECONDS: "119" })).toMatchObject({
            AVAILABILITY_NAME_REFRESH_SECONDS: 720, AVAILABILITY_SWEEP_INTERVAL_SECONDS: 119 });
        expect(parseEnv({ ...secretsOnly(), AVAILABILITY_NAME_REFRESH_SECONDS: "300", AVAILABILITY_SWEEP_INTERVAL_SECONDS: "539" }).AVAILABILITY_SWEEP_INTERVAL_SECONDS).toBe(539);
    });

    it("should reject a name refresh plus sweep interval plus 60 s margin that reaches the name-index TTL", () => {
        const keys = ["AVAILABILITY_NAME_REFRESH_SECONDS", "AVAILABILITY_SWEEP_INTERVAL_SECONDS"];
        expect(captureInvalid({ ...secretsOnly(), AVAILABILITY_NAME_REFRESH_SECONDS: "720", AVAILABILITY_SWEEP_INTERVAL_SECONDS: "120" }).keys).toEqual(keys);
        expect(captureInvalid({ ...secretsOnly(), AVAILABILITY_NAME_REFRESH_SECONDS: "850" }).keys).toEqual(keys);
        expect(captureInvalid({ ...secretsOnly(), AVAILABILITY_SWEEP_INTERVAL_SECONDS: "600" }).keys).toEqual(keys);
    });

    it("should never include a value in the error message when parsing fails (F1)", () => {
        const error = captureInvalid({ ...secretsOnly(), PORT: "not-a-port-synthetic-7781", REDIS_URL: "http://:synthetic-redis-pass-4417@x" });
        const rendered = `${error.message} ${JSON.stringify(error)} ${error.keys.join(",")}`;
        expect(error.keys).toEqual(["PORT", "REDIS_URL"]);
        expect(rendered).not.toContain("not-a-port-synthetic-7781");
        expect(rendered).not.toContain("synthetic-redis-pass-4417");
        expect(rendered).not.toContain("synthetic-pass-9931");
    });

    it("should reject INTERNAL_PORT when it equals PORT", () => {
        expect(captureInvalid({ ...secretsOnly(), PORT: "4000", INTERNAL_PORT: "4000" }).keys).toEqual(["INTERNAL_PORT"]);
    });

    it("should reject LOG_LEVEL debug when NODE_ENV is production", () => {
        expect(captureInvalid({ ...secretsOnly(), ...resendEmail, NODE_ENV: "production", LOG_LEVEL: "debug" }).keys).toEqual([
            "LOG_LEVEL",
        ]);
        expect(parseEnv({ ...secretsOnly(), NODE_ENV: "development", LOG_LEVEL: "debug" }).LOG_LEVEL).toBe("debug");
    });

    it("should split CORS_ORIGINS when it is comma-separated", () => {
        const env = parseEnv({ ...secretsOnly(), CORS_ORIGINS: "http://localhost:5173, https://app.example.test" });
        expect(env.CORS_ORIGINS).toEqual(["http://localhost:5173", "https://app.example.test"]);
    });

    it.each(["http://localhost:5173/path", "http://localhost:5173/", "not a url"])(
        "should reject a CORS origin when it is %p (path or not an origin)",
        (origin) => {
            expect(captureInvalid({ ...secretsOnly(), CORS_ORIGINS: origin }).keys).toEqual(["CORS_ORIGINS"]);
        },
    );

    it.each(["http://localhost:6379", "localhost:6379", "not a url"])(
        "should reject REDIS_URL when the scheme is not redis or rediss (%p)",
        (url) => {
            expect(captureInvalid({ DATABASE_URL: SECRET_DB, REDIS_URL: url, IDENTITY_JWKS_URL: JWKS_URL }).keys).toEqual(["REDIS_URL"]);
        },
    );

    it("should accept rediss and postgresql schemes when they are used", () => {
        const env = parseEnv({ DATABASE_URL: "postgresql://u:p@db/care", REDIS_URL: "rediss://cache:6380", IDENTITY_JWKS_URL: JWKS_URL });
        expect(env.DATABASE_URL).toBe("postgresql://u:p@db/care");
        expect(env.REDIS_URL).toBe("rediss://cache:6380");
    });

    it("should reject DATABASE_URL when the scheme is not postgres", () => {
        expect(captureInvalid({ DATABASE_URL: "mysql://u:p@db/care", REDIS_URL: SECRET_REDIS, IDENTITY_JWKS_URL: JWKS_URL }).keys).toEqual([
            "DATABASE_URL",
        ]);
    });

    // Review 2026-09-28 (Low): pg merges the URL over the explicit config, so these would replace `TimeZone=UTC`,
    // the timeouts, or the pool name set in lib/knex (spec §3.4.1).
    it.each([
        ["options", "options=-c%20TimeZone%3DAmerica%2FNew_York"],
        ["options (search_path only)", "options=-c%20search_path%3Dcare"],
        ["statement_timeout", "statement_timeout=0"],
        ["query_timeout", "query_timeout=0"],
        ["application_name", "sslmode=require&application_name=psql"],
    ])("should reject DATABASE_URL when its query string sets %s", (_name, query) => {
        const url = `${SECRET_DB}?${query}`;
        const error = captureInvalid({ DATABASE_URL: url, REDIS_URL: SECRET_REDIS, IDENTITY_JWKS_URL: JWKS_URL });
        expect(error.keys).toEqual(["DATABASE_URL"]);
        expect(error.message).not.toContain("synthetic-pass-9931");

        const result = envSchema.safeParse({ ...newRequired, DATABASE_URL: url, REDIS_URL: SECRET_REDIS, IDENTITY_JWKS_URL: JWKS_URL });
        expect(result.success).toBe(false);
        expect(result.error?.issues.map((issue) => issue.message)).toEqual([
            "must not set options, statement_timeout, query_timeout, application_name — Care sets them per pool",
        ]);
    });

    it("should accept DATABASE_URL when its query string carries only other parameters", () => {
        const url = `${SECRET_DB}?sslmode=require&sslrootcert=%2Fetc%2Fssl%2Frds.pem`;
        expect(parseEnv({ DATABASE_URL: url, REDIS_URL: SECRET_REDIS, IDENTITY_JWKS_URL: JWKS_URL }).DATABASE_URL).toBe(url);
    });

    it("should treat an empty string as unset when a default exists", () => {
        const env = parseEnv({ ...secretsOnly(), PORT: "", LOG_LEVEL: "", CORS_ORIGINS: "" });
        expect(env.PORT).toBe(3001);
        expect(env.LOG_LEVEL).toBe("info");
        expect(env.CORS_ORIGINS).toEqual([]);
    });

    it("should treat an empty secret as missing when it has no default", () => {
        expect(captureInvalid({ DATABASE_URL: "", REDIS_URL: SECRET_REDIS, IDENTITY_JWKS_URL: JWKS_URL }).keys).toEqual(["DATABASE_URL"]);
    });

    it.each([
        ["PORT", "0"],
        ["PORT", "65536"],
        ["TRUST_PROXY_HOPS", "6"],
        ["DATABASE_POOL_MAX", "101"],
        ["RATE_LIMIT_FALLBACK_DIVISOR", "0"],
        ["SHUTDOWN_TIMEOUT_MS", "999"],
        ["SHUTDOWN_TIMEOUT_MS", "60001"],
        ["WORKER_POLL_INTERVAL_MS", "99"],
        ["NODE_ENV", "staging"],
        ["LOG_LEVEL", "trace"],
        ["INTERNAL_HOST", "not-an-ip"],
    ])("should reject %s when it is %p", (key, value) => {
        expect(captureInvalid({ ...secretsOnly(), [key]: value }).keys).toEqual([key]);
    });

    // Regression (was known bug 3): any run of digits/dots or hex/colons used to pass, so "999.999.999.999" and "cafe"
    // failed only later at listen(). INTERNAL_HOST must now be an IPv4 or IPv6 literal (spec §3.4.1).
    it.each(["999.999.999.999", "cafe", "1.2.3", "localhost", "::g"])(
        "should reject INTERNAL_HOST when it is not a valid IP address (%p)",
        (host) => {
            expect(captureInvalid({ ...secretsOnly(), INTERNAL_HOST: host }).keys).toEqual(["INTERNAL_HOST"]);
        },
    );

    it("should accept IPv4 and IPv6 INTERNAL_HOST values when they are valid", () => {
        expect(parseEnv({ ...secretsOnly(), INTERNAL_HOST: "0.0.0.0" }).INTERNAL_HOST).toBe("0.0.0.0");
        expect(parseEnv({ ...secretsOnly(), INTERNAL_HOST: "::1" }).INTERNAL_HOST).toBe("::1");
    });

    it("should coerce numeric strings when numbers are expected", () => {
        const env = parseEnv({ ...secretsOnly(), PORT: "8080", TRUST_PROXY_HOPS: "2", SHUTDOWN_TIMEOUT_MS: "2000" });
        expect(env.PORT).toBe(8080);
        expect(env.TRUST_PROXY_HOPS).toBe(2);
        expect(env.SHUTDOWN_TIMEOUT_MS).toBe(2000);
    });
});

describe("lib/config/env getEnv", () => {
    it("should write one invalid_environment line naming keys only and exit 1 when the process env is invalid (F1)", () => {
        const saved = { ...process.env };
        const stderr = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
        const exit = jest.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
            throw new Error(`exit:${String(code)}`);
        });
        try {
            process.env.DATABASE_URL = "mysql://synthetic-user:synthetic-pass-9931@db/care";
            jest.isolateModules(() => {
                // A fresh module instance, so the memoized env of the test process is not reused.
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                const fresh = require("../../../../src/lib/config/env") as typeof EnvModule;
                expect(() => fresh.getEnv()).toThrow("exit:1");
            });
            expect(exit).toHaveBeenCalledWith(1);
            expect(stderr).toHaveBeenCalledTimes(1);
            const line = JSON.parse(String(stderr.mock.calls[0]?.[0])) as Record<string, unknown>;
            expect(line).toMatchObject({
                level: "error",
                message: "invalid_environment",
                service: "care-service",
                keys: ["DATABASE_URL"],
            });
            expect(JSON.stringify(line)).not.toContain("synthetic-pass-9931");
        } finally {
            process.env = saved;
            stderr.mockRestore();
            exit.mockRestore();
        }
    });
});

describe("lib/config/env — access variables (spec §3.10)", () => {
    const OWNER_DB = "postgres://synthetic-owner:synthetic-owner-pass-3302@localhost:5434/care_test";

    it("should require IDENTITY_JWKS_URL (no default)", () => {
        expect(captureInvalid({ DATABASE_URL: SECRET_DB, REDIS_URL: SECRET_REDIS }).keys).toEqual(["IDENTITY_JWKS_URL"]);
        expect(captureInvalid({ ...secretsOnly(), IDENTITY_JWKS_URL: "" }).keys).toEqual(["IDENTITY_JWKS_URL"]);
    });

    it.each(["ftp://identity.example.test/jwks", "file:///etc/jwks.json", "identity.example.test/jwks", "not a url"])(
        "should reject a non-http(s) IDENTITY_JWKS_URL (%p)",
        (url) => {
            expect(captureInvalid({ ...secretsOnly(), IDENTITY_JWKS_URL: url }).keys).toEqual(["IDENTITY_JWKS_URL"]);
        },
    );

    it("should accept http and https IDENTITY_JWKS_URL values", () => {
        for (const url of ["http://localhost:3000/.well-known/jwks.json", "https://identity.example.test/.well-known/jwks.json"]) {
            expect(parseEnv({ ...secretsOnly(), IDENTITY_JWKS_URL: url }).IDENTITY_JWKS_URL).toBe(url);
        }
    });

    it("should accept a missing MIGRATION_DATABASE_URL in envSchema and require it in parseMigrationEnv", () => {
        const env = parseEnv(secretsOnly());
        expect(env.MIGRATION_DATABASE_URL).toBeUndefined();
        let error: unknown;
        try {
            parseMigrationEnv(env);
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(InvalidEnvError);
        expect((error as InvalidEnvError).keys).toEqual(["MIGRATION_DATABASE_URL"]);

        const migration = parseMigrationEnv(parseEnv({ ...secretsOnly(), MIGRATION_DATABASE_URL: OWNER_DB }));
        expect(migration.MIGRATION_DATABASE_URL).toBe(OWNER_DB);
    });

    it("should reject MIGRATION_DATABASE_URL when it uses the same user as DATABASE_URL (A14)", () => {
        const sameUser = "postgres://synthetic-user:other-pass@db.example.test:5432/care";
        const error = captureInvalid({ ...secretsOnly(), MIGRATION_DATABASE_URL: sameUser });
        expect(error.keys).toEqual(["MIGRATION_DATABASE_URL"]);
        expect(error.message).not.toContain("other-pass");
        const result = envSchema.safeParse({ ...newRequired, ...secretsOnly(), MIGRATION_DATABASE_URL: sameUser });
        expect(result.error?.issues.map((issue) => issue.message)).toEqual(["must use a different role than DATABASE_URL"]);

        // URL-encoding does not hide the collision.
        const encoded = "postgres://synthetic%2Duser:x@db/care";
        expect(captureInvalid({ ...secretsOnly(), MIGRATION_DATABASE_URL: encoded }).keys).toEqual(["MIGRATION_DATABASE_URL"]);
    });

    it.each([
        ["a non-postgres scheme", "mysql://synthetic-owner:p@db/care"],
        ["options in the query string", `${OWNER_DB}?options=-c%20TimeZone%3DUTC`],
        ["application_name in the query string", `${OWNER_DB}?application_name=psql`],
    ])("should apply the same refines to MIGRATION_DATABASE_URL (%s)", (_label, url) => {
        expect(captureInvalid({ ...secretsOnly(), MIGRATION_DATABASE_URL: url }).keys).toEqual(["MIGRATION_DATABASE_URL"]);
    });

    it("should bound AUDIT_PARTITION_MONTHS_AHEAD to 1..12 and default it to 2", () => {
        expect(parseEnv(secretsOnly()).AUDIT_PARTITION_MONTHS_AHEAD).toBe(2);
        expect(parseEnv({ ...secretsOnly(), AUDIT_PARTITION_MONTHS_AHEAD: "1" }).AUDIT_PARTITION_MONTHS_AHEAD).toBe(1);
        expect(parseEnv({ ...secretsOnly(), AUDIT_PARTITION_MONTHS_AHEAD: "12" }).AUDIT_PARTITION_MONTHS_AHEAD).toBe(12);
        for (const value of ["0", "13", "1.5", "two"]) {
            expect(captureInvalid({ ...secretsOnly(), AUDIT_PARTITION_MONTHS_AHEAD: value }).keys).toEqual([
                "AUDIT_PARTITION_MONTHS_AHEAD",
            ]);
        }
    });

    it("should bound AUDIT_RETENTION_MONTHS to 72..1200 and default it to 72", () => {
        expect(parseEnv(secretsOnly()).AUDIT_RETENTION_MONTHS).toBe(72);
        expect(parseEnv({ ...secretsOnly(), AUDIT_RETENTION_MONTHS: "72" }).AUDIT_RETENTION_MONTHS).toBe(72);
        expect(parseEnv({ ...secretsOnly(), AUDIT_RETENTION_MONTHS: "1200" }).AUDIT_RETENTION_MONTHS).toBe(1200);
        for (const value of ["71", "0", "-72", "1201", "72.5", "six"]) {
            expect(captureInvalid({ ...secretsOnly(), AUDIT_RETENTION_MONTHS: value }).keys).toEqual(["AUDIT_RETENTION_MONTHS"]);
        }
    });
});

describe("verification storage and worker environment", () => {
    it("requires Identity client credentials and local storage credentials together", () => {
        expect(captureInvalid({ ...secretsOnly(), SERVICE_CLIENT_SECRET: "" }).keys).toEqual(["SERVICE_CLIENT_SECRET"]);
        expect(captureInvalid({ ...secretsOnly(), STORAGE_SECRET_ACCESS_KEY: "" }).keys).toContain("STORAGE_SECRET_ACCESS_KEY");
        expect(captureInvalid({ ...secretsOnly(), STORAGE_ENDPOINT: "" }).keys).toEqual(["STORAGE_ENDPOINT"]);
    });

    it("accepts only strict path-style booleans and bounded integer intervals", () => {
        expect(parseEnv({ ...secretsOnly(), STORAGE_FORCE_PATH_STYLE: "true" }).STORAGE_FORCE_PATH_STYLE).toBe(true);
        expect(captureInvalid({ ...secretsOnly(), STORAGE_FORCE_PATH_STYLE: "1" }).keys).toEqual(["STORAGE_FORCE_PATH_STYLE"]);
        expect(captureInvalid({ ...secretsOnly(), IDENTITY_SYNC_POLL_SECONDS: "0" }).keys).toEqual(["IDENTITY_SYNC_POLL_SECONDS"]);
        expect(captureInvalid({ ...secretsOnly(), UPLOAD_INTENT_PURGE_SECONDS: "1.5" }).keys).toEqual(["UPLOAD_INTENT_PURGE_SECONDS"]);
        expect(captureInvalid({ ...secretsOnly(), OUTBOX_BATCH_SIZE: "60" }).keys).toEqual(["OUTBOX_BATCH_SIZE"]);
        expect(parseEnv({ ...secretsOnly(), OUTBOX_BATCH_SIZE: "59" }).OUTBOX_BATCH_SIZE).toBe(59);
        expect(captureInvalid({ ...secretsOnly(), OUTBOX_MAX_ATTEMPTS: "21" }).keys).toEqual(["OUTBOX_MAX_ATTEMPTS"]);
        expect(captureInvalid({ ...secretsOnly(), OUTBOX_RETENTION_DAYS: "0" }).keys).toEqual(["OUTBOX_RETENTION_DAYS"]);
        expect(captureInvalid({ ...secretsOnly(), OUTBOX_POLL_SECONDS: "0" }).keys).toEqual(["OUTBOX_POLL_SECONDS"]);
        expect(captureInvalid({ ...secretsOnly(), OUTBOX_PURGE_SECONDS: "86401" }).keys).toEqual(["OUTBOX_PURGE_SECONDS"]);
        expect(captureInvalid({ ...secretsOnly(), REMINDER_SCAN_SECONDS: "0" }).keys).toEqual(["REMINDER_SCAN_SECONDS"]);
    });

    it("fixes security TTLs outside tests and permits task-role credentials in production", () => {
        expect(captureInvalid({ ...secretsOnly(), UPLOAD_POLICY_TTL_SECONDS: "301" }).keys).toEqual(["UPLOAD_POLICY_TTL_SECONDS"]);
        const production = parseEnv({ ...secretsOnly(), ...resendEmail, NODE_ENV: "production", STORAGE_ENDPOINT: "",
            STORAGE_ACCESS_KEY_ID: "", STORAGE_SECRET_ACCESS_KEY: "" });
        expect(production.STORAGE_ACCESS_KEY_ID).toBeUndefined();
        expect(production.STORAGE_ENDPOINT).toBeUndefined();
        expect(parseEnv({ ...secretsOnly(), NODE_ENV: "test", UPLOAD_POLICY_TTL_SECONDS: "30" }).UPLOAD_POLICY_TTL_SECONDS).toBe(30);
    });

    describe("video provider (ADR 0031)", () => {
        const livekit = { VIDEO_PROVIDER: "livekit", VIDEO_PROVIDER_KEY: "synthetic-livekit-secret-0123456789abcdef", VIDEO_PROVIDER_KEY_ID: "care-local", VIDEO_PROVIDER_URL: "ws://localhost:7880" };
        it("should accept livekit with a key id and a websocket URL, the API URL optional", () => {
            const env = parseEnv({ ...secretsOnly(), ...livekit });
            expect([env.VIDEO_PROVIDER, env.VIDEO_PROVIDER_KEY_ID, env.VIDEO_PROVIDER_URL, env.VIDEO_PROVIDER_API_URL]).toEqual(["livekit", "care-local", "ws://localhost:7880", undefined]);
        });
        it.each([["VIDEO_PROVIDER_KEY_ID"], ["VIDEO_PROVIDER_URL"]])("should name %s when livekit is selected without it", (key) => {
            expect(captureInvalid({ ...secretsOnly(), ...livekit, [key]: "" }).keys).toEqual([key]);
        });
        it.each([["VIDEO_PROVIDER", "zoom"], ["VIDEO_PROVIDER_URL", "http://localhost:7880"], ["VIDEO_PROVIDER_API_URL", "ws://localhost:7880"], ["VIDEO_PROVIDER_KEY", "too-short"]])("should reject %s=%s", (key, value) => {
            expect(captureInvalid({ ...secretsOnly(), ...livekit, [key]: value }).keys).toEqual([key]);
        });
        it("should require wss and https when NODE_ENV is production", () => {
            const production = { ...secretsOnly(), ...resendEmail, ...livekit, NODE_ENV: "production" };
            expect(captureInvalid(production).keys).toEqual(["VIDEO_PROVIDER_URL"]);
            expect(captureInvalid({ ...production, VIDEO_PROVIDER_URL: "wss://video.example.test", VIDEO_PROVIDER_API_URL: "http://video.example.test" }).keys).toEqual(["VIDEO_PROVIDER_API_URL"]);
            expect(parseEnv({ ...production, VIDEO_PROVIDER_URL: "wss://video.example.test", VIDEO_PROVIDER_API_URL: "https://video.example.test" }).VIDEO_PROVIDER).toBe("livekit");
        });
        it("should never put the API secret in the error of an invalid environment", () => {
            expect(captureInvalid({ ...secretsOnly(), ...livekit, VIDEO_PROVIDER_URL: "bad" }).message).not.toContain("synthetic-livekit-secret");
        });
    });

    describe("notification email provider (ADR 0030)", () => {
        it("should default to the log adapter and the Resend base URL, with no key and no sender", () => {
            const env = parseEnv(secretsOnly());
            expect([env.EMAIL_PROVIDER, env.EMAIL_PROVIDER_BASE_URL, env.EMAIL_PROVIDER_API_KEY, env.EMAIL_PROVIDER_FROM]).toEqual(["log", "https://api.resend.com", undefined, undefined]);
        });
        it("should accept resend with a key and a sender address", () => {
            const env = parseEnv({ ...secretsOnly(), ...resendEmail });
            expect([env.EMAIL_PROVIDER, env.EMAIL_PROVIDER_API_KEY, env.EMAIL_PROVIDER_FROM]).toEqual(["resend", "synthetic-resend-key-0001", "care@example.test"]);
        });
        it.each([["EMAIL_PROVIDER_API_KEY"], ["EMAIL_PROVIDER_FROM"]])("should name %s when resend is selected without it", (key) => {
            expect(captureInvalid({ ...secretsOnly(), ...resendEmail, [key]: "" }).keys).toEqual([key]);
        });
        it.each([["EMAIL_PROVIDER", "smtp"], ["EMAIL_PROVIDER_FROM", "not-an-address"], ["EMAIL_PROVIDER_BASE_URL", "ftp://api.resend.com"]])("should reject %s=%s", (key, value) => {
            expect(captureInvalid({ ...secretsOnly(), ...resendEmail, [key]: value }).keys).toEqual([key]);
        });
        it("should refuse the log adapter and a non-https base URL when NODE_ENV is production", () => {
            expect(captureInvalid({ ...secretsOnly(), NODE_ENV: "production" }).keys).toEqual(["EMAIL_PROVIDER"]);
            expect(captureInvalid({ ...secretsOnly(), ...resendEmail, NODE_ENV: "production", EMAIL_PROVIDER_BASE_URL: "http://localhost:4010" }).keys).toEqual(["EMAIL_PROVIDER_BASE_URL"]);
            expect(parseEnv({ ...secretsOnly(), ...resendEmail, NODE_ENV: "development", EMAIL_PROVIDER_BASE_URL: "http://localhost:4010" }).EMAIL_PROVIDER_BASE_URL).toBe("http://localhost:4010");
        });
        it("should never put the API key in the error of an invalid environment", () => {
            expect(captureInvalid({ ...secretsOnly(), ...resendEmail, EMAIL_PROVIDER_FROM: "bad" }).message).not.toContain("synthetic-resend-key-0001");
        });
    });

    it("should name VIDEO_PROVIDER and VIDEO_PROVIDER_KEY when they are missing (no defaults)", () => {
        expect(captureInvalid({ ...secretsOnly(), VIDEO_PROVIDER: "" }).keys).toEqual(["VIDEO_PROVIDER"]);
        expect(captureInvalid({ ...secretsOnly(), VIDEO_PROVIDER_KEY: "" }).keys).toEqual(["VIDEO_PROVIDER_KEY"]);
    });

    it("should reject an unknown provider and a key shorter than 32 characters without echoing the value", () => {
        expect(captureInvalid({ ...secretsOnly(), VIDEO_PROVIDER: "twilio" }).keys).toEqual(["VIDEO_PROVIDER"]);
        const error = captureInvalid({ ...secretsOnly(), VIDEO_PROVIDER_KEY: "synthetic-short-key-3321" });
        expect(error.keys).toEqual(["VIDEO_PROVIDER_KEY"]);
        expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("synthetic-short-key-3321");
    });

    it("should bound the session settings", () => {
        expect(captureInvalid({ ...secretsOnly(), NO_SHOW_GRACE_MINUTES: "-1" }).keys).toEqual(["NO_SHOW_GRACE_MINUTES"]);
        expect(captureInvalid({ ...secretsOnly(), WAITING_ROOM_OPEN_MINUTES: "241" }).keys).toEqual(["WAITING_ROOM_OPEN_MINUTES"]);
        expect(captureInvalid({ ...secretsOnly(), SESSION_OVERRUN_MINUTES: "241" }).keys).toEqual(["SESSION_OVERRUN_MINUTES"]);
        expect(captureInvalid({ ...secretsOnly(), VIDEO_JOIN_TOKEN_TTL_SECONDS: "29" }).keys).toEqual(["VIDEO_JOIN_TOKEN_TTL_SECONDS"]);
        expect(captureInvalid({ ...secretsOnly(), VIDEO_JOIN_TOKEN_TTL_SECONDS: "3601" }).keys).toEqual(["VIDEO_JOIN_TOKEN_TTL_SECONDS"]);
        expect(parseEnv({ ...secretsOnly(), NO_SHOW_GRACE_MINUTES: "0" }).NO_SHOW_GRACE_MINUTES).toBe(0);
    });
});

describe("lib/config/env AI keys (ai-assist spec 3.12)", () => {
    const openai = { AI_PROVIDER: "openai", OPENAI_API_KEY: "synthetic-openai-key-0001", OPENAI_MODEL: "synthetic-model" };

    it("should require the key and the model when AI_PROVIDER is openai", () => {
        expect(captureInvalid({ ...secretsOnly(), AI_PROVIDER: "openai" }).keys).toEqual(["OPENAI_API_KEY", "OPENAI_MODEL"]);
        expect(parseEnv({ ...secretsOnly(), ...openai })).toMatchObject(openai);
    });

    it("should refuse the fake provider when NODE_ENV is production", () => {
        expect(parseEnv({ ...secretsOnly(), AI_PROVIDER: "fake" }).AI_PROVIDER).toBe("fake");
        expect(captureInvalid({ ...secretsOnly(), ...resendEmail, NODE_ENV: "production", AI_PROVIDER: "fake" }).keys).toContain("AI_PROVIDER");
    });

    it.each(["OPENAI_BASE_URL", "OPENAI_CUSTOM_HEADERS"])("should refuse to boot when %s is set, whatever the provider", (key) => {
        expect(captureInvalid({ ...secretsOnly(), [key]: "SYNTHETIC" }).keys).toEqual([key]);
        expect(captureInvalid({ ...secretsOnly(), ...openai, [key]: "SYNTHETIC" }).keys).toEqual([key]);
    });

    it("should bound the token budget and the global triage limit", () => {
        expect(parseEnv({ ...secretsOnly(), AI_DAILY_TOKEN_BUDGET: "0", AI_TRIAGE_GLOBAL_PER_MINUTE: "10000" })).toMatchObject({
            AI_DAILY_TOKEN_BUDGET: 0, AI_TRIAGE_GLOBAL_PER_MINUTE: 10_000 });
        expect(captureInvalid({ ...secretsOnly(), AI_DAILY_TOKEN_BUDGET: "-1" }).keys).toEqual(["AI_DAILY_TOKEN_BUDGET"]);
        expect(captureInvalid({ ...secretsOnly(), AI_TRIAGE_GLOBAL_PER_MINUTE: "0" }).keys).toEqual(["AI_TRIAGE_GLOBAL_PER_MINUTE"]);
    });
});
