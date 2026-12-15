/** A counting semaphore without a queue: a caller that finds it full is told so at once. */
export class Semaphore {
    private inUse = 0;

    constructor(private readonly capacity: number) {}

    get available(): boolean {
        return this.inUse < this.capacity;
    }

    /** The release function (safe to call more than once), or `undefined` when every slot is taken. */
    tryAcquire(): (() => void) | undefined {
        if (!this.available) return undefined;
        this.inUse += 1;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.inUse -= 1;
        };
    }
}
