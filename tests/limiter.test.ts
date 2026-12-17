import { describe, expect, test } from "bun:test";
import { SerializedLimiter } from "../src/upstream/limiter";

describe("SerializedLimiter", () => {
  test("serializes tasks and spaces request starts using the injected clock", async () => {
    let now = 1000;
    const waits: number[] = [];
    const limiter = new SerializedLimiter({
      intervalMs: 100,
      jitterMs: 0,
      now: () => now,
      wait: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    });
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const starts: number[] = [];
    const tasks = [1, 2, 3].map((n) =>
      limiter.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        starts.push(now);
        events.push(`start-${n}`);
        await Promise.resolve();
        events.push(`end-${n}`);
        active -= 1;
        return n;
      }),
    );
    expect(await Promise.all(tasks)).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
    expect(starts).toEqual([1000, 1100, 1200]);
    expect(waits).toEqual([100, 100]);
    expect(events).toEqual(["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
  });

  test("releases the next task after a failure", async () => {
    const limiter = new SerializedLimiter({ intervalMs: 0 });
    await expect(
      limiter.run(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await limiter.run(async () => "ok")).toBe("ok");
  });
});
