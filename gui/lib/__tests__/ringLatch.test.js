// Tests for the ring-dry latch.
//
// The clock and the timezone both get stubbed, so a "midnight Pacific" rollover
// costs nothing and the suite reads the same in any timezone the machine
// happens to sit in.
"use strict";

const { RingLatch, quotaDay, msUntilQuotaReset, accountOf } = require("../ringLatch");

let pass = 0;
let fail = 0;
function ok(label, condition, detail) {
  if (condition) {
    pass++;
    console.log(`  ok   ${label}`);
  } else {
    fail++;
    console.log(`  FAIL ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
  }
}

// Fixed instants, expressed in UTC, chosen around a Pacific midnight.
// 2026-08-27 07:00Z = 2026-08-27 00:00 PDT (UTC-7)
const PDT_MIDNIGHT_AUG27 = Date.parse("2026-08-27T07:00:00Z");
const HOUR = 3600000;

let clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;   // noon Pacific, 2026-08-27
const make = () => new RingLatch({ now: () => clock });

console.log("\n== the quota day follows Pacific, not UTC ==");
{
  // 2026-08-28 06:00Z is still 2026-08-27 in Pacific (23:00 PDT).
  ok("late UTC evening still reads as the previous Pacific day",
    quotaDay(Date.parse("2026-08-28T06:00:00Z")) === "2026-08-27",
    quotaDay(Date.parse("2026-08-28T06:00:00Z")));
  ok("an hour later the Pacific date rolls",
    quotaDay(Date.parse("2026-08-28T07:30:00Z")) === "2026-08-28",
    quotaDay(Date.parse("2026-08-28T07:30:00Z")));
  const left = msUntilQuotaReset(Date.parse("2026-08-27T19:00:00Z")); // noon PDT
  ok("roughly twelve hours left at Pacific noon",
    Math.abs(left - 12 * HOUR) < 60000, Math.round(left / 60000) + "m");
}

console.log("\n== one dry key is not a dry ring ==");
{
  clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;
  const latch = make();
  ok("refuses to latch on one key", latch.consider({ keysDry: 1, ringSize: 13 }) === false);
  ok("not dry", latch.dry() === false);
  ok("describes room", /has room/.test(latch.describe()), latch.describe());
}

console.log("\n== a per-minute 429 never latches, however many keys saw it ==");
{
  clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;
  const latch = make();
  ok("short retryDelay means the minute ceiling, and waiting works",
    latch.consider({ keysDry: 13, sawMinuteLimit: true, ringSize: 13 }) === false);
  ok("not dry", latch.dry() === false);
}

console.log("\n== a walked-out ring latches for the rest of the Pacific day ==");
{
  clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;
  const latch = make();
  ok("latches", latch.consider({ keysDry: 13, ringSize: 13 }) === true);
  ok("dry", latch.dry() === true);
  ok("counted one trip", latch.trips === 1);
  ok("names the reason and the reset", /13 keys answered 429/.test(latch.describe()), latch.describe());
  ok("says midnight Pacific", /midnight Pacific/.test(latch.describe()));

  ok("a second walk the same day does not re-latch",
    latch.consider({ keysDry: 13, ringSize: 13 }) === false);
  ok("still one trip", latch.trips === 1, latch.trips);

  // Eleven hours later — 23:00 Pacific, same quota day.
  clock += 11 * HOUR;
  ok("still dry an hour before the reset", latch.dry() === true);
  ok("about an hour left", Math.abs(latch.resetsInMs() - HOUR) < 120000,
    Math.round(latch.resetsInMs() / 60000) + "m");
}

console.log("\n== midnight Pacific lifts it with no timer and no restart ==");
{
  clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;
  const latch = make();
  latch.consider({ keysDry: 13, ringSize: 13 });
  ok("dry before", latch.dry() === true);

  clock += 13 * HOUR;                 // 01:00 Pacific the next day
  ok("lifted on its own", latch.dry() === false);
  ok("forgot the day it latched on", latch.latchedDay === null);
  ok("describes room again", /has room/.test(latch.describe()));

  // And it can latch again on the new day.
  ok("latches again the next day", latch.consider({ keysDry: 13, ringSize: 13 }) === true);
  ok("counted a second trip", latch.trips === 2, latch.trips);
}

console.log("\n== a reply clears it at once ==");
{
  clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;
  const latch = make();
  latch.consider({ keysDry: 13, ringSize: 13 });
  ok("dry", latch.dry() === true);
  latch.clear();
  ok("cleared", latch.dry() === false);
  ok("report agrees", latch.report().dry === false);
}

console.log("\n== what it saves on the run that produced it ==");
{
  clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;
  const latch = make();
  const RING = 13;
  // Five days, three rounds: fifteen calls, each walking the ring.
  let requests = 0;
  for (let call = 0; call < 15; call++) {
    if (latch.dry()) continue;                 // refused before spending anything
    requests += RING;                          // one request per key, all dry
    latch.consider({ keysDry: RING, ringSize: RING });
  }
  ok("walks the ring exactly once", requests === RING, requests);
  ok("rather than fifteen times", requests < 15 * RING);
  ok("saved 182 requests", (15 * RING) - requests === 182, (15 * RING) - requests);
}


console.log("\n== accounts, not keys: Google meters per PROJECT ==");
{
  ok("strips a #2 suffix", accountOf("sanders.llc147 #2") === "sanders.llc147", accountOf("sanders.llc147 #2"));
  ok("strips a mail domain", accountOf("sanders.llc147@gmail.com") === "sanders.llc147", accountOf("sanders.llc147@gmail.com"));
  ok("both spellings collapse to one account",
    accountOf("sanders.llc147 #2") === accountOf("sanders.llc147@gmail.com"));
  ok("genuinely different accounts stay apart",
    accountOf("d.j.wright177@gmail.com") !== accountOf("d.j.wright1772@gmail.com"));
  ok("an unlabelled key answers empty", accountOf(null) === "" && accountOf("") === "");
}

console.log("\n== two keys of ONE account do not make a dry ring ==");
{
  clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;
  const latch = make();
  // Google meters the free tier per PROJECT, so `sanders.llc147@gmail.com` and
  // `sanders.llc147 #2` draw on one pool. Both going dry is ONE project out of
  // room, not two, and latching there would refuse while eleven keys had room.
  ok("refuses on one account, however many of its keys",
    latch.consider({ accountsDry: 1, keysDry: 2, ringSize: 13 }) === false);
  ok("still has room", latch.dry() === false);

  ok("two real accounts do latch",
    latch.consider({ accountsDry: 2, keysDry: 4, ringSize: 13 }) === true);
  ok("names accounts AND keys so the count stays checkable",
    /2 accounts \(4 keys\)/.test(latch.describe()), latch.describe());
}

console.log("\n== an unlabelled ring still works on the weaker key evidence ==");
{
  clock = PDT_MIDNIGHT_AUG27 + 12 * HOUR;
  const latch = make();
  ok("falls back to keys when no account count is given",
    latch.consider({ keysDry: 5, ringSize: 13 }) === true);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
