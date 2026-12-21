import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFrameScheduler,
  PartialCoalescer,
  type FrameScheduler,
} from "../../src/readingPerformance";
import { ReadingCache, type CacheAdapter } from "../../src/readingCore";

class ManualScheduler implements FrameScheduler {
  private tasks = new Map<number, () => void>();
  private nextId = 1;
  scheduled = 0;
  cancelled = 0;

  schedule(callback: () => void): number {
    const id = this.nextId;
    this.nextId += 1;
    this.scheduled += 1;
    this.tasks.set(id, callback);
    return id;
  }

  cancel(handle: number): void {
    if (this.tasks.delete(handle)) this.cancelled += 1;
  }

  runNext(): boolean {
    const next = this.tasks.entries().next();
    if (next.done) return false;
    const [id, callback] = next.value;
    this.tasks.delete(id);
    callback();
    return true;
  }

  runAll(): number {
    let count = 0;
    while (this.runNext()) count += 1;
    return count;
  }

  get pending(): number {
    return this.tasks.size;
  }
}

class MemoryAdapter implements CacheAdapter {
  files = new Map<string, string>();
  async read(path: string): Promise<string> {
    const value = this.files.get(path);
    if (value === undefined) throw new Error("not found");
    return value;
  }
  async write(path: string, data: string): Promise<void> {
    this.files.set(path, data);
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PartialCoalescer", () => {
  it("coalesces a burst of 1,000 block updates into one DOM apply", () => {
    const scheduler = new ManualScheduler();
    const applied: number[] = [];
    const coalescer = new PartialCoalescer<number>((value) => applied.push(value), scheduler);

    for (let index = 0; index < 1000; index += 1) coalescer.push(index);

    expect(scheduler.pending).toBe(1);
    expect(scheduler.scheduled).toBe(1);
    expect(applied).toEqual([]);

    scheduler.runAll();

    expect(applied).toEqual([999]);
    expect(coalescer.stats).toEqual({ pushes: 1000, flushes: 1, cancelled: 0 });
  });

  it("applies once per frame (1000 updates over 50 frames → 50 applies)", () => {
    const scheduler = new ManualScheduler();
    const applied: number[] = [];
    const coalescer = new PartialCoalescer<number>((value) => applied.push(value), scheduler);

    for (let frame = 0; frame < 50; frame += 1) {
      for (let index = 0; index < 20; index += 1) coalescer.push(frame * 20 + index);
      scheduler.runNext();
    }

    expect(applied).toHaveLength(50);
    expect(applied[0]).toBe(19);
    expect(applied[49]).toBe(999);
    expect(scheduler.scheduled).toBe(50);
    expect(coalescer.stats.pushes).toBe(1000);
    expect(coalescer.stats.flushes).toBe(50);
  });

  it("keeps only the latest pending value and never stacks timers", () => {
    const scheduler = new ManualScheduler();
    const applied: number[] = [];
    const coalescer = new PartialCoalescer<number>((value) => applied.push(value), scheduler);

    coalescer.push(1);
    coalescer.push(2);
    coalescer.push(3);
    expect(scheduler.pending).toBe(1);
    expect(scheduler.scheduled).toBe(1);

    scheduler.runAll();
    expect(applied).toEqual([3]);
  });

  it("cancel drops the pending update and the scheduled callback does nothing", () => {
    const scheduler = new ManualScheduler();
    const applied: number[] = [];
    const coalescer = new PartialCoalescer<number>((value) => applied.push(value), scheduler);

    coalescer.push(1);
    coalescer.push(2);
    coalescer.cancel();

    expect(scheduler.pending).toBe(0);
    expect(scheduler.cancelled).toBe(1);
    expect(scheduler.runAll()).toBe(0);
    expect(applied).toEqual([]);
    expect(coalescer.stats).toEqual({ pushes: 2, flushes: 0, cancelled: 1 });

    coalescer.push(3);
    scheduler.runAll();
    expect(applied).toEqual([3]);
  });

  it("cancel after a flushed frame is a no-op", () => {
    const scheduler = new ManualScheduler();
    const applied: number[] = [];
    const coalescer = new PartialCoalescer<number>((value) => applied.push(value), scheduler);

    coalescer.push(1);
    scheduler.runAll();
    coalescer.cancel();
    expect(applied).toEqual([1]);
    expect(coalescer.stats.cancelled).toBe(0);
  });

  it("flushNow applies synchronously, cancels the scheduled task and does not double-apply", () => {
    const scheduler = new ManualScheduler();
    const applied: number[] = [];
    const coalescer = new PartialCoalescer<number>((value) => applied.push(value), scheduler);

    coalescer.push(5);
    coalescer.flushNow();
    expect(applied).toEqual([5]);
    expect(scheduler.pending).toBe(0);
    expect(scheduler.cancelled).toBe(1);

    expect(scheduler.runAll()).toBe(0);
    expect(applied).toEqual([5]);
    expect(coalescer.stats).toEqual({ pushes: 1, flushes: 1, cancelled: 0 });
  });

  it("flushNow with nothing pending does nothing", () => {
    const scheduler = new ManualScheduler();
    const applied: number[] = [];
    const coalescer = new PartialCoalescer<number>((value) => applied.push(value), scheduler);

    coalescer.flushNow();
    expect(applied).toEqual([]);
    expect(coalescer.stats.flushes).toBe(0);
  });
});

describe("createFrameScheduler", () => {
  it("falls back to a 50ms timer when requestAnimationFrame is unavailable", () => {
    vi.useFakeTimers();
    const scheduler = createFrameScheduler();
    let calls = 0;
    scheduler.schedule(() => {
      calls += 1;
    });
    vi.advanceTimersByTime(49);
    expect(calls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(calls).toBe(1);

    const handle = scheduler.schedule(() => {
      calls += 1;
    });
    scheduler.cancel(handle);
    vi.advanceTimersByTime(100);
    expect(calls).toBe(1);
  });
});

describe("ReadingCache LRU budget", () => {
  it("keeps the default cache at 5,000 entries and evicts the oldest", () => {
    const cache = new ReadingCache(new MemoryAdapter(), "cache.json");
    for (let index = 0; index < 5100; index += 1) cache.set(`k${index}`, `v${index}`);
    expect(cache.size).toBe(5000);
    expect(cache.get("k0")).toBeUndefined();
    expect(cache.get("k99")).toBeUndefined();
    expect(cache.get("k100")).toBe("v100");
    expect(cache.get("k5099")).toBe("v5099");
  });
});
