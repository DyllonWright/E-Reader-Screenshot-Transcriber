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

console.log("\n== one key failing STATUSLESSLY over and over never trips it ==");
{
  clock = 0;
  const b = make();
  // No status: a dropped socket, a DNS blip, `fetch failed`. Those can belong to
  // this machine rather than to the model, so one key's word is not enough.
  for (let i = 0; i < 20; i++) b.observeFailure("key-a", null);
  ok("still closed after 20 statusless failures on one key", b.state() === CLOSED, b.state());
  ok("not blocked", b.blocked() === false);
  ok("counted them all the same", b.failures === 20, b.failures);
  ok("none of them counted as the server's word", b.serverFailures === 0, b.serverFailures);
}

console.log("\n== two keys failing statuslessly still never trips it ==");
{
  clock = 0;
  const b = make();
  for (let i = 0; i < 10; i++) b.observeFailure(i % 2 ? "key-a" : "key-b", null);
  ok("closed — two keys can share one pool", b.state() === CLOSED, b.state());
}

console.log("\n== three keys, six statusless failures: the model, not the key ==");
{
  clock = 0;
  const b = make();
  const keys = ["key-a", "key-b", "key-c"];
  let tripped = false;
  for (let i = 0; i < 6; i++) tripped = b.observeFailure(keys[i % 3], null) || tripped;
  ok("opened", b.state() === OPEN, b.state());
  ok("blocked", b.blocked() === true);
  ok("reported the trip on the deciding observation", tripped === true);
  ok("counted one trip", b.trips === 1, b.trips);
  ok("says why, with both numbers", /6 straight failures.*3 keys/.test(b.describe()), b.describe());
}

// --- the 2026-09-09 fix -----------------------------------------------------
//
// A 503 never rotates a key, so a run that meets one only ever shows the breaker
// ONE key. Three was unreachable, the breaker never opened, and six Constellation
// calls each spent their full ten minutes on a chain that had healthy fallbacks
// sitting one position away.

console.log("\n== 2026-09-09: three 503s on ONE key open it ==");
{
  clock = 0;
  const b = make();
  ok("closed after one", b.observeFailure("key-a", 503) === false && b.state() === CLOSED, b.state());
  ok("closed after two", b.observeFailure("key-a", 503) === false && b.state() === CLOSED, b.state());
  const tripped = b.observeFailure("key-a", 503);
  ok("the third one opens it", tripped === true && b.state() === OPEN, b.state());
  ok("blocked", b.blocked() === true);
  ok("names the model rather than the key",
    /server-side failures \(503\) in a row/.test(b.describe()), b.describe());
  ok("says the key is not the problem", /not the key/.test(b.describe()), b.describe());
}

console.log("\n== every 5xx counts, and nothing else does ==");
{
  for (const status of [500, 502, 503, 504, 529]) {
    clock = 0;
    const b = make();
    for (let i = 0; i < 3; i++) b.observeFailure("key-a", status);
    ok(`${status} opens it on one key`, b.state() === OPEN, b.state());
  }
  // 429 and 403 name the KEY, and the caller answers them by rotating. Letting
  // them open a model's breaker would bench a healthy model over a dry key.
  for (const status of [400, 403, 404, 429]) {
    clock = 0;
    const b = make();
    for (let i = 0; i < 10; i++) b.observeFailure("key-a", status);
    ok(`${status} leaves it closed on one key`, b.state() === CLOSED, b.state());
  }
}

console.log("\n== a 5xx run mixed with statusless faults counts only the 5xx ==");
{
  clock = 0;
  const b = make();
  b.observeFailure("key-a", 503);
  b.observeFailure("key-a", null);
  b.observeFailure("key-a", null);
  ok("two statusless faults did not stand in for two 503s", b.state() === CLOSED, b.state());
  ok("counted one server-side failure", b.serverFailures === 1, b.serverFailures);
  b.observeFailure("key-a", 503);
  b.observeFailure("key-a", 503);
  ok("the third real 503 opens it", b.state() === OPEN, b.state());
}

console.log("\n== a reply forgets the server-side count too ==");
{
  clock = 0;
  const b = make();
  b.observeFailure("key-a", 503);
  b.observeFailure("key-a", 503);
  b.observeSuccess();
  ok("server-side count cleared", b.serverFailures === 0, b.serverFailures);
  b.observeFailure("key-a", 503);
  b.observeFailure("key-a", 503);
  ok("still closed — the count restarted rather than resuming", b.state() === CLOSED, b.state());
}

console.log("\n== adopt() carries the server-side count across a rebuild ==");
{
  clock = 0;
  const older = make();
  older.observeFailure("key-a", 503);
  older.observeFailure("key-a", 503);
  const fresh = make().adopt(older);
  ok("carried two", fresh.serverFailures === 2, fresh.serverFailures);
  ok("the next 503 opens the rebuilt one", fresh.observeFailure("key-a", 503) === true, fresh.state());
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
  ok("would have spent 3 rather than 217", requestsSpent === 3, requestsSpent);
  ok("blocked from request 3 onward", blockedAt === 3, blockedAt);
}

console.log("\n== the real 2026-09-09 shape: one key, and the old rule saw nothing ==");
{
  // Six Constellation calls, ~40 requests, every one a 503, and `rotations 0` on
  // all six — so the breaker only ever saw ONE key. Under the distinct-key rule
  // alone it stayed closed for the entire run, and the chain never stepped off a
  // saturated primary onto the healthy fallbacks sitting behind it.
  clock = 0;
  const oldRule = new Breaker({ now, saturationThreshold: Infinity });
  for (let i = 0; i < 40; i++) oldRule.observeFailure("k1", 503);
  ok("the old rule never opened across the whole run", oldRule.state() === CLOSED, oldRule.state());

  clock = 0;
  const b = make();
  let requestsSpent = 0;
  for (let i = 0; i < 40; i++) {
    if (b.blocked()) break;
    b.observeFailure("k1", 503);
    requestsSpent++;
  }
  ok("now it opens on one key", b.state() === OPEN, b.state());
  ok("after 3 requests rather than 40", requestsSpent === 3, requestsSpent);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
