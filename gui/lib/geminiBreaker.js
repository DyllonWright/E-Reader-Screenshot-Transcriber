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
// TWO WAYS TO REACH THAT VERDICT, because two kinds of evidence arrive.
//
// A fault carrying no HTTP status is ambiguous — it could be this key, this
// machine, this minute — so it needs several DIFFERENT keys to agree before it
// means anything about the model. A count alone cannot tell a dead model from
// one unlucky key, and tripping on one key's bad run would break a pipeline
// whose entire premise involves rotating away from bad keys.
//
// A 5xx is not ambiguous. The server named itself, and on 2026-09-09 waiting
// for corroboration that could never arrive cost a whole run — see
// `DEFAULT_SATURATION_THRESHOLD` below.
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

// Server-side (5xx) failures against ONE model that open the breaker on their
// own, however few keys saw them.
//
// The distinct-key rule above cannot fire during the outage it was written for,
// and 2026-09-09 proved it: six Constellation calls, forty-odd requests, every
// one `503 high demand`, and the breaker never opened — so the chain never
// stepped past the primary and the fallbacks sat unreachable in exactly the
// outage they exist for. The mechanism is plain in the telemetry: `rotations 0`
// on all six. A 503 classifies TRANSIENT, transient never rotates a key, and a
// ring that never rotates offers exactly ONE distinct key. Three was
// unreachable by construction.
//
// The rule was right about the AMBIGUOUS case and wrong to apply it to every
// case. A 5xx describes the SERVER: a dry key answers 429, a revoked key
// answers 403, and Google's own text here names the model — "this model is
// currently experiencing high demand". No key attribution exists to be confused
// about, so one key's evidence is the endpoint's evidence.
//
// Three, because the retry schedule waits 15s then 30s: the third 5xx lands
// about 45 seconds in, and the call steps to a fallback there instead of
// spending its full ten minutes learning the same fact seven more times.
//
// Faults carrying NO status — a dropped socket, a DNS failure, `fetch failed` —
// stay on the distinct-key path deliberately. Those really can belong to this
// machine rather than to the model, and tripping every model in the chain on
// one flaky minute of local network would abandon a run that only needed to
// wait.
const DEFAULT_SATURATION_THRESHOLD = 3;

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
    saturationThreshold = DEFAULT_SATURATION_THRESHOLD,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    now = () => Date.now(),
  } = {}) {
    this.failureThreshold = failureThreshold;
    this.distinctKeys = distinctKeys;
    this.saturationThreshold = saturationThreshold;
    this.cooldownMs = cooldownMs;
    this.now = now;

    this.failures = 0;
    // Of those failures, the ones the SERVER owned up to with a 5xx. Counted
    // apart from `failures` because only these carry no key attribution, and so
    // only these may open the breaker without the distinct-key corroboration.
    this.serverFailures = 0;
    this.keys = new Set();
    this.openedAt = null;
    this.trips = 0;
    this.lastReason = null;

    // The half-open probe belongs to ONE caller. Four days run concurrently in
    // a Constellation Run, and without this they all see `blocked() === false`
    // the instant the cooldown expires and fire together — a thundering herd
    // that spends four requests to answer a one-request question, against the
    // model that just refused everyone.
    this.probeClaimedAt = null;
  }

  /**
   * Milliseconds a claimed probe may hold the slot before another caller may
   * take it. A caller can die between claiming and reporting — a thrown
   * non-transient error, a closed stream — and a slot that never released
   * would leave the breaker blocked for good.
   */
  get probeLeaseMs() {
    return Math.max(60000, this.cooldownMs);
  }

  probeHeld() {
    if (this.probeClaimedAt === null) return false;
    if (this.now() - this.probeClaimedAt >= this.probeLeaseMs) {
      this.probeClaimedAt = null;      // lease expired; the slot is free again
      return false;
    }
    return true;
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
    const serverSide = typeof status === "number" && status >= 500 && status <= 599;
    if (serverSide) this.serverFailures += 1;

    // The probe the cooldown allowed just came back 503 too. Restart the
    // window rather than leaving the breaker half-open, or every subsequent
    // request reads as another probe and the breaker stops breaking.
    if (this.state() === HALF_OPEN) {
      this.openedAt = this.now();
      this.probeClaimedAt = null;      // the probe answered, badly; free the slot
      this.trips += 1;
      this.lastReason =
        `a check request still failed${status ? ` (${status})` : ""} after ${this.failures} failures across ${this.keys.size} keys`;
      return true;
    }

    if (this.openedAt !== null) return false;

    // The model said so itself, repeatedly. No second key needed to confirm a
    // fact the server stated.
    if (this.serverFailures >= this.saturationThreshold) {
      this.openedAt = this.now();
      this.trips += 1;
      this.lastReason =
        `${this.serverFailures} server-side failures${status ? ` (${status})` : ""} in a row — the model is saturated, not the key`;
      return true;
    }

    if (this.failures >= this.failureThreshold &&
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
    this.serverFailures = 0;
    this.keys.clear();
    this.openedAt = null;
    this.lastReason = null;
    this.probeClaimedAt = null;
  }

  state() {
    if (this.openedAt === null) return CLOSED;
    return (this.now() - this.openedAt) >= this.cooldownMs ? HALF_OPEN : OPEN;
  }

  /**
   * True while this caller should send nothing.
   *
   * Pure — asking never claims anything, so `report()` and `describe()` can
   * ask freely. OPEN blocks everyone; HALF_OPEN blocks everyone EXCEPT while
   * the single probe slot sits unclaimed.
   */
  blocked() {
    const state = this.state();
    if (state === OPEN) return true;
    if (state === HALF_OPEN) return this.probeHeld();
    return false;
  }

  /**
   * Take the right to send, claiming the probe slot when half-open.
   *
   * The gate a caller uses immediately before a request, as opposed to
   * `blocked()`, which only reports. Two callers arriving together get
   * different answers here, which is the entire point.
   */
  admit() {
    const state = this.state();
    if (state === OPEN) return false;
    if (state === CLOSED) return true;
    if (this.probeHeld()) return false;
    this.probeClaimedAt = this.now();
    return true;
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

  /**
   * Carry another breaker's judgement onto this one.
   *
   * Rebuilding the chain (a fresh discovery, or the Check now button) used to
   * construct new breakers, which silently forgave every model the old ones had
   * just watched fail — a known-dead model became eligible again the moment
   * anyone re-probed. State earned by observation should survive the rebuild.
   */
  adopt(other) {
    if (!other) return this;
    this.failures = other.failures;
    this.serverFailures = other.serverFailures || 0;
    this.keys = new Set(other.keys);
    this.openedAt = other.openedAt;
    this.trips = other.trips;
    this.lastReason = other.lastReason;
    this.probeClaimedAt = other.probeClaimedAt;
    return this;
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

  /**
   * The model to send to, taking the right to send it.
   *
   * `current()` reports; this one commits. When the chain has stepped down to a
   * half-open model, exactly one concurrent caller gets a model back and the
   * rest get null — so a recovering model receives one probe rather than one
   * per day in flight.
   */
  admit() {
    for (const model of this.models) {
      const breaker = this.breakers.get(model);
      if (breaker.blocked()) continue;
      if (breaker.admit()) {
        this.lastServed = model;
        return model;
      }
    }
    return null;
  }

  /**
   * Take over the judgement of a previous chain, model by model.
   *
   * A rebuild that forgot this would hand every model a clean breaker, which
   * reads as "all healthy" seconds after several of them proved otherwise.
   * Models the new chain does not carry are simply dropped with their state,
   * which is correct — they are no longer reachable.
   */
  adoptFrom(other) {
    if (!other || !other.breakers) return this;
    for (const [model, breaker] of this.breakers) {
      const previous = other.breakers.get(model);
      if (previous) breaker.adopt(previous);
    }
    return this;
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
  DEFAULT_SATURATION_THRESHOLD,
  DEFAULT_COOLDOWN_MS,
};
