// Tests for the Constellation Run scheduler.
//
// Drives `ConstellationRun` through the sequences the owner actually described
// on 2026-08-27: several days in flight at once, a day that 503s its way
// through every round, a day that fails for a reason no round fixes, and a run
// the browser walked away from.
//
// `runOne` is a stub here, so a "ten minute" attempt costs a resolved promise.
"use strict";

const { ConstellationRun, markFatal } = require("../constellation");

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

const tick = () => new Promise((resolve) => setImmediate(resolve));

(async () => {

console.log("\n== every day lands on round 1 ==");
{
  const started = [];
  const run = new ConstellationRun({
    dates: ["2026-08-01", "2026-08-02", "2026-08-03"],
    maxInFlight: 2,
    runOne: async (date) => { started.push(date); await tick(); return { pages: 10 }; }
  });
  const out = await run.start();
  ok("all three succeeded", out.succeeded.length === 3, out.succeeded);
  ok("nothing failed", out.failed.length === 0);
  ok("one round used", out.roundsUsed === 1, out.roundsUsed);
  ok("started in the caller's order", started.join(",") === "2026-08-01,2026-08-02,2026-08-03", started);
}

console.log("\n== maxInFlight really caps how many run at once ==");
{
  let live = 0;
  let peak = 0;
  const run = new ConstellationRun({
    dates: ["a", "b", "c", "d", "e", "f"],
    maxInFlight: 3,
    runOne: async () => {
      live++;
      peak = Math.max(peak, live);
      await tick(); await tick();
      live--;
      return true;
    }
  });
  await run.start();
  ok("never more than 3 in flight", peak === 3, peak);
}

console.log("\n== a day that 503s recovers on a later round ==");
{
  const attempts = {};
  const events = [];
  const run = new ConstellationRun({
    dates: ["good", "flaky"],
    maxInFlight: 2,
    onEvent: (e) => events.push(e.kind + (e.date ? `:${e.date}` : "")),
    runOne: async (date) => {
      attempts[date] = (attempts[date] || 0) + 1;
      if (date === "flaky" && attempts[date] < 3) throw new Error("503 the model is overloaded");
      return true;
    }
  });
  const out = await run.start();
  ok("both days landed", out.succeeded.length === 2, out.succeeded);
  ok("the flaky day took three attempts", attempts.flaky === 3, attempts);
  ok("the healthy day was never re-run", attempts.good === 1, attempts);
  ok("three rounds used", out.roundsUsed === 3, out.roundsUsed);
  ok("round 2 carried only the flaky day",
    events.filter((e) => e === "date-start:good").length === 1, events);
}

console.log("\n== three failed rounds fall out with a verdict ==");
{
  let calls = 0;
  const run = new ConstellationRun({
    dates: ["doomed"],
    runOne: async () => { calls++; throw new Error("503 Service Unavailable"); }
  });
  const out = await run.start();
  ok("tried exactly three times", calls === 3, calls);
  ok("reported as failed", out.failed.length === 1 && out.failed[0].date === "doomed", out.failed);
  ok("the verdict counts the rounds", out.failed[0].rounds === 3, out.failed[0]);
  ok("not marked fatal", out.failed[0].fatal === false, out.failed[0]);
  ok("carries the message for the UI", /503/.test(out.failed[0].message), out.failed[0].message);
}

console.log("\n== a fatal error stops after ONE round ==");
{
  let calls = 0;
  const run = new ConstellationRun({
    dates: ["blocked"],
    runOne: async () => { calls++; throw markFatal(new Error("400 Bad Request")); }
  });
  const out = await run.start();
  ok("spent one attempt, not three", calls === 1, calls);
  ok("reported fatal", out.failed[0].fatal === true, out.failed[0]);
  ok("round 1 was the only round", out.roundsUsed === 1, out.roundsUsed);
}

console.log("\n== a mixed run separates the winners from the losers ==");
{
  const run = new ConstellationRun({
    dates: ["ok1", "dead", "ok2", "flaky"],
    maxInFlight: 2,
    runOne: async (date, round) => {
      if (date === "dead") throw markFatal(new Error("no keys left in the ring"));
      if (date === "flaky" && round < 2) throw new Error("503");
      return true;
    }
  });
  const out = await run.start();
  ok("three landed", out.succeeded.length === 3, out.succeeded);
  ok("succeeded list keeps date order", out.succeeded.join(",") === "ok1,ok2,flaky", out.succeeded);
  ok("one failed", out.failed.length === 1 && out.failed[0].date === "dead", out.failed);
  ok("two rounds sufficed", out.roundsUsed === 2, out.roundsUsed);
}

console.log("\n== cancel stops days that have not started ==");
{
  const started = [];
  let run;
  run = new ConstellationRun({
    dates: ["a", "b", "c", "d", "e"],
    maxInFlight: 1,
    runOne: async (date) => {
      started.push(date);
      if (date === "b") run.cancel();
      await tick();
      return true;
    }
  });
  const out = await run.start();
  ok("stopped after the cancelling day", started.join(",") === "a,b", started);
  ok("the two that ran are recorded", out.succeeded.join(",") === "a,b", out.succeeded);
  ok("the rest report as skipped", out.skipped.join(",") === "c,d,e", out.skipped);
  ok("summary says cancelled", out.cancelled === true);
}

console.log("\n== an empty selection finishes cleanly ==");
{
  const run = new ConstellationRun({ dates: [], runOne: async () => true });
  const out = await run.start();
  ok("nothing succeeded, nothing failed", out.succeeded.length === 0 && out.failed.length === 0);
  ok("no rounds used", out.roundsUsed === 0, out.roundsUsed);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
})();
