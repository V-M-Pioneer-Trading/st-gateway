import {
  BreakerOpenError,
  COOL_DOWN_MS,
  createCircuitBreaker,
  FAILURE_THRESHOLD,
  UPSTREAM_TIMEOUT_MS,
  type Admission,
} from "../circuitBreaker";

/**
 * Unit level for the breaker: the cool-down and the upstream timeout are
 * clock behaviour, and a late result of an old attempt needs exact ordering.
 */

const answer = (failure: string | null) => () => Promise.resolve({ failure, value: failure ?? "ok" });
const fail = answer("status 500");
const succeed = answer(null);

type Breaker = ReturnType<typeof createCircuitBreaker>;

async function failTimes(breaker: Breaker, times: number) {
  for (let i = 0; i < times; i++) await breaker.admit().attempt("GET /x", fail);
}

/** An attempt that stays in flight until the test settles it. */
function inFlight(admission: Admission) {
  let settle!: (failure: string | null) => void;
  const done = admission.attempt(
    "POST /slow",
    () => new Promise<{ failure: string | null; value: string }>((resolve) => {
      settle = (failure) => { resolve({ failure, value: "late" }); };
    }),
  );
  return { done, settle };
}

const refusal = (breaker: Breaker): BreakerOpenError | null => {
  try {
    breaker.admit();
    return null;
  } catch (err) {
    return err as BreakerOpenError;
  }
};

describe("circuit breaker", () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    warn.mockRestore();
  });

  it("pins its constants", () => {
    expect([FAILURE_THRESHOLD, COOL_DOWN_MS, UPSTREAM_TIMEOUT_MS]).toEqual([10, 30_000, 30_000]);
  });

  it("opens on the 10th failure in a row, and a success starts the count again", async () => {
    const breaker = createCircuitBreaker();

    await failTimes(breaker, 9);
    await breaker.admit().attempt("GET /x", succeed);
    await failTimes(breaker, 9);
    expect(refusal(breaker)).toBeNull();

    await failTimes(breaker, 1);
    expect(refusal(breaker)).toBeInstanceOf(BreakerOpenError);
  });

  it("counts an exchange that threw as a failure and hands the error back", async () => {
    const breaker = createCircuitBreaker();
    const error = new Error("ECONNRESET");
    await failTimes(breaker, 9);

    await expect(breaker.admit().attempt("GET /x", () => Promise.reject(error))).resolves.toEqual({ error });

    expect(refusal(breaker)).not.toBeNull();
  });

  it("says once, with method, path and cause, that it opened, and once that it closed", async () => {
    const breaker = createCircuitBreaker();
    await failTimes(breaker, 10);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain("GET /x: status 500");

    jest.advanceTimersByTime(30_000);
    await breaker.admit().attempt("GET /x", succeed);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1])).toContain("closed");
  });

  it("counts the cool-down down in whole seconds, never below 1, and refusals do not extend it", async () => {
    const breaker = createCircuitBreaker();
    await failTimes(breaker, 10);

    expect(refusal(breaker)?.retryAfterSeconds).toBe(30);
    jest.advanceTimersByTime(10_500);
    expect(refusal(breaker)?.retryAfterSeconds).toBe(20);
    jest.advanceTimersByTime(19_499);
    expect(refusal(breaker)?.retryAfterSeconds).toBe(1);
    jest.advanceTimersByTime(1);
    expect(refusal(breaker)).toBeNull();
  });

  it("aborts the signal of every admitted request when it opens, and keeps refusing it after closing", async () => {
    const breaker = createCircuitBreaker();
    const slept = breaker.admit();
    expect(slept.signal.aborted).toBe(false);

    await failTimes(breaker, 10);
    expect(slept.signal.reason).toBeInstanceOf(BreakerOpenError);

    jest.advanceTimersByTime(30_000);
    await breaker.admit().attempt("GET /x", succeed);
    expect(refusal(breaker)).toBeNull();

    const exchange = jest.fn(succeed);
    await expect(slept.attempt("GET /x", exchange)).rejects.toBeInstanceOf(BreakerOpenError);
    expect(exchange).not.toHaveBeenCalled();
    expect((slept.signal.reason as BreakerOpenError).retryAfterSeconds).toBe(1);
  });

  it("lets exactly one probe through after the cool-down", async () => {
    const breaker = createCircuitBreaker();
    await failTimes(breaker, 10);
    jest.advanceTimersByTime(30_000);

    const first = breaker.admit();
    const second = breaker.admit();
    const probe = inFlight(first);

    expect(first.signal.aborted).toBe(false);
    const exchange = jest.fn(succeed);
    await expect(second.attempt("GET /x", exchange)).rejects.toBeInstanceOf(BreakerOpenError);
    expect(exchange).not.toHaveBeenCalled();
    expect(refusal(breaker)?.retryAfterSeconds).toBe(1);

    probe.settle(null);
    await probe.done;
    expect(refusal(breaker)).toBeNull();
    await failTimes(breaker, 9);
    expect(refusal(breaker)).toBeNull(); // the count started at 0
  });

  it("stays open for a new full cool-down when the probe fails", async () => {
    const breaker = createCircuitBreaker();
    await failTimes(breaker, 10);
    jest.advanceTimersByTime(45_000);

    const probe = breaker.admit();
    await probe.attempt("GET /x", fail);

    expect(probe.signal.aborted).toBe(true);
    expect(refusal(breaker)?.retryAfterSeconds).toBe(30);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("leaves the next request free to probe when a candidate never attempts", async () => {
    const breaker = createCircuitBreaker();
    await failTimes(breaker, 10);
    jest.advanceTimersByTime(30_000);

    breaker.admit(); // gives up before it reaches upstream
    await expect(breaker.admit().attempt("GET /x", succeed)).resolves.toEqual({ value: "ok" });
    expect(refusal(breaker)).toBeNull();
  });

  it.each([["success", null], ["failure", "status 500"]])(
    "ignores a late %s of an attempt that began before it opened",
    async (_name, failure) => {
      const breaker = createCircuitBreaker();
      const old = inFlight(breaker.admit());
      await failTimes(breaker, 10);
      jest.advanceTimersByTime(10_000);

      old.settle(failure);
      await expect(old.done).resolves.toEqual({ value: "late" });

      expect(refusal(breaker)?.retryAfterSeconds).toBe(20);
    },
  );

  it("aborts an exchange after 30 s, and clears the timer of one that ended", async () => {
    const breaker = createCircuitBreaker();
    await breaker.admit().attempt("GET /x", succeed);
    expect(jest.getTimerCount()).toBe(0);

    let timeout!: AbortSignal;
    const done = breaker.admit().attempt("GET /x", (signal) => {
      timeout = signal;
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => { reject(signal.reason as Error); });
      });
    });

    jest.advanceTimersByTime(29_999);
    expect(timeout.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    await expect(done).resolves.toEqual({ error: timeout.reason as unknown });
  });
});
