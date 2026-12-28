import { TokenBucket } from "../tokenBucket";

/**
 * Unit level for the shared budget.
 *
 * The HTTP suites could only observe the queue by sleeping a fixed number of
 * milliseconds and peeking at /metrics — which raced against everything the
 * gateway does *before* enqueueing (the auth-service token fetch, the one-off
 * RSA key import) and made the depth assertion flaky. Depth and ordering are
 * synchronous properties of this class, so they belong here where there is no
 * clock to lose to.
 */
describe("TokenBucket", () => {
  it("rejects a configuration that could never dispatch", () => {
    expect(() => new TokenBucket(0, 1)).toThrow(/rps > 0/);
    expect(() => new TokenBucket(1, 0)).toThrow(/burst >= 1/);
    expect(() => new TokenBucket(Number.NaN, 1)).toThrow();
  });

  it("dispatches up to the burst immediately and queues the rest", async () => {
    const bucket = new TokenBucket(1, 1);

    await bucket.acquire("background");
    void bucket.acquire("background");
    void bucket.acquire("background");

    expect(bucket.getMetrics().background.depth).toBe(2);
    expect(bucket.getMetrics().interactive.depth).toBe(0);
  });

  it("lets a whole burst through back-to-back", async () => {
    const bucket = new TokenBucket(1, 5);

    await Promise.all(Array.from({ length: 5 }, () => bucket.acquire("background")));

    expect(bucket.getMetrics().background.depth).toBe(0);
  });

  it("drains interactive ahead of background already waiting", async () => {
    const bucket = new TokenBucket(100, 1);
    const order: string[] = [];

    const settled = [
      bucket.acquire("background").then(() => order.push("bg-0")),
      bucket.acquire("background").then(() => order.push("bg-1")),
      bucket.acquire("background").then(() => order.push("bg-2")),
      bucket.acquire("interactive").then(() => order.push("interactive")),
    ];

    await Promise.all(settled);

    // bg-0 took the burst token before anything else was queued; from there on
    // interactive jumps every background request waiting behind it.
    expect(order).toEqual(["bg-0", "interactive", "bg-1", "bg-2"]);
  });

  it("counts wait latency per class, and never reports max below avg", async () => {
    const bucket = new TokenBucket(100, 1);

    await Promise.all([
      bucket.acquire("background"),
      bucket.acquire("background"),
      bucket.acquire("interactive"),
    ]);

    const metrics = bucket.getMetrics();
    expect(metrics.background.latencyMs.count).toBe(2);
    expect(metrics.interactive.latencyMs.count).toBe(1);
    expect(metrics.background.latencyMs.max).toBeGreaterThanOrEqual(metrics.background.latencyMs.avg);
    expect(metrics.interactive.latencyMs.avg).toBeGreaterThanOrEqual(0);
  });

  it("reports zeroed stats before anything has been acquired", () => {
    const metrics = new TokenBucket(1, 1).getMetrics();
    expect(metrics).toEqual({
      interactive: { depth: 0, latencyMs: { count: 0, avg: 0, max: 0 } },
      background: { depth: 0, latencyMs: { count: 0, avg: 0, max: 0 } },
    });
  });
});

describe("TokenBucket.stop", () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it("clears the refill timer a queued waiter armed, and arms none after", async () => {
    const bucket = new TokenBucket(1, 1);
    await bucket.acquire("background");
    void bucket.acquire("background"); // queued: the refill timer is now pending
    expect(jest.getTimerCount()).toBe(1);

    bucket.stop();
    expect(jest.getTimerCount()).toBe(0);

    void bucket.acquire("interactive");
    jest.advanceTimersByTime(10_000);
    expect(jest.getTimerCount()).toBe(0);
    expect(bucket.getMetrics().background.depth).toBe(1);
  });

  it("keeps dispatching until it is stopped", async () => {
    const bucket = new TokenBucket(1, 1);
    await bucket.acquire("background");
    const second = bucket.acquire("background");
    jest.advanceTimersByTime(1_000);
    await second;
    expect(bucket.getMetrics().background.depth).toBe(0);
  });

  it("is safe to call twice, or with nothing queued", () => {
    const bucket = new TokenBucket(1, 1);
    bucket.stop();
    bucket.stop();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("TokenBucket.acquire with an abort signal", () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  const reason = new Error("refused");

  it("rejects an already aborted signal without queueing or spending a token", async () => {
    const bucket = new TokenBucket(1, 1);

    await expect(bucket.acquire("background", AbortSignal.abort(reason))).rejects.toBe(reason);

    expect(bucket.getMetrics().background).toEqual({ depth: 0, latencyMs: { count: 0, avg: 0, max: 0 } });
    await bucket.acquire("background"); // the burst token is still there
  });

  it("takes an aborted waiter out of the queue, spending nothing on it", async () => {
    const bucket = new TokenBucket(1, 1);
    await bucket.acquire("background");
    const controller = new AbortController();
    const refused = expect(bucket.acquire("interactive", controller.signal)).rejects.toBe(reason);
    const next = bucket.acquire("background");

    controller.abort(reason);
    await refused;
    expect(bucket.getMetrics().interactive.depth).toBe(0);

    jest.advanceTimersByTime(1_000);
    await next; // the next token goes to the waiter behind it
    expect(bucket.getMetrics().interactive.latencyMs.count).toBe(0);
  });

  it("removes its abort listener once the waiter is dispatched", async () => {
    const bucket = new TokenBucket(1, 1);
    const controller = new AbortController();
    const removed = jest.spyOn(controller.signal, "removeEventListener");

    await bucket.acquire("background", controller.signal);

    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});
