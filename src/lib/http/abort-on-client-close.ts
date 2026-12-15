import type { Response } from "express";

/** A signal that aborts when the client goes away before the response is written, for work that only the response needs. */
export function abortOnClientClose(res: Response): AbortSignal {
    const controller = new AbortController();
    if (res.destroyed) {
        controller.abort();
    } else {
        res.once("close", () => {
            if (!res.writableFinished) controller.abort();
        });
    }
    return controller.signal;
}
