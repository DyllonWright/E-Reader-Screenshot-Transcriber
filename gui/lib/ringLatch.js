// gui/lib/ringLatch.js
//
// The ring has no room left today, and nothing before tomorrow changes that.
//
// Written 2026-08-28 from a run that proved the gap. `geminiBreaker` learned to
// stop asking a MODEL that answers nobody; this learns to stop asking a RING
// with nothing left. They look alike and behave oppositely, which is why they
// sit in separate files:
//
//   a 503 clears when you wait      → the breaker probes again in two minutes
//   a daily 429 clears at midnight  → probing before then only spends requests
//
// What it costs without this. A 429 rotates rather than waits, correctly, so
// one call walks the whole ring — thirteen keys, thirteen requests — to learn
// every key is dry. Then the NEXT call walks it again. A Constellation Run over
// five days with three rounds walks it fifteen times: nearly two hundred
// requests, every one answering a question the first thirteen already settled,
// and every one counted by Google against the quota that is already gone.
//
// THE LATCH IS DATED, NOT TIMED. A cooldown would be guesswork; the free tier's
// daily counters reset at midnight Pacific, so the latch holds for exactly the
// Pacific day it was set on and lifts on its own when that date rolls. No timer
// runs, nothing needs restarting, and a server left up overnight starts asking
// again the moment asking can work.
"use strict";

// Google's free-tier daily quotas roll at midnight Pacific, which is the only
// clock that matters here — not the machine's, and not UTC.
const QUOTA_TIME_ZONE = "America/Los_Angeles";

// A 429 carrying a short `retryDelay` describes a PER-MINUTE ceiling, and that
// one really does clear by waiting. Anything at or under this reads as the
// minute limit rather than the day's, and never latches.
const MINUTE_LIMIT_CEILING_MS = 120000;

/**
 * The ACCOUNT a key label belongs to, so two keys of one project count once.
 *
 * Google meters the free tier per PROJECT, not per key — confirmed against the
 * rate-limit docs on 2026-08-28. This ring holds several keys per account, and
 * the labels say so: `sanders.llc147@gmail.com` and `sanders.llc147 #2` draw on
 * one pool. Counting those as two independent witnesses would call one project
 * running out "the ring is dry" while eleven other keys still had room.
 *
 * Strips the mail domain and any ` #2` suffix, so both spellings of one account
 * collapse to the same name. An unlabelled key answers `""`, which the Set
 * counts once — deliberately conservative, since unknown provenance should
 * never manufacture evidence.
 */
function accountOf(label) {
  if (!label) return "";
  return String(label)
    .trim()
    .toLowerCase()
    .replace(/\s*#\d+\s*$/, "")   // "name #2" -> "name"
    .replace(/@.*$/, "")            // "name@gmail.com" -> "name"
    .trim();
}

/** The calendar date in the quota's own timezone, as `YYYY-MM-DD`. */
function quotaDay(ms, timeZone = QUOTA_TIME_ZONE) {
  return new Date(ms).toLocaleDateString("en-CA", { timeZone });
}

/** Roughly how long until that date rolls, for a line someone reads. */
function msUntilQuotaReset(ms, timeZone = QUOTA_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hour12: false,
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).formatToParts(new Date(ms));
  const read = (type) => Number((parts.find((p) => p.type === type) || {}).value || 0);
  // `en-US` with hour12:false renders midnight as 24, not 00.
  const hour = read("hour") % 24;
  const intoDay = (hour * 3600 + read("minute") * 60 + read("second")) * 1000;
  return 86400000 - intoDay;
}

function humanize(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

class RingLatch {
  constructor({ now = () => Date.now(), timeZone = QUOTA_TIME_ZONE } = {}) {
    this.now = now;
    this.timeZone = timeZone;
    this.latchedDay = null;    // the quota day the ring ran out on
    this.latchedAt = null;
    this.reason = null;
    this.trips = 0;
  }

  /**
   * Decide whether a walked-out ring earns the latch.
   *
   * `keysDry` counts the DISTINCT keys that answered with a quota error during
   * one call, and `sawMinuteLimit` says whether any of them named a short
   * retry delay. Both matter: a ring walked because its keys were REVOKED says
   * nothing about tomorrow, and one dry key is not a dry ring.
   */
  consider({ accountsDry = 0, keysDry = 0, sawMinuteLimit = false, ringSize = 0 } = {}) {
    if (sawMinuteLimit) return false;          // the minute ceiling; waiting works
    // Prefer the account count when the caller knows it. Falls back to keys so
    // an older caller (or a ring with no labels) still works, just with the
    // weaker evidence it always had.
    const witnesses = accountsDry > 0 ? accountsDry : keysDry;
    if (witnesses < 2) return false;           // one project is not the ring
    if (ringSize && keysDry < Math.min(2, ringSize)) return false;

    const day = quotaDay(this.now(), this.timeZone);
    if (this.latchedDay === day) return false; // already latched today
    this.latchedDay = day;
    this.latchedAt = this.now();
    this.trips += 1;
    this.reason = accountsDry > 0
      ? `${accountsDry} account${accountsDry === 1 ? "" : "s"} (${keysDry} key${keysDry === 1 ? "" : "s"}) answered 429 with nothing left to rotate to`
      : `${keysDry} key${keysDry === 1 ? "" : "s"} answered 429 with nothing left to rotate to`;
    return true;
  }

  /** True while every key should be assumed dry for the rest of the quota day. */
  dry() {
    if (this.latchedDay === null) return false;
    if (quotaDay(this.now(), this.timeZone) !== this.latchedDay) {
      // The date rolled, so the counters rolled with it. Lifting here rather
      // than on a timer means a server left running overnight recovers without
      // anyone touching it.
      this.clear();
      return false;
    }
    return true;
  }

  /** A reply arrived, so at least one key has room. Whatever this held, it held wrongly. */
  clear() {
    this.latchedDay = null;
    this.latchedAt = null;
    this.reason = null;
  }

  resetsInMs() {
    return this.latchedDay === null ? 0 : msUntilQuotaReset(this.now(), this.timeZone);
  }

  describe() {
    if (!this.dry()) return "Key ring has room.";
    return `Every key in the ring is out of daily room (${this.reason}). ` +
      `Free-tier counters reset at midnight Pacific — about ${humanize(this.resetsInMs())} from now. ` +
      `Runs refuse until then rather than walking the ring again per call.`;
  }

  report() {
    const dry = this.dry();
    return {
      dry,
      latchedDay: this.latchedDay,
      resetsInMs: dry ? this.resetsInMs() : 0,
      trips: this.trips,
      message: this.describe()
    };
  }
}

module.exports = {
  RingLatch,
  accountOf,
  quotaDay,
  msUntilQuotaReset,
  QUOTA_TIME_ZONE,
  MINUTE_LIMIT_CEILING_MS,
};
