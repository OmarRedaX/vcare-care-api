import { EventEmitter } from "node:events";
import type { Response } from "express";
import { abortOnClientClose } from "../../../../src/lib/http/abort-on-client-close";

function response(state: { destroyed?: boolean; writableFinished?: boolean } = {}) {
    const res = Object.assign(new EventEmitter(), { destroyed: false, writableFinished: false }, state);
    return { res, signal: abortOnClientClose(res as unknown as Response) };
}

describe("lib/http/abortOnClientClose", () => {
    it("should abort when the client goes away before the response is written", () => {
        const { res, signal } = response();
        expect(signal.aborted).toBe(false);
        res.emit("close");
        expect(signal.aborted).toBe(true);
    });

    it("should not abort when the response closed after it was written", () => {
        const { res, signal } = response();
        res.writableFinished = true;
        res.emit("close");
        expect(signal.aborted).toBe(false);
    });

    it("should be aborted at once when the connection is already gone", () => {
        expect(response({ destroyed: true }).signal.aborted).toBe(true);
    });
});
