// Tests for model discovery, ranking, and the ModelChain fallback.
//
// The roster below is the REAL one `models.list` returned on 2026-08-27, so the
// ranking gets exercised against the names Google actually shipped rather than
// against a tidy invention.
"use strict";

const { rankModels, discoverChain, cacheIsFresh, orderByHealth, modelNote, redirectedTo } = require("../modelScout");
const { ModelChain } = require("../geminiBreaker");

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

const ROSTER_2026_08_27 = [
  "models/deep-research-pro-preview-12-2025",
  "models/gemini-2.5-flash",
  "models/gemini-2.5-flash-lite",
  "models/gemini-2.5-pro",
  "models/gemini-3-flash-preview",
  "models/gemini-3.1-flash-lite",
  "models/gemini-3.1-flash-lite-preview",
  "models/gemini-3.1-pro-preview",
  "models/gemini-3.5-flash",
  "models/gemini-3.5-flash-lite",
  "models/gemini-3.6-flash",
  "models/gemini-3.7-flash",
  "models/gemini-flash-latest",
  "models/gemini-flash-lite-latest",
  "models/gemini-omni-1.1-flash",
  "models/gemini-pro-latest",
  "models/nano-banana-pro-preview",
  "models/lyria-3-pro-preview",
];

(async () => {

console.log("\n== ranking the real 2026-08-27 roster ==");
{
  const ranked = rankModels(ROSTER_2026_08_27);
  ok("drops preview builds", !ranked.some(n => /preview/.test(n)), ranked);
  ok("drops the alias — the caller heads the chain with it",
    !ranked.includes("gemini-flash-latest"), ranked);
  ok("drops pro (different tier and quota)", !ranked.some(n => /pro/.test(n)), ranked);
  ok("drops omni / banana / lyria / deep-research",
    !ranked.some(n => /omni|banana|lyria|research/.test(n)), ranked);
  ok("keeps the withdrawn 2.5 in the ranking (the PROBE removes it, not the name)",
    ranked.includes("gemini-2.5-flash"), ranked);
}

console.log("\n== the tier split leads, then the version (2026-09-09 bake-off) ==");
{
  // One identical 50-page prompt that day: `-latest`, 3.8, 3.7 and 3.6 all
  // answered 503, and both lites answered in ~34s with all fifty pages. So the
  // half of the tier decides before the version number does, and a 2.5-lite that
  // answers outranks a 3.7-flash that does not.
  const ranked = rankModels(ROSTER_2026_08_27);
  ok("a lite leads", /-lite$/.test(ranked[0]), ranked[0]);
  ok("newest lite first", ranked[0] === "gemini-3.5-flash-lite", ranked[0]);
  ok("then the next lite down", ranked[1] === "gemini-3.1-flash-lite", ranked[1]);
  ok("every lite outranks every full flash",
    ranked.filter(n => /-lite$/.test(n)).length ===
      ranked.findIndex(n => !/-lite$/.test(n)), ranked);
  ok("full flash kept BEHIND them rather than dropped — a slow answer beats none",
    ranked.includes("gemini-3.7-flash") && ranked.includes("gemini-3.6-flash"), ranked);
  ok("newest-first still holds among the full flash models",
    ranked.indexOf("gemini-3.7-flash") < ranked.indexOf("gemini-3.6-flash"), ranked);
}

console.log("\n== prefer:'full' restores the pre-2026-09-09 order ==");
{
  // Kept reachable rather than deleted: the tier that reasons is the right lead
  // for a caller whose work rewards reasoning. This pipeline's does not.
  const ranked = rankModels(ROSTER_2026_08_27, { prefer: "full" });
  ok("newest first", ranked[0] === "gemini-3.7-flash", ranked[0]);
  ok("then 3.6", ranked[1] === "gemini-3.6-flash", ranked[1]);
  ok("full flash beats lite at the same version",
    ranked.indexOf("gemini-3.5-flash") < ranked.indexOf("gemini-3.5-flash-lite"), ranked);
}

console.log("\n== an empty or junk roster ranks to nothing, never throws ==");
{
  ok("empty", rankModels([]).length === 0);
  ok("null", rankModels(null).length === 0);
  ok("junk names", rankModels(["", "whatever", "models/palm-2"]).length === 0);
}

console.log("\n== discovery probes and keeps only what answered ==");
{
  const probed = [];
  // Exactly what the live probe measured that evening.
  const REAL = {
    "gemini-3.7-flash": { ok: false, status: 429, ms: 170 },
    "gemini-3.6-flash": { ok: true, status: 200, ms: 1072 },
    "gemini-3.5-flash": { ok: false, status: 503, ms: 4513 },
    "gemini-2.5-flash": { ok: false, status: 404, ms: 131 },
    // Not probed live that evening; included so the fixture covers every
    // candidate the ranking actually surfaces, and so the kept chain has the
    // depth a fallback needs.
    "gemini-3.5-flash-lite": { ok: true, status: 200, ms: 800 },
  };
  const out = await discoverChain({
    listModels: async () => ROSTER_2026_08_27,
    probe: async (m) => { probed.push(m); return REAL[m] || { ok: true, status: 200, ms: 900 }; },
    readCache: () => null,
    writeCache: () => {},
  }, { limit: 4, now: 1000, prefer: "full" });

  ok("probed the top 4 only", probed.length === 4, probed);
  ok("probed newest-first", probed[0] === "gemini-3.7-flash", probed);
  ok("kept only the models that answered",
    out.chain.join(",") === "gemini-3.6-flash,gemini-3.5-flash-lite", out.chain);
  ok("kept them in rank order", out.chain[0] === "gemini-3.6-flash", out.chain);
  ok("dropped the 429 (present but outside this tier)", !out.chain.includes("gemini-3.7-flash"));
  ok("dropped the 404 (withdrawn)", !out.chain.includes("gemini-2.5-flash"));
  ok("recorded every verdict for the log", out.checked.length === 4, out.checked.length);
  ok("not from cache", out.cached === false);
}

console.log("\n== a deprecated name routed to another model leaves the chain ==");
{
  // 2026-10-09: `models.list` still listed 3.7 and 3.5 flash, but 3.7 answered
  // as 3.8 and 3.5 as 3.6. Stepping from a failing 3.8 onto 3.7 would hit the
  // same backend. An alias routes by design and a dated build answers for
  // itself, so both stay.
  const SERVED = {
    "gemini-flash-latest": "gemini-3.8-flash",
    "gemini-3.8-flash": "gemini-3.8-flash",
    "gemini-3.7-flash": "gemini-3.8-flash",
    "gemini-3.6-flash": "gemini-3.6-flash",
    "gemini-3.5-flash": "gemini-3.6-flash",
    "gemini-3.5-flash-lite": "gemini-3.5-flash-lite-07-2026",
  };
  let written = null;
  const out = await discoverChain({
    listModels: async () => Object.keys(SERVED).map((m) => `models/${m}`),
    probe: async (m) => ({ ok: true, status: 200, ms: 900, served: SERVED[m] }),
    readCache: () => null,
    writeCache: (d) => { written = d; },
  }, { limit: 5, now: 1000, prefer: "full" });

  ok("3.7 left the chain", !out.chain.includes("gemini-3.7-flash"), out.chain);
  ok("3.5 left the chain", !out.chain.includes("gemini-3.5-flash"), out.chain);
  ok("the real models stayed",
    ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"].every((m) => out.chain.includes(m)), out.chain);
  ok("a redirect is no outage", out.doubted === false, out.checked);
  ok("the cache holds the clean chain", written && written.chain.join(",") === out.chain.join(","), written);
  ok("an alias never counts", redirectedTo("gemini-flash-latest", { ok: true, served: "gemini-3.8-flash" }) === null);
  ok("a failed probe never counts", redirectedTo("gemini-3.7-flash", { ok: false, served: "gemini-3.8-flash" }) === null);
}

console.log("\n== a fresh cache spends no requests at all ==");
{
  let probes = 0;
  let listed = 0;
  const cache = {
    checkedAt: 5000, primary: null, prefer: "lite",
    chain: ["gemini-3.6-flash"], checked: []
  };
  const out = await discoverChain({
    listModels: async () => { listed++; return ROSTER_2026_08_27; },
    probe: async () => { probes++; return { ok: true, status: 200, ms: 1 }; },
    readCache: () => cache,
    writeCache: () => {},
  }, { now: 5000 + 1000, ttlMs: 60000 });

  ok("no listing", listed === 0);
  ok("no probes", probes === 0);
  ok("served the cached chain", out.chain.join(",") === "gemini-3.6-flash", out.chain);
  ok("says it came from cache", out.cached === true);
}

console.log("\n== a cache reached under DIFFERENT terms expires at once ==");
{
  // 2026-09-09: moving the primary to the lite alias would have taken effect
  // tomorrow rather than today. The file written that morning still led with
  // `gemini-flash-latest`, still had twenty-three hours of credibility, and a
  // TTL cannot tell a stale answer from an answer to another question.
  const yesterdaysTerms = {
    checkedAt: 5000, primary: "gemini-flash-latest", prefer: "full",
    chain: ["gemini-flash-latest", "gemini-3.6-flash"], checked: []
  };
  ok("same terms, still fresh",
    cacheIsFresh(yesterdaysTerms, 6000, 60000, 20000,
      { primary: "gemini-flash-latest", prefer: "full" }) === true);
  ok("a different primary makes it stale",
    cacheIsFresh(yesterdaysTerms, 6000, 60000, 20000,
      { primary: "gemini-flash-lite-latest", prefer: "full" }) === false);
  ok("a different preference makes it stale",
    cacheIsFresh(yesterdaysTerms, 6000, 60000, 20000,
      { primary: "gemini-flash-latest", prefer: "lite" }) === false);
  ok("a file written before anyone recorded the terms reads as stale",
    cacheIsFresh({ checkedAt: 5000, chain: ["x"] }, 6000, 60000, 20000,
      { primary: "gemini-flash-lite-latest", prefer: "lite" }) === false);

  let probes = 0;
  const out = await discoverChain({
    listModels: async () => ROSTER_2026_08_27,
    probe: async () => { probes++; return { ok: true, status: 200, ms: 900 }; },
    readCache: () => yesterdaysTerms,
    writeCache: () => {},
  }, { now: 6000, ttlMs: 60000, limit: 2, primary: "gemini-flash-lite-latest" });
  ok("re-probed rather than serving the old terms", probes === 3, probes);
  ok("leads with the new primary", out.chain[0] === "gemini-flash-lite-latest", out.chain);
}

console.log("\n== the written cache records the terms it was reached under ==");
{
  let written = null;
  await discoverChain({
    listModels: async () => ROSTER_2026_08_27,
    probe: async () => ({ ok: true, status: 200, ms: 900 }),
    readCache: () => null,
    writeCache: (data) => { written = data; },
  }, { now: 7000, limit: 2, primary: "gemini-flash-lite-latest" });
  ok("recorded the primary", written.primary === "gemini-flash-lite-latest", written.primary);
  ok("recorded the preference", written.prefer === "lite", written.prefer);
}

console.log("\n== a stale cache gets re-probed ==");
{
  let probes = 0;
  const out = await discoverChain({
    listModels: async () => ROSTER_2026_08_27,
    probe: async () => { probes++; return { ok: true, status: 200, ms: 1 }; },
    readCache: () => ({ checkedAt: 0, chain: ["old-model"], checked: [] }),
    writeCache: () => {},
  }, { now: 99999999, ttlMs: 1000, limit: 2 });
  ok("re-probed", probes === 2, probes);
  ok("replaced the stale chain", !out.chain.includes("old-model"), out.chain);
  ok("cacheIsFresh agrees it was stale",
    cacheIsFresh({ checkedAt: 0, chain: ["x"] }, 99999999, 1000) === false);
}

console.log("\n== a listing outage falls back to the stale cache rather than to nothing ==");
{
  const out = await discoverChain({
    listModels: async () => { throw new Error("network down"); },
    probe: async () => ({ ok: true, status: 200, ms: 1 }),
    readCache: () => ({ checkedAt: 0, chain: ["gemini-3.6-flash"], checked: [] }),
    writeCache: () => {},
  }, { now: 99999999, ttlMs: 1000 });
  ok("kept the last known-good chain", out.chain.join(",") === "gemini-3.6-flash", out.chain);
}

console.log("\n== ModelChain: the alias leads, and gets stepped past when it trips ==");
{
  let clock = 0;
  const chain = new ModelChain({
    models: ["gemini-flash-latest", "gemini-3.6-flash"],
    breakerOptions: { failureThreshold: 6, distinctKeys: 3, cooldownMs: 120000 },
    now: () => clock
  });
  ok("starts on the alias", chain.current() === "gemini-flash-latest", chain.current());

  // The alias saturates: six failures across three keys.
  ["a", "b", "c"].forEach(k => { chain.observeFailure(k, 503, "gemini-flash-latest"); chain.observeFailure(k, 503, "gemini-flash-latest"); });
  ok("steps past it to the fallback", chain.current() === "gemini-3.6-flash", chain.current());
  ok("not blocked — a fallback still answers", chain.blocked() === false);
  ok("names what it stepped past", /Stepped past gemini-flash-latest/.test(chain.describe()), chain.describe());

  // The fallback works, so the chain keeps serving.
  chain.observeSuccess("gemini-3.6-flash");
  ok("still on the fallback while the alias cools", chain.current() === "gemini-3.6-flash");

  // Cooldown elapses: the alias gets its probe back, unprompted.
  clock += 120000;
  ok("returns to the alias on its own", chain.current() === "gemini-flash-latest", chain.current());
  chain.observeSuccess("gemini-flash-latest");
  ok("and stays there once it answers", chain.current() === "gemini-flash-latest");
  ok("describes normal service again", /answering normally/.test(chain.describe()), chain.describe());
}

console.log("\n== ModelChain: the 2026-09-09 run, replayed against both rules ==");
{
  // What actually happened: six Constellation calls, every request `503 high
  // demand`, `rotations 0` on all six — a 503 is transient, transient never
  // rotates, so the breaker only ever saw ONE key. The distinct-key rule needed
  // three, so it never opened, so the chain never stepped, so every call spent
  // its full ten minutes on a saturated model with healthy fallbacks one
  // position behind it.
  const models = ["gemini-flash-lite-latest", "gemini-3.1-flash-lite"];

  let clock = 0;
  const underOldRule = new ModelChain({
    models,
    breakerOptions: { failureThreshold: 6, distinctKeys: 3, saturationThreshold: Infinity },
    now: () => clock
  });
  for (let i = 0; i < 40; i++) underOldRule.observeFailure("k1", 503, models[0]);
  ok("the old rule never left the saturated model",
    underOldRule.current() === models[0], underOldRule.current());

  clock = 0;
  const chain = new ModelChain({
    models,
    breakerOptions: { failureThreshold: 6, distinctKeys: 3, cooldownMs: 120000 },
    now: () => clock
  });
  ok("starts on the primary", chain.current() === models[0], chain.current());

  let requestsSpent = 0;
  while (chain.current() === models[0] && requestsSpent < 40) {
    chain.observeFailure("k1", 503, models[0]);
    requestsSpent++;
  }
  ok("steps to the fallback on one key's evidence", chain.current() === models[1], chain.current());
  ok("after 3 requests rather than the call's whole budget", requestsSpent === 3, requestsSpent);
  ok("not blocked — the run continues on the fallback", chain.blocked() === false);

  // Which is the point: the request lands, on the model the bake-off measured.
  chain.observeSuccess(models[1]);
  ok("the fallback serves", chain.current() === models[1], chain.current());

  // And the primary comes back on its own, as it always did.
  clock += 120000;
  ok("primary gets its probe back after the cooldown", chain.current() === models[0], chain.current());
}

console.log("\n== ModelChain: every model down means blocked ==");
{
  let clock = 0;
  const chain = new ModelChain({
    models: ["m1", "m2"],
    breakerOptions: { failureThreshold: 6, distinctKeys: 3, cooldownMs: 120000 },
    now: () => clock
  });
  ["a","b","c"].forEach(k => { chain.observeFailure(k, 503, "m1"); chain.observeFailure(k, 503, "m1"); });
  ["a","b","c"].forEach(k => { chain.observeFailure(k, 503, "m2"); chain.observeFailure(k, 503, "m2"); });
  ok("no model left", chain.current() === null);
  ok("blocked", chain.blocked() === true);
  ok("says so plainly", /Every model in the chain stopped answering/.test(chain.describe()), chain.describe());
  ok("report lists every model's state", chain.report().models.length === 2);

  chain.reset();
  ok("reset brings the primary back", chain.current() === "m1", chain.current());
}


console.log("\n== the degraded-but-200 alias: slow never trips a breaker ==");
{
  // The real 2026-08-27 numbers. The alias ANSWERED; it just took 29s to say
  // "OK" while a fallback took 1s. No breaker sees this, which is the gap.
  const REAL = [
    { model: "gemini-flash-latest", ok: true, ms: 29160 },
    { model: "gemini-3.6-flash", ok: true, ms: 1072 },
    { model: "gemini-3.5-flash-lite", ok: true, ms: 11288 },
  ];

  // Pinned (the default since 2026-09-09): still MEASURED, still reported, no
  // longer acted on. The owner picked this primary; slowness is a thing to tell
  // them about, not a reason to quietly serve something else.
  const pinned = orderByHealth({ primary: "gemini-flash-latest", checked: REAL });
  ok("keeps the lead", pinned.chain[0] === "gemini-flash-latest", pinned.chain);
  ok("still reports the measurement", pinned.degraded.factor === 27.2, pinned.degraded);
  ok("names both sides of the comparison",
    pinned.degraded.bestModel === "gemini-3.6-flash" && pinned.degraded.ms === 29160,
    pinned.degraded);
  ok("says it led anyway, so a banner can word it correctly",
    pinned.degraded.led === true, pinned.degraded);
  ok("the quick fallback still sits next in line",
    pinned.chain[1] === "gemini-3.6-flash", pinned.chain);
  ok("and the crawling fallback still sinks behind it",
    pinned.chain[2] === "gemini-3.5-flash-lite", pinned.chain);

  // Unpinned: the pre-2026-09-09 behaviour, kept reachable.
  const out = orderByHealth({ primary: "gemini-flash-latest", checked: REAL, pinPrimary: false });
  ok("unpinned, stops leading with the slow alias", out.chain[0] === "gemini-3.6-flash", out.chain);
  ok("keeps it in the chain rather than dropping it",
    out.chain.includes("gemini-flash-latest"), out.chain);
  ok("puts it LAST, behind every healthy model",
    out.chain[out.chain.length - 1] === "gemini-flash-latest", out.chain);
  ok("reports the measurement that decided it", out.degraded.factor === 27.2, out.degraded);
  ok("and says it did NOT lead", out.degraded.led === false, out.degraded);
}

console.log("\n== pinning does not protect a primary that FAILED its probe ==");
{
  // Answering slowly and not answering are different claims. Only the second
  // one says the chain should go somewhere else, and pinning does not touch it.
  const out = orderByHealth({
    primary: "gemini-flash-lite-latest",
    checked: [
      { model: "gemini-flash-lite-latest", ok: false, status: 503, ms: null },
      { model: "gemini-3.1-flash-lite", ok: true, ms: 1200 },
    ]
  });
  ok("a failed probe still loses the lead, pinned or not",
    out.chain[0] === "gemini-3.1-flash-lite", out.chain);
  ok("demoted, never dropped",
    out.chain[out.chain.length - 1] === "gemini-flash-lite-latest", out.chain);
  ok("reported as no answer", out.degraded.reason === "no answer", out.degraded);
  ok("and did not lead", out.degraded.led === false, out.degraded);
}

console.log("\n== the 2026-09-09 lite alias: why the slow rule stopped reordering ==");
{
  // What the measurement actually showed that day, and the reason for the pin:
  //
  //   gemini-flash-lite-latest   two-token probe     33.3s
  //   gemini-flash-lite-latest   REAL 50-page batch  33.9s, all fifty pages
  //
  // Near-identical, so the latency is fixed overhead in front of the request
  // rather than a model grinding — the probe predicted nothing about the batch.
  // Under the old rule the owner's chosen default lost the lead over that, for
  // no measured benefit.
  const checked = [
    { model: "gemini-flash-lite-latest", ok: true, ms: 33335 },
    { model: "gemini-2.5-flash-lite", ok: true, ms: 571 },
    { model: "gemini-3.1-flash-lite", ok: true, ms: 7870 },
  ];
  const out = orderByHealth({ primary: "gemini-flash-lite-latest", checked });
  ok("the owner's default still leads", out.chain[0] === "gemini-flash-lite-latest", out.chain);
  ok("58.4x slower, and reported as such", out.degraded.factor === 58.4, out.degraded);
  ok("flagged as leading anyway", out.degraded.led === true, out.degraded);
}

console.log("\n== a healthy alias keeps the lead ==");
{
  const out = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [
      { model: "gemini-flash-latest", ok: true, ms: 1200 },
      { model: "gemini-3.6-flash", ok: true, ms: 1072 },
    ]
  });
  ok("alias still first", out.chain[0] === "gemini-flash-latest", out.chain);
  ok("nothing reported as degraded", out.degraded === null);
}

console.log("\n== small absolute differences never reorder anything ==");
{
  // 40ms vs 200ms is 5x, but nobody waits on either. The floor decides.
  const out = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [
      { model: "gemini-flash-latest", ok: true, ms: 200 },
      { model: "gemini-3.6-flash", ok: true, ms: 40 },
    ]
  });
  ok("5x but under the floor, so the alias keeps the lead",
    out.chain[0] === "gemini-flash-latest", out.chain);
  ok("not called degraded", out.degraded === null);
}

console.log("\n== slow, but not slow ENOUGH, keeps the lead ==");
{
  const out = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [
      { model: "gemini-flash-latest", ok: true, ms: 9000 },   // over the floor
      { model: "gemini-3.6-flash", ok: true, ms: 3000 },      // only 3x
    ]
  });
  ok("3x is inside tolerance", out.chain[0] === "gemini-flash-latest", out.chain);
  ok("not degraded", out.degraded === null);
}

console.log("\n== nothing to compare against leaves the order alone ==");
{
  const alone = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [{ model: "gemini-flash-latest", ok: true, ms: 29160 }]
  });
  ok("a lone slow primary still leads — there is nowhere else to go",
    alone.chain.join(",") === "gemini-flash-latest", alone.chain);
  ok("not degraded, because degraded is a comparison", alone.degraded === null);

  const noProbe = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [{ model: "gemini-3.6-flash", ok: true, ms: 1000 }]
  });
  ok("a primary never probed leaves the order alone — no evidence either way",
    noProbe.degraded === null && noProbe.chain[0] === "gemini-flash-latest", noProbe.chain);
}

console.log("\n== a primary that FAILED its own probe does not keep the lead ==");
{
  // Caught by running against the live API on 2026-08-28: the alias returned
  // 503 to its own probe and the chain still led with it, so the first real
  // call would spend ten minutes rediscovering what one request had settled.
  const out = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [
      { model: "gemini-flash-latest", ok: false, status: 503, ms: 900 },
      { model: "gemini-3.6-flash", ok: true, ms: 1433 },
      { model: "gemini-3.5-flash-lite", ok: true, ms: 1296 },
    ]
  });
  ok("leads with a model that answered", out.chain[0] === "gemini-3.6-flash", out.chain);
  ok("alias demoted to last, not dropped",
    out.chain[out.chain.length - 1] === "gemini-flash-latest", out.chain);
  ok("reports why", out.degraded.reason === "no answer", out.degraded);
  ok("carries the status the probe saw", out.degraded.status === 503, out.degraded);
}

console.log("\n== a failed primary with no working fallback still leads ==");
{
  const out = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [
      { model: "gemini-flash-latest", ok: false, status: 503, ms: 900 },
      { model: "gemini-3.6-flash", ok: false, status: 503, ms: 800 },
    ]
  });
  ok("nowhere better to go, so the order stands",
    out.chain[0] === "gemini-flash-latest", out.chain);
  ok("not reported as degraded — everything is down, which the breaker owns",
    out.degraded === null);
}

console.log("\n== discovery probes the primary and returns the measured order ==");
{
  const probed = [];
  const MS = {
    "gemini-flash-latest": { ok: true, status: 200, ms: 29160 },
    "gemini-3.7-flash": { ok: false, status: 429, ms: 170 },
    "gemini-3.6-flash": { ok: true, status: 200, ms: 1072 },
    "gemini-3.5-flash": { ok: false, status: 503, ms: 4513 },
    "gemini-2.5-flash": { ok: false, status: 404, ms: 131 },
    "gemini-3.5-flash-lite": { ok: true, status: 200, ms: 11288 },
  };
  const out = await discoverChain({
    listModels: async () => ROSTER_2026_08_27,
    probe: async (m) => { probed.push(m); return MS[m] || { ok: true, status: 200, ms: 900 }; },
    readCache: () => null,
    writeCache: () => {},
  }, { limit: 4, now: 1000, primary: "gemini-flash-latest", prefer: "full", pinPrimary: false });

  ok("probed the primary first", probed[0] === "gemini-flash-latest", probed);
  ok("probed the primary PLUS the top 4", probed.length === 5, probed.length);
  ok("led with the fast model, not the slow alias",
    out.chain[0] === "gemini-3.6-flash", out.chain);
  ok("the alias sits last, still available", out.chain[out.chain.length - 1] === "gemini-flash-latest", out.chain);
  ok("surfaced the degradation for the UI", out.degraded && out.degraded.factor === 27.2, out.degraded);
}


console.log("\n== a crawling FALLBACK drops behind the quick ones ==");
{
  // The live roster on 2026-08-28: 3.5-flash answered the two-token probe in
  // 26,919ms and 3.5-flash-lite in 526ms, yet rank order put the slow one
  // first. Stepping off a failed leader would have landed on the 27-second
  // model — the failure the chain exists to avoid, one position later.
  const out = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [
      { model: "gemini-flash-latest", ok: false, status: 429, ms: 300 },
      { model: "gemini-3.6-flash", ok: true, ms: 1366 },
      { model: "gemini-3.5-flash", ok: true, ms: 26919 },
      { model: "gemini-3.5-flash-lite", ok: true, ms: 526 },
    ]
  });
  ok("quickest healthy model leads", out.chain[0] === "gemini-3.6-flash", out.chain);
  ok("the crawling fallback sits behind the quick one",
    out.chain.indexOf("gemini-3.5-flash-lite") < out.chain.indexOf("gemini-3.5-flash"), out.chain);
  ok("the failed primary is still last",
    out.chain[out.chain.length - 1] === "gemini-flash-latest", out.chain);
}

console.log("\n== comparable speeds keep newest-first order ==");
{
  const out = orderByHealth({
    primary: "gemini-flash-latest",
    checked: [
      { model: "gemini-flash-latest", ok: true, ms: 900 },
      { model: "gemini-3.6-flash", ok: true, ms: 1100 },
      { model: "gemini-3.5-flash", ok: true, ms: 1300 },
    ]
  });
  ok("nothing reshuffled when everything answers promptly",
    out.chain.join(",") === "gemini-flash-latest,gemini-3.6-flash,gemini-3.5-flash", out.chain);
}

console.log("\n== a primary that is ALSO a candidate gets probed once ==");
{
  // While the primary was always a `-latest` alias this could not happen: the
  // ranking drops aliases. The header selector lets a person pick a concrete
  // model, and on 2026-09-09 picking `gemini-3.5-flash-lite` probed it twice in
  // one round \u2014 a request spent learning what the line above had just learned.
  const probed = [];
  const out = await discoverChain({
    listModels: async () => ROSTER_2026_08_27,
    probe: async (m) => { probed.push(m); return { ok: true, status: 200, ms: 900 }; },
    readCache: () => null,
    writeCache: () => {},
  }, { limit: 3, now: 1000, primary: "gemini-3.5-flash-lite" });

  const seen = probed.filter((m) => m === "gemini-3.5-flash-lite");
  ok("probed the chosen model exactly once", seen.length === 1, probed);
  ok("no duplicates anywhere in the round",
    new Set(probed).size === probed.length, probed);
  ok("it still leads the chain", out.chain[0] === "gemini-3.5-flash-lite", out.chain);
  ok("and appears once in the chain too",
    out.chain.filter((m) => m === "gemini-3.5-flash-lite").length === 1, out.chain);
}

console.log("\n== the selector's hover hints say what each model DID ==");
{
  // The hints exist because a model name tells a person nothing. Every verdict
  // traces to the 2026-09-09 bake-off — one identical 50-page batch per model.
  const lite = modelNote("gemini-flash-lite-latest", { isDefault: true });
  ok("the default reads good", lite.verdict === "good", lite);
  ok("marked as measured, not guessed", lite.measured === true, lite);
  ok("says it is the default", /default/i.test(lite.note), lite.note);
  ok("quotes the time it actually took", /33\.9s/.test(lite.note), lite.note);

  const full = modelNote("gemini-3.8-flash");
  ok("3.8 reads poor", full.verdict === "poor", full);
  ok("names the 503 rather than hinting at it", /503/.test(full.note), full.note);
  ok("explains why full flash fails this job", /deliberates/.test(full.note), full.note);
  ok("does not claim to be the default", !/default/i.test(full.note), full.note);

  const mixed = modelNote("gemini-2.5-flash-lite");
  ok("the lite that failed reads mixed, not good", mixed.verdict === "mixed", mixed);
  ok("names both halves of what it did",
    /0\.6s/.test(mixed.note) && /503/.test(mixed.note), mixed.note);

  // Every full-flash model in the bake-off failed, so none may read good.
  for (const m of ["gemini-flash-latest", "gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]) {
    ok(`${m} never reads good`, modelNote(m).verdict === "poor", modelNote(m));
  }
}

console.log("\n== a model nobody measured gets a guess, labelled as one ==");
{
  // Google ships models faster than anyone re-runs a bake-off, so the untested
  // case is the common one over time. A guess presented AS a guess beats an
  // empty tooltip, and beats a confident sentence nobody measured.
  const newLite = modelNote("gemini-4.2-flash-lite");
  ok("unknown rather than good", newLite.verdict === "unknown", newLite);
  ok("says it was not measured", newLite.measured === false, newLite);
  ok("admits it in the text", /not measured/i.test(newLite.note), newLite.note);
  ok("still passes on what the tier did", /lite/i.test(newLite.note), newLite.note);

  const newFull = modelNote("gemini-4.2-flash");
  ok("an untested full flash is unknown, not poor", newFull.verdict === "unknown", newFull);
  ok("but carries the warning the measurement earned",
    /returned 503/.test(newFull.note), newFull.note);

  const alien = modelNote("some-other-model");
  ok("something off-roster claims nothing", alien.verdict === "unknown", alien);
  ok("and says so", /Nothing is known/.test(alien.note), alien.note);

  ok("a models/ prefix resolves the same", modelNote("models/gemini-3.8-flash").verdict === "poor");
  ok("junk never throws", modelNote(null).verdict === "unknown" && modelNote("").verdict === "unknown");
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
})();
