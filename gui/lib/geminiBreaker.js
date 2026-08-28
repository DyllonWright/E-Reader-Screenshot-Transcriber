// gui/lib/geminiBreaker.js
//
// When to stop asking, because the MODEL went down rather than the request.
//
// Written 2026-08-27 from that day's telemetry. Between 19:01 and 21:48 every
// call returned `503 This model is currently experiencing high demand.` —
// twenty-five calls, eleven different keys, not one success. The retry policy
// worked exactly as designed and that was the problem: each call spent its full
// ten-minute patience across seven to eleven requests, and the run then did it
// twice more. Twenty-seven calls cost TWO HUNDRED AND SEVENTEEN requests against
// a daily target of fifty, and every one of them learned the same single fact.
//
// `geminiRetry` answers "does waiting help THIS request?" and cannot see past
// the call it lives in. This module answers the question one level up: "has the
// model stopped answering ANYONE?" — and once several keys agree that it has,
// no further waiting turns into an answer.
//
// THE DISTINCT-KEY RULE IS THE WHOLE DESIGN. A count of failures alone cannot
// tell a dead model from one unlucky key, and tripping on one key's bad run
// would break a pipeline whose entire premise involves rotating away from bad
// keys. Requiring several DIFFERENT keys to fail makes the signal mean what the
// name says: not "this key struggles" but "the endpoint refuses everyone".
"use strict";

// Transient request failures before the breaker opens. Set against the real
// numbers above: one call alone produced eight, so a threshold under that would
// trip inside a single call — which the distinct-key rule already forbids, but
// a number below the observed per-call rate would still read as a coincidence.
const DEFAULT_FAILURE_THRESHOLD = 6;

// Different keys that must ALL have failed. Three, because two can share one
// project's quota pool or one bad rotation, and three spread across a ring
// stops reading as anything but the endpoint.
const DEFAULT_DISTINCT_KEYS = 3;

// How long the breaker stays open before letting ONE request through to look.
// Two minutes: long enough that a run stops grinding, short enough that a
// person pressing the button again gets a real answer rather than a cached
// refusal. The probe costs one request, not one ten-minute call, because the
// caller re-checks `blocked()` before every wait.
const DEFAULT_COOLDOWN_MS = 120000;

const CLOSED = "closed";
const OPEN = "open";
const HALF_OPEN = "half-open";

class Breaker {
  constructor({
    failureThreshold = DEFAULT_FAILURE_THRESHOLD,
    distinctKeys = DEFAULT_DISTINCT_KEYS,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    now = () => Date.now(),
  } = {}) {
    this.failureThreshold = failureThreshold;
    this.distinctKeys = distinctKeys;
    this.cooldownMs = cooldownMs;
    this.now = now;

    this.failures = 0;
    this.keys = new Set();
    this.openedAt = null;
    this.trips = 0;
    this.lastReason = null;
  }

  /**
   * Record one transient request failure against the key that sent it.
   *
   * Called per REQUEST, not per call — the point is to notice the outage while
   * the first wave of calls still sits in its patience loop, rather than after
   * all of them have spent it.
   */
  observeFailure(keyId, status = null) {
    this.failures += 1;
    if (keyId) this.keys.add(keyId);

    // The probe the cooldown allowed just came back 503 too. Restart the
    // window rather than leaving the breaker half-open, or every subsequent
    // request reads as another probe and the breaker stops breaking.
    if (this.state() === HALF_OPEN) {
      this.openedAt = this.now();
      this.trips += 1;
      this.lastReason =
        `a check request still failed${status ? ` (${status})` : ""} after ${this.failures} failures across ${this.keys.size} keys`;
      return true;
    }

    if (this.openedAt === null &&
        this.failures >= this.failureThreshold &&
        this.keys.size >= this.distinctKeys) {
      this.openedAt = this.now();
      this.trips += 1;
      this.lastReason =
        `${this.failures} straight failures${status ? ` (${status})` : ""} across ${this.keys.size} keys`;
      return true;   // this observation is the one that tripped it
    }
    return false;
  }

  /**
   * A reply arrived. Whatever the breaker thought, it thought wrong now.
   *
   * Resets rather than decrements: the failures it counted described a model
   * that has just demonstrated it answers, so keeping any of them would carry a
   * false claim forward into the next outage's arithmetic.
   */
  observeSuccess() {
    this.failures = 0;
    this.keys.clear();
    this.openedAt = null;
    this.lastReason = null;
  }

  state() {
    if (this.openedAt === null) return CLOSED;
    return (this.now() - this.openedAt) >= this.cooldownMs ? HALF_OPEN : OPEN;
  }

  /** True while no request should go out at all. Half-open lets one through. */
  blocked() {
    return this.state() === OPEN;
  }

  /** Milliseconds until the next probe, or 0 when one may go now. */
  cooldownLeft() {
    if (this.openedAt === null) return 0;
    return Math.max(0, this.cooldownMs - (this.now() - this.openedAt));
  }

  /** The line a person reads to understand why their run stopped. */
  describe() {
    if (this.openedAt === null) return "Model answering normally.";
    const seconds = Math.ceil(this.cooldownLeft() / 1000);
    if (seconds === 0) {
      return `The model stopped answering (${this.lastReason}) — sending one request to check.`;
    }
    return `The model stopped answering: ${this.lastReason}. ` +
      `Waiting rather than spending ten more minutes per call on the same 503. ` +
      `Next check in ${seconds}s.`;
  }

  /** Clear the breaker by hand — the settings panel, or a deliberate retry. */
  reset() {
    this.observeSuccess();
  }
}


// --- The model chain -------------------------------------------------------
//
// The owner's constraint, stated 2026-08-27: "I preferred the flash-latest
// since they update it so often — I don't want it to break and have to manually
// change EVERY api thing every time."
//
// So the alias STAYS the primary. A pin would trade one maintenance burden for
// another: a pinned version withdraws (2.5-flash answered 404 the day this was
// written) and every caller needs editing again. Instead the chain keeps
// `-latest` first and steps PAST it only while its own breaker reads open,
// returning the moment the alias answers again.
//
// Each model carries its own breaker, so "the alias is saturated" never gets
// confused with "the endpoint is down". `current()` simply hands back the first
// model whose breaker is not blocking, which makes falling forward, falling
// back, and recovering all the same one line of logic.
class ModelChain {
  constructor({ models, breakerOptions = {}, now = () => Date.now() } = {}) {
    this.models = (models || []).filter(Boolean);
    if (this.models.length === 0) throw new Error("ModelChain needs at least one model");
    this.now = now;
    this.breakers = new Map(
      this.models.map((m) => [m, new Breaker({ ...breakerOptions, now })])
    );
    this.lastServed = this.models[0];
  }

  breakerFor(model) {
    return this.breakers.get(model);
  }

  /**
   * The model to send the next request to.
   *
   * The FIRST model whose breaker is not blocking — so a healthy alias always
   * wins, a saturated one gets stepped past, and a recovered one takes the lead
   * back on its own when its cooldown makes it half-open.
   *
   * Returns null only when every model in the chain has an open breaker, which
   * says something the fallbacks cannot fix.
   */
  current() {
    for (const model of this.models) {
      if (!this.breakers.get(model).blocked()) {
        this.lastServed = model;
        return model;
      }
    }
    return null;
  }

  /** True when no model in the chain will accept a request right now. */
  blocked() {
    return this.current() === null;
  }

  /** Record a transient failure against whichever model served the request. */
  observeFailure(keyId, status = null, model = null) {
    const target = model || this.lastServed;
    const breaker = this.breakers.get(target);
    if (!breaker) return false;
    return breaker.observeFailure(keyId, status);
  }

  /** A reply arrived from `model` — clear that model's suspicion. */
  observeSuccess(model = null) {
    const target = model || this.lastServed;
    const breaker = this.breakers.get(target);
    if (breaker) breaker.observeSuccess();
  }

  /** Models currently stepped past, for a log line or the settings panel. */
  skipped() {
    return this.models.filter((m) => this.breakers.get(m).blocked());
  }

  describe() {
    const active = this.current();
    const stepped = this.skipped();
    if (active === null) {
      return `Every model in the chain stopped answering (${this.models.join(", ")}). ` +
        this.breakers.get(this.models[0]).describe();
    }
    if (stepped.length === 0) return `Model ${active} answering normally.`;
    return `Stepped past ${stepped.join(", ")} — running on ${active}. ` +
      `The chain returns to ${this.models[0]} on its own once it answers again.`;
  }

  /** State for `/api/status`, one row per model. */
  report() {
    return {
      active: this.current(),
      primary: this.models[0],
      models: this.models.map((m) => {
        const b = this.breakers.get(m);
        return {
          model: m,
          state: b.state(),
          blocked: b.blocked(),
          cooldownLeftMs: b.cooldownLeft(),
          trips: b.trips
        };
      }),
      message: this.describe()
    };
  }

  reset() {
    for (const b of this.breakers.values()) b.reset();
  }
}

module.exports = {
  Breaker,
  ModelChain,
  CLOSED,
  OPEN,
  HALF_OPEN,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_DISTINCT_KEYS,
  DEFAULT_COOLDOWN_MS,
};
