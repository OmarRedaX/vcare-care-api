import net from "node:net";
import type { AddressInfo } from "node:net";
import { createRedis } from "../../src/lib/redis/redis";
import { ensureRedisReady } from "../helpers/redis";

/** A proxy in front of the test Redis that never delivers a reply on its first connection, then forwards normally. */
async function startSilentFirstConnectionProxy(targetUrl: string): Promise<{ url: string; accepted: () => number; close: () => Promise<void> }> {
    const target = new URL(targetUrl);
    const sockets = new Set<net.Socket>();
    let accepted = 0;
    const server = net.createServer((client) => {
        const silent = ++accepted === 1;
        const upstream = net.connect({ host: target.hostname, port: Number(target.port) });
        sockets.add(client).add(upstream);
        client.on("data", (chunk: Buffer) => { upstream.write(chunk); });
        upstream.on("data", (chunk: Buffer) => { if (!silent) client.write(chunk); });
        client.on("close", () => upstream.destroy());
        client.on("error", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = new URL(targetUrl);
    url.hostname = "127.0.0.1";
    url.port = String((server.address() as AddressInfo).port);
    return {
        url: url.toString(),
        accepted: () => accepted,
        close: async () => {
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

describe("ensureRedisReady (test helper)", () => {
    it("should wait for the client's own retry when the first handshake exceeds the socket timeout", async () => {
        const proxy = await startSilentFirstConnectionProxy(process.env.REDIS_URL ?? "");
        const client = createRedis(proxy.url, { name: "care-ready-helper-test" });
        try {
            await ensureRedisReady(client);
            expect(client.status).toBe("ready");
            expect(proxy.accepted()).toBeGreaterThanOrEqual(2);
        } finally {
            client.disconnect();
            await proxy.close();
        }
    });
});
