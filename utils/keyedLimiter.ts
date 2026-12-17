/**
 * Concurrency limiter with an independent slot pool per key (per caller), so
 * one account holding its slots cannot queue everyone else behind it.
 */
export class KeyedLimiter {
  private running = new Map<string, number>();
  private queues = new Map<string, Array<() => void>>();

  constructor(private readonly maxPerKey: number) {}

  async acquire(key: string): Promise<void> {
    const n = this.running.get(key) ?? 0;
    if (n < this.maxPerKey) {
      this.running.set(key, n + 1);
      return;
    }
    await new Promise<void>((resolve) => {
      const q = this.queues.get(key) ?? [];
      q.push(resolve);
      this.queues.set(key, q);
    });
  }

  release(key: string): void {
    const q = this.queues.get(key);
    const next = q?.shift();
    if (next) {
      next(); // slot handed over; running count unchanged
      if (q && q.length === 0) this.queues.delete(key);
      return;
    }
    const n = (this.running.get(key) ?? 1) - 1;
    if (n <= 0) this.running.delete(key);
    else this.running.set(key, n);
  }
}
