/**
 * Pure scheduling helpers for the reading view.
 *
 * `PartialCoalescer` collapses a burst of partial translation updates (one per
 * completed block, or one per unit of a Google batch) into a single DOM apply
 * per animation frame. It has no DOM dependency: the scheduler is injected, so
 * the coalescing policy is unit-tested without real timers.
 */

export interface FrameScheduler {
  schedule(callback: () => void): number;
  cancel(handle: number): void;
}

export interface CoalescerStats {
  /** Values pushed since the last reset. */
  pushes: number;
  /** Times the apply callback ran. */
  flushes: number;
  /** Pending values dropped by cancel(). */
  cancelled: number;
}

/** Prefer requestAnimationFrame; fall back to a 50ms timer where it is absent. */
export function createFrameScheduler(): FrameScheduler {
  return {
    schedule(callback: () => void): number {
      if (typeof window.requestAnimationFrame === "function") {
        return window.requestAnimationFrame(callback);
      }
      return window.setTimeout(callback, 50);
    },
    cancel(handle: number): void {
      if (typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(handle);
      } else {
        window.clearTimeout(handle);
      }
    },
  };
}

/**
 * Latest-value-wins coalescer with at most one scheduled flush. A push while a
 * flush is already scheduled only replaces the pending value; a cancelled
 * flush drops that value and never calls the apply callback.
 */
export class PartialCoalescer<T> {
  private latest: T | undefined;
  private hasPending = false;
  private handle: number | null = null;
  private counters: CoalescerStats = { pushes: 0, flushes: 0, cancelled: 0 };

  constructor(
    private apply: (value: T) => void,
    private scheduler: FrameScheduler = createFrameScheduler()
  ) {}

  push(value: T): void {
    this.counters.pushes += 1;
    this.latest = value;
    this.hasPending = true;
    if (this.handle !== null) return;
    this.handle = this.scheduler.schedule(() => {
      this.handle = null;
      if (!this.hasPending) return;
      const pending = this.latest as T;
      this.hasPending = false;
      this.latest = undefined;
      this.counters.flushes += 1;
      this.apply(pending);
    });
  }

  /** Apply the latest pending value synchronously (e.g. before a final apply). */
  flushNow(): void {
    if (this.handle !== null) {
      this.scheduler.cancel(this.handle);
      this.handle = null;
    }
    if (!this.hasPending) return;
    const pending = this.latest as T;
    this.hasPending = false;
    this.latest = undefined;
    this.counters.flushes += 1;
    this.apply(pending);
  }

  /** Drop the pending value; the scheduled callback (if any) becomes a no-op. */
  cancel(): void {
    if (this.handle !== null) {
      this.scheduler.cancel(this.handle);
      this.handle = null;
    }
    if (!this.hasPending) return;
    this.hasPending = false;
    this.latest = undefined;
    this.counters.cancelled += 1;
  }

  resetStats(): void {
    this.counters = { pushes: 0, flushes: 0, cancelled: 0 };
  }

  get stats(): CoalescerStats {
    return { ...this.counters };
  }
}
