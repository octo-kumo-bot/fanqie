/**
 * A single-shot async wakeup. `wait(ms?)` blocks until `wake()` or the optional
 * timeout; `wake()` before a wait is harmless because callers recompute state.
 */
export class Wakeup {
  private resolver: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  wait(ms?: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const finish = () => {
        if (this.timer !== null) {
          clearTimeout(this.timer);
          this.timer = null;
        }
        this.resolver = null;
        resolve();
      };
      this.resolver = finish;
      if (ms !== undefined) {
        this.timer = setTimeout(finish, Math.max(0, ms));
      }
    });
  }

  wake(): void {
    const resolver = this.resolver;
    if (resolver) resolver();
  }
}
