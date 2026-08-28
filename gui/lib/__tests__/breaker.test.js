// Tests for the model-outage circuit breaker.
//
// Replays the shape of 2026-08-27: many keys, every one answered 503, and the
// old policy spent ten minutes per call three rounds deep. The clock gets
// stubbed, so a two-minute cooldown costs nothing.
"use strict";

const { Breaker, CLOSED, OPEN, HALF_OPEN } = require("../geminiBreaker");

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

// A clock the tests move by hand.
let clock = 0;
const now = () => clock;
const make = (opts = {}) => new Breaker({ now, ...opts });

console.log("\n== one key failing over and over never trips it ==");
{
  clock = 0;
  const b = make();
  for (let i = 0; i < 20; i++) b.observeFailure("key-a", 503);
  ok("still closed after 20 failures on one key", b.state() === CLOSED, b.state());
  ok("not blocked", b.blocked() === false);
  ok("counted them all the same", b.failures === 20, b.failures);
}

console.log("\n== two keys failing still never trips it ==");
{
  clock = 0;
  const b = make();
  for (let i = 0; i < 10; i++) b.observeFailure(i % 2 ? "key-a" : "key-b", 503);
  ok("closed — two keys can share one pool", b.state() === CLOSED, b.state());
}

console.log("\n== three keys, six failures: the model, not the key ==");
{
  clock = 0;
  const b = make();
  const keys = ["key-a", "key-b", "key-c"];
  let tripped = false;
  for (let i = 0; i < 6; i++) tripped = b.observeFailure(keys[i % 3], 503) || tripped;
  ok("opened", b.state() === OPEN, b.state());
  ok("blocked", b.blocked() === true);
  ok("reported the trip on the deciding observation", tripped === true);
  ok("counted one trip", b.trips === 1, b.trips);
  ok("says why, with both numbers", /6 straight failures.*503.*3 keys/.test(b.describe()), b.describe());
}

console.log("\n== a reply clears everything ==");
{
  clock = 0;
  const b = make();
  ["a", "b", "c"].forEach(k => { b.observeFailure(k); b.observeFailure(k); });
  ok("opened first", b.blocked() === true);
  b.observeSuccess();
  ok("closed again", b.state() === CLOSED, b.state());
  ok("forgot the failures rather than decrementing", b.failures === 0, b.failures);
  ok("forgot the keys too", b.keys.size === 0, b.keys.size);
  ok("describes normal service", /answering normally/.test(b.describe()), b.describe());
}

console.log("\n== the cooldown opens a one-request window ==");
{
  clock = 0;
  const b = make({ cooldownMs: 120000 });
  ["a", "b", "c"].forEach(k => { b.observeFailure(k); b.observeFailure(k); });
  ok("open at once", b.state() === OPEN);
  ok("cooldown reads the full window", b.cooldownLeft() === 120000, b.cooldownLeft());

  clock += 119000;
  ok("still open one second short", b.state() === OPEN, b.state());
  ok("blocked", b.blocked() === true);

  clock += 1000;
  ok("half-open on the boundary", b.state() === HALF_OPEN, b.state());
  ok("NOT blocked — one probe may go", b.blocked() === false);
  ok("describes the probe", /sending one request to check/.test(b.describe()), b.describe());
}

console.log("\n== a failed probe re-opens immediately, costing one request ==");
{
  clock = 0;
  const b = make({ cooldownMs: 120000 });
  ["a", "b", "c"].forEach(k => { b.observeFailure(k); b.observeFailure(k); });
  clock += 120000;
  ok("half-open", b.state() === HALF_OPEN);

  // The probe fails. One observation, and the window restarts.
  b.observeFailure("d", 503);
  ok("open again", b.state() === OPEN, b.state());
  ok("full cooldown restarted", b.cooldownLeft() === 120000, b.cooldownLeft());
  ok("counted a second trip", b.trips === 2, b.trips);
}

console.log("\n== a successful probe returns full service ==");
{
  clock = 0;
  const b = make({ cooldownMs: 120000 });
  ["a", "b", "c"].forEach(k => { b.observeFailure(k); b.observeFailure(k); });
  clock += 120000;
  b.observeSuccess();
  ok("closed", b.state() === CLOSED, b.state());
  ok("no cooldown left to serve", b.cooldownLeft() === 0);
}

console.log("\n== reset() clears it by hand ==");
{
  clock = 0;
  const b = make();
  ["a", "b", "c"].forEach(k => { b.observeFailure(k); b.observeFailure(k); });
  ok("open", b.blocked() === true);
  b.reset();
  ok("closed after reset", b.state() === CLOSED, b.state());
}

console.log("\n== the real 2026-08-27 shape: what it would have saved ==");
{
  clock = 0;
  const b = make();
  // That day: 27 calls, 217 requests, 11 keys, every request a 503.
  const keys = ["k1","k2","k3","k4","k5","k6","k7","k8","k9","k10","k11"];
  let requestsSpent = 0;
  let blockedAt = null;
  for (let i = 0; i < 217; i++) {
    if (b.blocked()) { blockedAt = blockedAt === null ? i : blockedAt; break; }
    b.observeFailure(keys[i % keys.length], 503);
    requestsSpent++;
  }
  ok("stopped inside the first handful of requests", requestsSpent <= 8, requestsSpent);
  ok("would have spent 6 rather than 217", requestsSpent === 6, requestsSpent);
  ok("blocked from request 6 onward", blockedAt === 6, blockedAt);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
