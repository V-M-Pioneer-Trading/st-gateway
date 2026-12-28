import type { AddressInfo } from "net";
import http from "http";
import request from "supertest";
import type { FakeResponse } from "../testSupport/fakeSpaceTraders";
import { sleep, useHarness } from "../testSupport/gatewayHarness";
import { OPERATOR_BEARER } from "../testSupport/fakeCenter";

/** The circuit breaker at the HTTP boundary (meta#138). */

const OPEN_BODY = { error: { message: "SpaceTraders unavailable: circuit breaker open" } };

const reply = (status: number, extra: Partial<FakeResponse> = {}): FakeResponse => ({
  status,
  body: JSON.stringify({ status }),
  ...extra,
});
const ok = reply(200);
const down = reply(503);

type App = ReturnType<ReturnType<typeof useHarness>["app"]>;

/** Short enough to wait out, long enough that a slow runner still gets a local request in before they end. */
const FAST = { coolDownMs: 1_000, attemptTimeoutMs: 1_000 };
/** For tests that never wait out the cool-down: it keeps its real length, so nothing races its end. */
const FAST_TIMEOUT = { attemptTimeoutMs: FAST.attemptTimeoutMs };
const afterCoolDown = () => sleep(FAST.coolDownMs + 50);

/** supertest sends only once somebody awaits; this sends now. */
const start = (test: request.Test) => test.then((res) => res);

async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await sleep(5);
  }
  throw new Error("condition never came true");
}

const messageOf = (res: request.Response) => (res.body as { error: { message: string } }).error.message;

/** `times` writes, so one upstream attempt each. */
async function post(app: App, times: number) {
  let last!: request.Response;
  for (let i = 0; i < times; i++) last = await request(app).post("/proxy/my/ships");
  return last;
}

describe("circuit breaker", () => {
  const harness = useHarness();
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    error = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  const upstreamCalls = () => harness.spaceTraders.requests.length;

  it("opens on the 10th failed attempt in a row and then answers 503 without calling anyone", async () => {
    const app = harness.app();
    harness.spaceTraders.respondWith(down, down, down, down, down, down, down, down, down, ok, down);

    await post(app, 9);
    await post(app, 1); // a success: the count starts again
    await post(app, 9);
    expect(upstreamCalls()).toBe(19);
    const tenth = await post(app, 1);
    expect(tenth.body).toEqual({ status: 503 }); // the write that opens it keeps its own answer

    const vaultCalls = harness.authService.requests.length;
    const refused = await request(app).get("/proxy/my/agent").set("Authorization", OPERATOR_BEARER);
    expect(refused.status).toBe(503);
    expect(refused.body).toEqual(OPEN_BODY);
    expect(refused.headers["retry-after"]).toBe("30");
    const root = await request(app).get("/proxy/");
    expect(root.body).toEqual(OPEN_BODY);

    expect(upstreamCalls()).toBe(20);
    expect(harness.authService.requests).toHaveLength(vaultCalls);
    expect(harness.center.requests).toHaveLength(0);
    expect((await request(app).get("/health")).status).toBe(200);
    expect((await request(app).get("/metrics")).status).toBe(200);
  });

  it("does not open on one GET whose six attempts all answer 500", async () => {
    const app = harness.app({ maxRetries: 5 });
    harness.spaceTraders.respondWith(reply(500));

    const res = await request(app).get("/proxy/my/agent");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ status: 500 });
    expect(upstreamCalls()).toBe(6);
    harness.spaceTraders.respondWith(ok);
    expect((await request(app).get("/proxy/my/agent")).status).toBe(200);
  });

  it("counts any 5xx", async () => {
    const app = harness.app();
    harness.spaceTraders.respondWith(reply(501), reply(505));

    await post(app, 10);

    expect((await post(app, 1)).body).toEqual(OPEN_BODY);
  });

  it("answers 503, not the upstream 5xx, to the read that opens it, and names the cause in the log", async () => {
    const app = harness.app();
    harness.spaceTraders.respondWith(down);
    await post(app, 9);

    const res = await request(app).get("/proxy/my/agent?page=2");

    expect(res.body).toEqual(OPEN_BODY);
    expect(upstreamCalls()).toBe(10);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0])).toContain("GET /my/agent: status 503");
    expect(String(warn.mock.calls[0])).not.toContain("page=2");
    expect(error).not.toHaveBeenCalled();
  });

  it("counts a failed attempt whose caller has left", async () => {
    const app = harness.app();
    harness.spaceTraders.respondWith(down);
    await post(app, 9);
    harness.spaceTraders.respondAfter(50);
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    const abandoned = http.request({ port, method: "POST", path: "/proxy/my/ships" });
    abandoned.on("error", () => undefined);
    abandoned.end();
    await until(() => upstreamCalls() === 10);
    abandoned.destroy();

    await until(() => warn.mock.calls.length === 1);
    expect((await post(app, 1)).body).toEqual(OPEN_BODY);
    server.closeAllConnections();
    server.close();
  });

  describe.each(["headers", "body"] as const)("an attempt stalled before the end of the %s", (stall) => {
    it("is retried for a GET", async () => {
      const app = harness.app({}, FAST);
      harness.spaceTraders.respondWith(reply(200, { stall }), ok);

      expect((await request(app).get("/proxy/my/agent")).status).toBe(200);
      expect(upstreamCalls()).toBe(2);
    });

    it("answers 502 unreachable to a POST, which is not sent again, and counts", async () => {
      const app = harness.app({}, FAST_TIMEOUT);
      harness.spaceTraders.respondWith(down);
      await post(app, 9);
      harness.spaceTraders.respondWith(reply(200, { stall }));

      const res = await post(app, 1);

      expect(res.status).toBe(502);
      expect(messageOf(res)).toMatch(/^SpaceTraders unreachable: /);
      expect(upstreamCalls()).toBe(10);
      expect((await post(app, 1)).body).toEqual(OPEN_BODY);
    });
  });

  it.each([
    ["a complete 400", reply(400)],
    ["a complete 401", reply(401)],
    ["a complete 429", reply(429)],
    ["a truncated 404", reply(404, { truncated: true })],
    ["a stalled 404", reply(404, { stall: "body" })],
  ])("starts the count again after %s", async (_name, answered) => {
    const app = harness.app({ maxRetries: 0 }, FAST_TIMEOUT);
    harness.spaceTraders.respondWith(down);
    await post(app, 9);
    harness.spaceTraders.respondWith(answered);
    await post(app, 1);
    harness.spaceTraders.respondWith(down);
    await post(app, 9);

    harness.spaceTraders.respondWith(ok);
    expect((await post(app, 1)).status).toBe(200);
  });

  it("neither counts nor resets on the gateway's own answers, abandoned requests or unbuildable ones", async () => {
    const { app, stop } = harness.gateway({ authServiceTokenCacheMs: 0, rateLimitRps: 1, rateLimitBurst: 9 });
    harness.spaceTraders.respondWith(down);
    await post(app, 9);

    harness.authService.respondWith({ status: 503, body: {} });
    await post(app, 1); // no credential
    harness.authService.respondWith({ status: 200, body: { agentToken: "fake-agent-token" } });
    await request(app).post("/proxy/my/ships").send("x".repeat(5 * 1024 * 1024 + 1)); // 413
    const unbuildable = await request(app).get("/proxy/my/agent").send("body");
    expect(unbuildable.status).toBe(502);
    expect(messageOf(unbuildable)).toMatch(/^SpaceTraders proxy failed: /);
    const abandoned = request(app).post("/proxy/my/ships").timeout(20);
    await expect(abandoned).rejects.toThrow(/Timeout/);

    expect(upstreamCalls()).toBe(9);
    expect((await post(app, 1)).body).toEqual({ status: 503 }); // the 10th: not reset
    expect((await post(app, 1)).body).toEqual(OPEN_BODY); // and nothing above counted: it opened only now
    stop();
  });

  it("refuses queued and sleeping requests at once, but relays a write already in flight", async () => {
    const app = harness.app({ rateLimitRps: 0.1, rateLimitBurst: 11, retryBaseMs: 20_000 });
    harness.spaceTraders.respondWith(down);
    const sleeping = start(request(app).get("/proxy/my/agent")); // token 1, then backs off
    await until(() => upstreamCalls() === 1);
    harness.spaceTraders.respondAfter(1500); // still in flight when the breaker opens
    harness.spaceTraders.respondWith(ok, down);
    const inFlight = start(request(app).post("/proxy/my/ships/A/purchase")); // token 2
    await until(() => upstreamCalls() === 2);
    harness.spaceTraders.respondAfter(0);
    await post(app, 8); // tokens 3 to 10: nine failures so far
    harness.spaceTraders.respondAfter(300);
    const tenth = start(request(app).post("/proxy/my/ships")); // token 11
    await until(() => upstreamCalls() === 11);
    const queued = start(request(app).post("/proxy/my/ships"));
    await until(async () => (await request(app).get("/metrics")).text.includes('"background":{"depth":1,'));

    expect((await queued).body).toEqual(OPEN_BODY);
    expect((await sleeping).body).toEqual(OPEN_BODY);
    await tenth;
    expect((await inFlight).status).toBe(200);
    expect(upstreamCalls()).toBe(11);
  });

  it("lets one probe through after the cool-down, and closes on its answer", async () => {
    const app = harness.app({}, FAST);
    harness.spaceTraders.respondWith(down);
    await post(app, 10);
    await afterCoolDown();
    harness.spaceTraders.respondWith(ok);
    harness.spaceTraders.respondAfter(50);

    const both = await Promise.all([request(app).get("/proxy/my/agent"), request(app).get("/proxy/my/agent")]);

    expect(both.map((res) => res.status).sort()).toEqual([200, 503]);
    expect(both.find((res) => res.status === 503)?.headers["retry-after"]).toBe("1");
    expect(upstreamCalls()).toBe(11);
    expect((await request(app).get("/proxy/my/agent")).status).toBe(200);
  });

  it.each(["get", "post"] as const)("gives a failed %s probe one attempt and opens for a new cool-down", async (method) => {
    const app = harness.app({}, FAST);
    harness.spaceTraders.respondWith(down);
    await post(app, 10);
    await afterCoolDown();

    const probe = await request(app)[method]("/proxy/my/agent");

    expect(probe.status).toBe(503);
    expect(probe.body).toEqual(method === "get" ? OPEN_BODY : { status: 503 });
    expect(upstreamCalls()).toBe(11);
    expect((await post(app, 1)).body).toEqual(OPEN_BODY);
    await afterCoolDown();
    harness.spaceTraders.respondWith(ok);
    expect((await post(app, 1)).status).toBe(200);
  });

  it("leaves the probe to the next request when a candidate has no credential or no caller", async () => {
    const app = harness.app({ authServiceTokenCacheMs: 0 }, FAST);
    harness.spaceTraders.respondWith(down);
    await post(app, 10);
    await afterCoolDown();
    harness.spaceTraders.respondWith(ok);

    harness.authService.respondWith({ status: 503, body: {} });
    expect(messageOf(await post(app, 1))).toBe("SpaceTraders credential not configured");
    harness.authService.respondWith({ status: 200, body: { agentToken: "fake-agent-token" } });
    harness.authService.respondAfter(50);
    await expect(request(app).post("/proxy/my/ships").timeout(20)).rejects.toThrow(/Timeout/);
    harness.authService.respondAfter(0);

    expect((await post(app, 1)).status).toBe(200);
    expect(upstreamCalls()).toBe(11);
  });

  it("lets a probe answered 429 retry", async () => {
    const app = harness.app({}, FAST);
    harness.spaceTraders.respondWith(down);
    await post(app, 10);
    await afterCoolDown();
    harness.spaceTraders.respondWith(reply(429), ok);

    expect((await request(app).post("/proxy/my/ships")).status).toBe(200);
    expect(upstreamCalls()).toBe(12);
  });

  it("is closed by the time a probe answered 401 refreshes the token, so the vault can poll through it", async () => {
    const { app, stop } = harness.gateway({ authServiceTokenCacheMs: 60_000 }, FAST);
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    harness.spaceTraders.respondWith(down);
    await post(app, 10);
    await afterCoolDown();
    harness.spaceTraders.respondWith(reply(401), ok);
    harness.authService.respondWith({ status: 200, body: { agentToken: "new-agent-token" } });
    let polled = 0;
    harness.authService.beforeAnswer = async () => {
      polled = (await fetch(`http://127.0.0.1:${String(port)}/proxy/`)).status;
    };

    const res = await request(app).post("/proxy/my/ships");

    expect(res.status).toBe(200);
    expect(polled).toBe(200);
    server.closeAllConnections();
    server.close();
    stop();
  });

  describe("a body that dies mid-read", () => {
    it("still retries a GET answered 503", async () => {
      harness.spaceTraders.respondWith(reply(503, { truncated: true }), ok);

      expect((await request(harness.app()).get("/proxy/my/agent")).status).toBe(200);
    });

    it("still retries a POST answered 429", async () => {
      harness.spaceTraders.respondWith(reply(429, { truncated: true }), ok);

      expect((await request(harness.app()).post("/proxy/my/ships")).status).toBe(200);
      expect(upstreamCalls()).toBe(2);
    });

    it("answers proxy failed to a POST answered 200, sends it once, and counts it", async () => {
      const app = harness.app();
      harness.spaceTraders.respondWith(down);
      await post(app, 9);
      harness.spaceTraders.respondWith(reply(200, { truncated: true }));

      const res = await post(app, 1);

      expect(res.status).toBe(502);
      expect(messageOf(res)).toMatch(/^SpaceTraders proxy failed: /);
      expect(upstreamCalls()).toBe(10);
      expect((await post(app, 1)).body).toEqual(OPEN_BODY);
    });
  });
});
