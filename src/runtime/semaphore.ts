export class Semaphore {
  private current = 0;
  private readonly queue: Array<() => void> = [];
  private readonly maxConcurrency: number;

  constructor(maxConcurrency: number) {
    this.maxConcurrency = maxConcurrency;
    if (maxConcurrency < 1) {
      throw new Error(`Semaphore maxConcurrency must be >= 1, got ${maxConcurrency}`);
    }
  }

  get activeCount(): number {
    return this.current;
  }

  get waitingCount(): number {
    return this.queue.length;
  }

  get limit(): number {
    return this.maxConcurrency;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      const err = new Error(
        signal.reason instanceof Error
          ? signal.reason.message
          : String(signal.reason || "Aborted while waiting for semaphore"),
      );
      err.name = "AbortError";
      throw err;
    }
    if (this.current < this.maxConcurrency) {
      this.current += 1;
      return this.createRelease();
    }
    return new Promise<() => void>((resolve, reject) => {
      const onGrant = () => {
        signal?.removeEventListener("abort", onAbort);
        this.current += 1;
        resolve(this.createRelease());
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(onGrant);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        const err = new Error(
          signal?.reason instanceof Error
            ? signal.reason.message
            : String(signal?.reason || "Aborted while waiting for semaphore"),
        );
        err.name = "AbortError";
        reject(err);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(onGrant);
    });
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.current -= 1;
      const next = this.queue.shift();
      if (next) next();
    };
  }
}

export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let releaseNext!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    const chained = prev.then(() => next);
    this.tails.set(key, chained);

    await prev;
    try {
      return await task();
    } finally {
      releaseNext();
      if (this.tails.get(key) === chained) {
        this.tails.delete(key);
      }
    }
  }

  isActive(key: string): boolean {
    return this.tails.has(key);
  }
}
