/**
 * Per-server limit of concurrent image builds (one deploy per project is already guaranteed by the
 * queue; this keeps several projects from building at once on a small VPS).
 */
class BuildSlots {
  private running = new Map<string, number>();
  private waiters = new Map<string, (() => void)[]>();

  /** Resolves with a release function once a slot is free; rejects when `signal` aborts while waiting. */
  async acquire(serverId: string, limit: number, signal?: AbortSignal, onWait?: (running: number) => void): Promise<() => void> {
    let told = false;
    while ((this.running.get(serverId) ?? 0) >= limit) {
      if (!told) onWait?.(this.running.get(serverId) ?? 0);
      told = true;
      await new Promise<void>((resolve, reject) => {
        const list = this.waiters.get(serverId) ?? [];
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          this.waiters.set(serverId, (this.waiters.get(serverId) ?? []).filter((w) => w !== wake));
          reject(new Error("Cancelled"));
        };
        list.push(wake);
        this.waiters.set(serverId, list);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    this.running.set(serverId, (this.running.get(serverId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running.set(serverId, Math.max(0, (this.running.get(serverId) ?? 1) - 1));
      const next = this.waiters.get(serverId)?.shift();
      next?.();
    };
  }
}

export const buildSlots = new BuildSlots();
