import { FakeIdentityServer } from "../../../helpers/fake-identity-server";
import { IdentityClient } from "../../../../src/lib/identity-client/identity-client";
import { getEnv } from "../../../../src/lib/config/env";
import { createUnreachableRedis } from "../../../helpers/redis";
import type Redis from "ioredis";
import { Logger } from "../../../../src/lib/logger/logger";

describe("IdentityClient", () => {
    let fake: FakeIdentityServer;
    let url: string;
    beforeEach(async () => { fake = new FakeIdentityServer(); url = await fake.start(); fake.users.set(1, { id: 1, fullName: "Private Name", avatarUrl: null, status: "pending" }); });
    afterEach(async () => { await fake.close(); });
    const make = (url: string, overrides: ConstructorParameters<typeof IdentityClient>[0] = {}): IdentityClient =>
        new IdentityClient({ env: { ...getEnv(), IDENTITY_INTERNAL_URL: url }, redis: createUnreachableRedis(), ...overrides });

    it("single flights tokens, forwards request id, and refreshes on 401", async () => {
        const client = make(url);
        await Promise.all([client.setUserStatus(1, "active", "review", 7, "request-1", 1), client.setUserStatus(1, "active", "review", 7, "request-1", 1)]);
        expect(fake.calls.filter((call) => call.path === "/internal/auth/token")).toHaveLength(1);
        expect(fake.calls.every((call) => call.requestId === "request-1")).toBe(true);
        fake.options.forceUnauthorized = 1;
        expect(await client.setUserStatus(1, "active", "review", 7, "request-2", 1)).toEqual({ outcome: "applied", attemptsMade: 1 });
        expect(fake.calls.filter((call) => call.path === "/internal/auth/token")).toHaveLength(2);
    });

    it("distinguishes applied, rejected transition, and retryable errors", async () => {
        const client = make(url, { sleep: () => Promise.resolve(), random: () => 0 });
        expect(await client.setUserStatus(1, "active", "review", 7, "r", 1)).toEqual({ outcome: "applied", attemptsMade: 1 });
        fake.options.forceConflict = true;
        expect(await client.setUserStatus(1, "rejected", "review", 7, "r")).toEqual({ outcome: "rejected-transition", attemptsMade: 1 });
        fake.options.forceConflict = false;
        expect(await client.setUserStatus(99, "active", "review", 7, "r", 2)).toEqual({ outcome: "transient", errorCode: "HTTP_404", attemptsMade: 2 });
        expect(fake.calls.filter((call) => call.path === "/internal/users/99/status")).toHaveLength(2);
        fake.options.statusFailures = 2;
        expect(await client.setUserStatus(1, "active", "review", 7, "r", 2)).toEqual({ outcome: "transient", errorCode: "HTTP_500", attemptsMade: 2 });
    });

    it.each([400, 403, 422])("treats HTTP %i as a permanent outcome after one call, never retried", async (code) => {
        const client = make(url, { sleep: () => Promise.resolve() });
        fake.options.statusFailures = 5;
        fake.options.statusFailureCode = code;
        expect(await client.setUserStatus(1, "active", "review", 7, "r", 3)).toEqual({ outcome: "permanent", errorCode: `HTTP_${code}`, attemptsMade: 1 });
        expect(fake.calls.filter((call) => call.path === "/internal/users/1/status")).toHaveLength(1);
    });

    it("reports the calls actually made when a later attempt succeeds", async () => {
        const client = make(url, { sleep: () => Promise.resolve() });
        fake.options.statusFailures = 1;
        expect(await client.setUserStatus(1, "active", "review", 7, "r", 3)).toEqual({ outcome: "applied", attemptsMade: 2 });
    });

    it("deduplicates and chunks, then degrades on provider failure", async () => {
        const client = make(url, { sleep: () => Promise.resolve() });
        const result = await client.getUsersBatch([1, 1, ...Array.from({ length: 101 }, (_, i) => i + 2)], "batch-r");
        expect(result.users.get(1)?.displayName).toBe("Private Name");
        expect(result.degraded).toBe(false);
        expect(fake.calls.filter((call) => call.path.startsWith("/internal/users?"))).toHaveLength(2);
        fake.options.batchFailures = 2;
        const degraded = await client.getUsersBatch([1], "batch-r");
        expect(degraded.degraded).toBe(true);
        expect(degraded.users.size).toBe(0);
    });

    it("should write the hydration cache with one pipeline for all fetched users", async () => {
        for (let id = 2; id <= 6; id++) fake.users.set(id, { id, fullName: `User ${id}`, avatarUrl: null, status: "active" });
        const setex = jest.fn();
        const exec = jest.fn().mockResolvedValue([]);
        const pipeline = jest.fn(() => ({ setex, exec }));
        const directSetex = jest.fn();
        const redis = { status: "ready", mget: jest.fn().mockResolvedValue([null, null, null, null, null, null]), pipeline, setex: directSetex } as unknown as Redis;
        const result = await make(url, { redis }).getUsersBatch([1, 2, 3, 4, 5, 6], "pipe-r");
        expect(result.users.size).toBe(6);
        expect(pipeline).toHaveBeenCalledTimes(1);
        expect(setex).toHaveBeenCalledTimes(6);
        expect(exec).toHaveBeenCalledTimes(1);
        expect(directSetex).not.toHaveBeenCalled();
    });

    it("should still report applied when evicting the cached profile fails", async () => {
        const del = jest.fn().mockRejectedValue(new Error("down"));
        const redis = { status: "ready", del } as unknown as Redis;
        expect(await make(url, { redis }).setUserStatus(1, "active", "review", 7, "evict-r", 1)).toEqual({ outcome: "applied", attemptsMade: 1 });
        expect(del).toHaveBeenCalledWith("identity:user:1");
    });

    it("should keep the cached profile when Identity does not apply the change", async () => {
        const del = jest.fn();
        const redis = { status: "ready", del } as unknown as Redis;
        fake.options.forceConflict = true;
        expect((await make(url, { redis }).setUserStatus(1, "rejected", "review", 7, "evict-r", 1)).outcome).toBe("rejected-transition");
        expect(del).not.toHaveBeenCalled();
    });

    it("should still return users when the pipeline write fails", async () => {
        const redis = { status: "ready", mget: jest.fn().mockResolvedValue([null]), pipeline: jest.fn(() => ({ setex: jest.fn(), exec: jest.fn().mockRejectedValue(new Error("down")) })) } as unknown as Redis;
        const result = await make(url, { redis }).getUsersBatch([1], "pipe-r");
        expect(result.users.get(1)?.displayName).toBe("Private Name");
        expect(result.degraded).toBe(false);
    });

    it("refreshes 30 seconds before expiry and bounds retry delays", async () => {
        let now = 0;
        const delays: number[] = [];
        const client = make(url, { now: () => now, random: () => 0,
            sleep: (ms) => { delays.push(ms); return Promise.resolve(); } });
        expect((await client.setUserStatus(1, "active", "review", 7, "r", 1)).outcome).toBe("applied");
        now = 269_999;
        await client.setUserStatus(1, "active", "review", 7, "r", 1);
        expect(fake.calls.filter((call) => call.path === "/internal/auth/token")).toHaveLength(1);
        now = 270_000;
        await client.setUserStatus(1, "active", "review", 7, "r", 1);
        expect(fake.calls.filter((call) => call.path === "/internal/auth/token")).toHaveLength(2);
        fake.options.statusFailures = 3;
        expect(await client.setUserStatus(1, "active", "review", 7, "r")).toEqual({ outcome: "transient", errorCode: "HTTP_500", attemptsMade: 3 });
        expect(delays).toEqual([160, 320]);
    });

    it("treats 429, 401 after refresh, malformed success, and timeouts as transient", async () => {
        const client = make(url, { sleep: () => Promise.resolve() });
        fake.options.statusFailures = 2;
        fake.options.statusFailureCode = 429;
        expect(await client.setUserStatus(1, "active", "review", 7, "r", 2)).toEqual({ outcome: "transient", errorCode: "HTTP_429", attemptsMade: 2 });
        fake.options.forceUnauthorized = 2;
        expect(await client.setUserStatus(1, "active", "review", 7, "r", 1)).toEqual({ outcome: "transient", errorCode: "HTTP_401", attemptsMade: 1 });
        fake.options.malformed = true;
        expect(await client.setUserStatus(1, "active", "review", 7, "r", 1)).toEqual({ outcome: "transient", errorCode: "MalformedResponse", attemptsMade: 1 });
        fake.options.malformed = false;
        fake.options.slowMs = 2_100;
        expect((await client.setUserStatus(1, "active", "review", 7, "r", 1)).outcome).toBe("transient");
    }, 8_000);

    it("degrades on malformed batch responses without logging borrowed data or reason", async () => {
        const lines: string[] = [];
        const safeLogger = new Logger({ level: "debug", service: "care-service", write: (line) => { lines.push(line); } });
        const client = make(url, { logger: safeLogger, sleep: () => Promise.resolve() });
        fake.options.malformed = true;
        expect(await client.getUsersBatch([1], "r")).toEqual({ users: new Map(), degraded: true });
        expect(lines.join(" ")).toContain("identity_hydration_degraded");
        expect(lines.join(" ")).not.toMatch(/Private Name|fake-token|synthetic reason/);
    });
});
