export class Semaphore {
  private current = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {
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

  async acquire(): Promise<() => void> {
    if (this.current < this.maxConcurrency) {
      this.current += 1;
      return this.createRelease();
    }
    return new Promise<() => void>((resolve) => {
      this.queue.push(() => {
        this.current += 1;
        resolve(this.createRelease());
      });
    });
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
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
