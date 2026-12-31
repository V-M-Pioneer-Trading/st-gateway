import request from "supertest";
import { sleep, useHarness } from "../testSupport/gatewayHarness";
import type { FakeResponse } from "../testSupport/fakeSpaceTraders";

/**
 * meta#461: a 401 and a 429 are decided by their status, so a body that stalls
 * after the headers must not turn them into a network failure.
 */

const stalled = (status: number, headers?: Record<string, string>): FakeResponse => ({
  status,
  body: '{"error":',
  stall: "body",
  headers,
});
const ok: FakeResponse = { status: 200, body: JSON.stringify({ data: "ok" }) };
const twoTokens = [
  { status: 200, body: { agentToken: "old" } },
  { status: 200, body: { agentToken: "new" } },
];

/** The fake sees the close a moment after the gateway has answered. */
const closes = async () => { await sleep(50); };

jest.setTimeout(15_000);

describe("a 401 or 429 whose body stalls", () => {
  const gw = useHarness();

  it("401 on a write: refreshes the token and tries again, closing the stalled connection", async () => {
    gw.authService.respondWith(...twoTokens);
    gw.spaceTraders.respondWith(stalled(401), ok);
    const res = await request(gw.app()).post("/proxy/my/ships/X/purchase").send({ units: 1 });
    expect(res.status).toBe(200);
    expect(gw.spaceTraders.requests.map((r) => r.authorization)).toEqual(["Bearer old", "Bearer new"]);
    await closes();
    expect(gw.spaceTraders.stallsClosed).toBe(1);
  });

  it("429 on a write: retried, waiting as long as Retry-After asks", async () => {
    gw.spaceTraders.respondWith(stalled(429, { "retry-after": "2" }), ok);
    const res = await request(gw.app()).post("/proxy/my/ships/X/sell").send({ units: 1 });
    expect(res.status).toBe(200);
    const [first, second] = gw.spaceTraders.requests;
    expect(second.receivedAt - first.receivedAt).toBeGreaterThanOrEqual(2900);
  });

  it("429 to the last retry: relays the status and the rate-limit headers", async () => {
    gw.spaceTraders.respondWith(stalled(429, { "retry-after": "0", "x-ratelimit-reset": "soon" }));
    const res = await request(gw.app({ maxRetries: 1 })).post("/proxy/my/ships/X/sell");
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("0");
    expect(res.headers["x-ratelimit-reset"]).toBe("soon");
    expect(res.body).toEqual({ error: { message: "SpaceTraders answered 429, but its body did not arrive" } });
    expect(gw.spaceTraders.requests).toHaveLength(2);
    await closes();
    expect(gw.spaceTraders.stallsClosed).toBe(2);
  });

  it("401 twice: relays it after one refresh, no loop", async () => {
    gw.authService.respondWith(...twoTokens);
    gw.spaceTraders.respondWith(stalled(401));
    const res = await request(gw.app()).post("/proxy/my/ships/X/sell");
    expect(res.status).toBe(401);
    expect(gw.spaceTraders.requests).toHaveLength(2);
  });

  it("is still acted on when the attempt's own timeout ends the body first", async () => {
    gw.spaceTraders.respondWith(stalled(429), ok);
    const res = await request(gw.app({}, { attemptTimeoutMs: 500 })).post("/proxy/my/ships/X/sell");
    expect(res.status).toBe(200);
  });

  it.each([401, 429])("%i: counts as answered for the circuit breaker", async (status) => {
    gw.spaceTraders.respondWith(stalled(status));
    const app = gw.app({ maxRetries: 0 }, { attemptTimeoutMs: 200 });
    for (let i = 0; i < 11; i++) expect((await request(app).get("/proxy/my/agent")).status).toBe(status);
  });

  it.each([200, 403])("%i keeps the old rule: a write is not sent twice", async (status) => {
    gw.spaceTraders.respondWith(stalled(status), ok);
    const res = await request(gw.app({}, { attemptTimeoutMs: 1500 })).post("/proxy/my/ships/X/purchase");
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: { message: expect.stringMatching(/^SpaceTraders unreachable/) as string } });
    expect(gw.spaceTraders.requests).toHaveLength(1);
  });
});
