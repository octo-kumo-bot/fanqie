import { sleep } from "../util";

/**
 * Serializes all upstream requests and enforces a minimum spacing between
 * request starts. One request is in flight at a time.
 */
export class SerializedLimiter {
  private tail: Promise<void> = Promise.resolve();
  private nextStartAt = 0;
  private readonly intervalMs: number;
  private readonly jitterMs: number;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;

  constructor(options: {
    intervalMs: number;
    jitterMs?: number;
    now?: () => number;
    wait?: (ms: number) => Promise<void>;
  }) {
    this.intervalMs = Math.max(0, options.intervalMs);
    this.jitterMs = Math.max(0, options.jitterMs ?? 0);
    this.now = options.now ?? (() => Date.now());
    this.wait = options.wait ?? ((ms) => sleep(ms));
  }

  run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      await previous;
      try {
        const waitMs = this.nextStartAt - this.now();
        if (waitMs > 0) await this.wait(waitMs);
        const jitter =
          this.intervalMs > 0 && this.jitterMs > 0
            ? Math.floor(Math.random() * (this.jitterMs + 1))
            : 0;
        this.nextStartAt = this.now() + this.intervalMs + jitter;
        return await fn();
      } finally {
        release();
      }
    })();
  }
}
