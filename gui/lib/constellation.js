// gui/lib/constellation.js
//
// Run many days through Step 2 at once — the scheduler half, and only that
// half.
//
// The problem it answers, stated the way the owner stated it on 2026-08-27:
// Gemini turned unreliable, `generateContentWithRetry` waits out a 503 for ten
// minutes, and a queue of ready days run one at a time means ten minutes of
// silence before a single failure surfaces. Firing the days concurrently costs
// nothing extra — `geminiPace.reserve` already spaces every call twelve seconds
// apart no matter who asks — so the wait for one day's reply overlaps every
// other day's work instead of blocking it.
//
// THIS MODULE KNOWS NOTHING ABOUT GEMINI, OCR, or the filesystem. It takes a
// list of dates and a `runOne(date, round)` that returns a promise, and it owns
// three decisions:
//
//   - HOW MANY run at once (`maxInFlight`)
//   - WHAT HAPPENS when one rejects (queue it for the next round)
//   - WHEN TO STOP (`rounds`, default 3 — the owner's "three entire rounds,
//     thirty minutes, then fall out and say try again later")
//
// Keeping those three away from the Gemini call is what lets `npm test` drive a
// 503 spike, a fatal reply, and a cancelled run in milliseconds instead of
// thirty real minutes.
"use strict";

// Days attempted at the same time. The twelve-second pace gate serializes the
// STARTS regardless, so this number does not control the request rate — it
// controls how many replies the run waits on concurrently, and therefore how
// much work a single 503 can stall.
const DEFAULT_MAX_IN_FLIGHT = 4;

// Full passes over the days that still have not landed. Each pass already
// carries the ten-minute patience budget inside `runOne`, so three of them
// spans roughly thirty minutes of trying before the run reports defeat.
const DEFAULT_ROUNDS = 3;

/**
 * Mark an error as one no further round will fix.
 *
 * A 400, a safety block, or a ring with no keys left returns the same answer on
 * round 3 as on round 1. Retrying those spends thirty minutes to reprint a
 * message the first attempt already had.
 */
function markFatal(error) {
  if (error && typeof error === "object") error.noRetry = true;
  return error;
}

class ConstellationRun {
  /**
   * @param {object}   opts
   * @param {string[]} opts.dates        dates to run, in the order to start them
   * @param {Function} opts.runOne       async (date, round) => result; rejects to retry
   * @param {Function} [opts.onEvent]    receives every progress event
   * @param {number}   [opts.maxInFlight]
   * @param {number}   [opts.rounds]
   */
  constructor({ dates, runOne, onEvent = null, maxInFlight = DEFAULT_MAX_IN_FLIGHT, rounds = DEFAULT_ROUNDS }) {
    this.dates = Array.from(dates || []);
    this.runOne = runOne;
    this.onEvent = onEvent;
    this.maxInFlight = Math.max(1, Math.min(this.dates.length || 1, maxInFlight));
    this.rounds = Math.max(1, rounds);

    this.succeeded = new Map();   // date -> whatever runOne resolved with
    this.failed = new Map();      // date -> { error, rounds, fatal }
    this.cancelled = false;
    this.roundsUsed = 0;
  }

  emit(kind, payload = {}) {
    if (this.onEvent) this.onEvent({ kind, ...payload });
  }

  /**
   * Stop starting new days.
   *
   * Days already in flight finish — a Gemini call is already paid for, and
   * throwing its reply away would only make the resume file poorer. What this
   * prevents is a closed browser tab leaving thirty minutes of scheduled calls
   * running against the quota with nobody reading them.
   */
  cancel() {
    this.cancelled = true;
    this.emit("cancelled", { pending: this.pending().length });
  }

  /** Dates with neither a result nor a verdict yet. */
  pending() {
    return this.dates.filter((d) => !this.succeeded.has(d) && !this.failed.has(d));
  }

  async start() {
    if (this.dates.length === 0) {
      this.emit("finished", this.summary());
      return this.summary();
    }

    // Days still owed an attempt, kept in the caller's order so the log reads
    // chronologically rather than in whatever order the pool drained.
    let queueOrder = [...this.dates];
    const attemptsByDate = new Map(this.dates.map((d) => [d, 0]));

    for (let round = 1; round <= this.rounds && queueOrder.length > 0 && !this.cancelled; round++) {
      this.roundsUsed = round;
      this.emit("round-start", { round, rounds: this.rounds, dates: [...queueOrder] });

      const queue = [...queueOrder];
      const retryNext = new Set();

      const worker = async () => {
        while (queue.length > 0 && !this.cancelled) {
          const date = queue.shift();
          const attempt = (attemptsByDate.get(date) || 0) + 1;
          attemptsByDate.set(date, attempt);
          const startedAt = Date.now();
          this.emit("date-start", { date, round, attempt });
          try {
            const result = await this.runOne(date, round);
            this.succeeded.set(date, result);
            this.emit("date-done", { date, round, attempt, ms: Date.now() - startedAt, result });
          } catch (error) {
            const ms = Date.now() - startedAt;
            const fatal = Boolean(error && error.noRetry);
            const lastRound = round >= this.rounds;
            if (fatal || lastRound) {
              this.failed.set(date, { error, rounds: attempt, fatal });
              this.emit("date-failed", { date, round, attempt, ms, error, fatal, final: true });
            } else {
              retryNext.add(date);
              this.emit("date-failed", { date, round, attempt, ms, error, fatal: false, final: false });
            }
          }
        }
      };

      const width = Math.max(1, Math.min(this.maxInFlight, queue.length));
      await Promise.all(Array.from({ length: width }, () => worker()));

      // A cancel mid-round leaves days in `queue` that never started. They are
      // neither done nor failed, and `summary()` reports them as skipped.
      queueOrder = this.dates.filter((d) => retryNext.has(d));
      this.emit("round-end", {
        round,
        succeeded: this.succeeded.size,
        retrying: queueOrder.length,
        failed: this.failed.size
      });
    }

    const summary = this.summary();
    this.emit("finished", summary);
    return summary;
  }

  summary() {
    const skipped = this.pending();
    return {
      succeeded: this.dates.filter((d) => this.succeeded.has(d)),
      failed: this.dates
        .filter((d) => this.failed.has(d))
        .map((d) => {
          const entry = this.failed.get(d);
          return {
            date: d,
            rounds: entry.rounds,
            fatal: entry.fatal,
            message: (entry.error && entry.error.message) || String(entry.error)
          };
        }),
      skipped,
      roundsUsed: this.roundsUsed,
      rounds: this.rounds,
      cancelled: this.cancelled
    };
  }
}

module.exports = {
  ConstellationRun,
  markFatal,
  DEFAULT_MAX_IN_FLIGHT,
  DEFAULT_ROUNDS
};
