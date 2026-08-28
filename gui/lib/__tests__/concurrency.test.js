// Tests for the parts that only misbehave when several callers overlap.
//
// A Constellation Run puts four days in flight against ONE process-global
// breaker, chain, and latch. Node runs them on one thread, so no statement
// interleaves mid-execution — but every `await` is a place where another day
// resumes, and "check, then act" straddles exactly such a gap. These drive the
// interleavings that matter, with a stubbed clock so cooldowns cost nothing.
"use strict";

const { Breaker, ModelChain, HALF_OPEN } = require("../geminiBreaker");
const { RingLatch } = require("../ringLatch");
const { cacheIsFresh, discoverChain } = require("../modelScout");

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

let clock = 0;
const now = () => clock;
const openIt = (b, keys = ["a", "b", "c"]) => keys.forEach(k => { b.observeFailure(k, 503); b.observeFailure(k, 503); });

(async () => {

console.log("\n== the half-open probe goes to exactly ONE caller ==");
{
  clock = 0;
  const b = new Breaker({ now, cooldownMs: 120000 });
  openIt(b);
  ok("open, everyone refused", b.blocked() === true);
  ok("nobody admitted", b.admit() === false);

  clock += 120000;                       // cooldown elapses
  ok("state is half-open", b.state() === HALF_OPEN, b.state());

  // Four days wake at the same instant and all ask.
  const admitted = [b.admit(), b.admit(), b.admit(), b.admit()];
  ok("exactly one got through", admitted.filter(Boolean).length === 1, admitted);
  ok("the first asker won", admitted[0] === true, admitted);
  ok("blocked() now reports the slot as held", b.blocked() === true);
}

console.log("\n== a failed probe frees the slot and re-opens ==");
{
  clock = 0;
  const b = new Breaker({ now, cooldownMs: 120000 });
  openIt(b);
  clock += 120000;
  b.admit();
  b.observeFailure("d", 503);            // the probe came back 503
  ok("open again", b.blocked() === true);
  ok("nobody admitted while open", b.admit() === false);

  clock += 120000;                       // next window
  ok("a fresh probe is available", b.admit() === true);
}

console.log("\n== a successful probe frees the slot and closes ==");
{
  clock = 0;
  const b = new Breaker({ now, cooldownMs: 120000 });
  openIt(b);
  clock += 120000;
  b.admit();
  b.observeSuccess();
  ok("closed", b.blocked() === false);
  ok("everyone admitted again", [b.admit(), b.admit(), b.admit()].every(Boolean));
}

console.log("\n== a claimed probe cannot wedge the breaker forever ==");
{
  clock = 0;
  const b = new Breaker({ now, cooldownMs: 120000 });
  openIt(b);
  clock += 120000;
  ok("claimed", b.admit() === true);
  // That caller dies without ever reporting — a thrown fatal, a closed stream.
  ok("still held a minute later", b.admit() === false);
  clock += b.probeLeaseMs;
  ok("the lease expires and the slot returns", b.admit() === true);
}

console.log("\n== rebuilding the chain keeps what the old one learned ==");
{
  clock = 0;
  const before = new ModelChain({
    models: ["gemini-flash-latest", "gemini-3.6-flash"],
    breakerOptions: { cooldownMs: 120000 },
    now
  });
  openIt(before.breakerFor("gemini-flash-latest"));
  ok("primary is out", before.current() === "gemini-3.6-flash", before.current());

  // A fresh discovery finds the same models plus one more.
  const after = new ModelChain({
    models: ["gemini-flash-latest", "gemini-3.6-flash", "gemini-3.5-flash"],
    breakerOptions: { cooldownMs: 120000 },
    now
  }).adoptFrom(before);

  ok("the dead primary stays dead across the rebuild",
    after.current() === "gemini-3.6-flash", after.current());
  ok("its trip count carried over",
    after.breakerFor("gemini-flash-latest").trips === 1,
    after.breakerFor("gemini-flash-latest").trips);
  ok("a model the old chain never saw starts clean",
    after.breakerFor("gemini-3.5-flash").blocked() === false);

  // Without adoption the rebuild would have forgiven it — the bug this guards.
  const naive = new ModelChain({
    models: ["gemini-flash-latest", "gemini-3.6-flash"],
    breakerOptions: { cooldownMs: 120000 },
    now
  });
  ok("a rebuild WITHOUT adoption would have put the dead model back in front",
    naive.current() === "gemini-flash-latest", naive.current());
}

console.log("\n== chain.admit() hands one probe out across concurrent callers ==");
{
  clock = 0;
  const chain = new ModelChain({
    models: ["m1", "m2"],
    breakerOptions: { cooldownMs: 120000 },
    now
  });
  openIt(chain.breakerFor("m1"));
  openIt(chain.breakerFor("m2"));
  ok("no model available", chain.admit() === null);

  clock += 120000;                        // both half-open
  const got = [chain.admit(), chain.admit(), chain.admit(), chain.admit()];
  // m1 hands its one probe to the first caller; the second falls through to
  // m2's one probe; the rest get nothing.
  ok("the first caller probes m1", got[0] === "m1", got);
  ok("the second falls through to m2", got[1] === "m2", got);
  ok("the rest are refused", got[2] === null && got[3] === null, got);
}

console.log("\n== the latch only records the first of several concurrent walks ==");
{
  clock = Date.parse("2026-08-27T19:00:00Z");     // noon Pacific
  const latch = new RingLatch({ now });
  const evidence = { accountsDry: 4, keysDry: 9, ringSize: 13 };
  const results = [latch.consider(evidence), latch.consider(evidence), latch.consider(evidence)];
  ok("one latch, not three", results.filter(Boolean).length === 1, results);
  ok("counted one trip", latch.trips === 1, latch.trips);
  ok("dry for everyone", latch.dry() === true);
}

console.log("\n== a probe taken during an outage expires in minutes, not a day ==");
{
  // 3.5-flash answered 503 to one check and 200 to the next, minutes apart, on
  // 2026-08-28. Believing the bad snapshot for a day would bench a live model.
  const doubted = { checkedAt: 0, chain: ["gemini-3.6-flash"], doubted: true };
  const healthy = { checkedAt: 0, chain: ["gemini-3.6-flash"], doubted: false };
  const DAY = 24 * 60 * 60 * 1000;

  ok("a doubted verdict is believed at 10 minutes",
    cacheIsFresh(doubted, 10 * 60000, DAY) === true);
  ok("and disbelieved at 30", cacheIsFresh(doubted, 30 * 60000, DAY) === false);
  ok("a clean verdict is still believed at 12 hours",
    cacheIsFresh(healthy, 12 * 3600000, DAY) === true);
  ok("and expires at a day", cacheIsFresh(healthy, DAY + 1, DAY) === false);
}

console.log("\n== discovery marks a round with any failure as doubted ==");
{
  const io = {
    listModels: async () => ["models/gemini-3.6-flash", "models/gemini-3.5-flash"],
    probe: async (m) => (m === "gemini-3.5-flash"
      ? { ok: false, status: 503, ms: 200 }
      : { ok: true, status: 200, ms: 900 }),
    readCache: () => null,
    writeCache: (data) => { io.written = data; },
  };
  const out = await discoverChain(io, { now: 1000, limit: 4 });
  ok("reported as doubted", out.doubted === true);
  ok("written to the cache so the next read knows", io.written.doubted === true);

  const clean = {
    listModels: async () => ["models/gemini-3.6-flash"],
    probe: async () => ({ ok: true, status: 200, ms: 900 }),
    readCache: () => null,
    writeCache: (data) => { clean.written = data; },
  };
  const good = await discoverChain(clean, { now: 1000, limit: 4 });
  ok("an all-answered round is not doubted", good.doubted === false);
  ok("and caches as trusted", clean.written.doubted === false);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
})();
