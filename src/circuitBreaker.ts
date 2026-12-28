/**
 * @file One breaker for all SpaceTraders calls (meta#138). After
 * FAILURE_THRESHOLD failed attempts in a row it refuses every request for
 * COOL_DOWN_MS, then lets one probe through: an answered probe closes it, a
 * failed one opens it again.
 *
 * It knows nothing of HTTP: the caller says whether an attempt failed, and
 * turns a BreakerOpenError into its answer.
 */

import { setMaxListeners } from "node:events";

export const FAILURE_THRESHOLD = 10;
export const COOL_DOWN_MS = 30_000;
export const UPSTREAM_TIMEOUT_MS = 30_000;

export class BreakerOpenError extends Error {
  constructor(private readonly remainingMs: () => number) {
    super("circuit breaker open");
    this.name = "BreakerOpenError";
  }

  /** Cool-down left, rounded up, at least 1 — also while a probe is out. */
  get retryAfterSeconds(): number {
    return Math.max(1, Math.ceil(this.remainingMs() / 1000));
  }
}

/** One per inbound request. */
export interface Admission {
  /** Aborts, with a BreakerOpenError, when this request is refused. Read it anew for every wait. */
  readonly signal: AbortSignal;
  /**
   * Runs one upstream exchange, aborting it through `timeout` after
   * UPSTREAM_TIMEOUT_MS. `failure` names what went wrong, or is null; a
   * thrown error is a failure too, and comes back as `error`. Rejects only
   * with BreakerOpenError, and then `exchange` was not called.
   */
  attempt<T>(
    label: string,
    exchange: (timeout: AbortSignal) => Promise<{ failure: string | null; value: T }>,
  ): Promise<{ value: T } | { error: unknown }>;
}

export function createCircuitBreaker({ coolDownMs = COOL_DOWN_MS, attemptTimeoutMs = UPSTREAM_TIMEOUT_MS } = {}) {
  let failures = 0;
  /** null while closed. */
  let openUntil: number | null = null;
  let probing = false;
  /** How often it has opened: an attempt that began before the last opening no longer counts. */
  let openings = 0;

  const remainingMs = () => (openUntil === null ? 0 : openUntil - performance.now());

  const newController = () => {
    const controller = new AbortController();
    // Every queued and sleeping request listens on this one signal.
    setMaxListeners(0, controller.signal);
    return controller;
  };
  /** Its signal is shared by everyone admitted since the last refusal. */
  let admitted = newController();
  const refuseAdmitted = () => {
    admitted.abort(new BreakerOpenError(remainingMs));
    admitted = newController();
  };

  function record(failure: string | null, label: string) {
    if (failure === null) {
      failures = 0;
      if (openUntil !== null) {
        openUntil = null;
        probing = false;
        console.warn(`st-gateway: circuit breaker closed, ${label} was answered`);
      }
      return;
    }
    failures += 1;
    // While open, the only attempt that still counts is the probe.
    if (openUntil === null && failures < FAILURE_THRESHOLD) return;
    failures = 0;
    openings += 1;
    openUntil = performance.now() + coolDownMs;
    probing = false;
    console.warn(`st-gateway: circuit breaker open for ${String(coolDownMs / 1000)} s after ${label}: ${failure}`);
    refuseAdmitted();
  }

  return {
    admit(): Admission {
      if (openUntil !== null && (probing || remainingMs() > 0)) throw new BreakerOpenError(remainingMs);
      let signal = admitted.signal;

      return {
        get signal() {
          return signal;
        },
        async attempt(label, exchange) {
          // From the refusal check to the call of `exchange` nothing is
          // awaited, so two requests cannot both become the probe.
          signal.throwIfAborted();
          if (openUntil !== null) {
            probing = true;
            refuseAdmitted();
            signal = admitted.signal;
          }
          const openingsBefore = openings;
          const settle = (failure: string | null) => {
            if (openings === openingsBefore) record(failure, label);
          };
          const timeout = new AbortController();
          const timer = setTimeout(() => {
            timeout.abort(new Error(`no complete answer within ${String(attemptTimeoutMs / 1000)} s`));
          }, attemptTimeoutMs);
          try {
            const { failure, value } = await exchange(timeout.signal);
            settle(failure);
            return { value };
          } catch (error) {
            settle(String(error));
            return { error };
          } finally {
            clearTimeout(timer);
          }
        },
      };
    },
  };
}

export type CircuitBreaker = ReturnType<typeof createCircuitBreaker>;
