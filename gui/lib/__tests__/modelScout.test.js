// Tests for model discovery, ranking, and the ModelChain fallback.
//
// The roster below is the REAL one `models.list` returned on 2026-08-27, so the
// ranking gets exercised against the names Google actually shipped rather than
// against a tidy invention.
"use strict";

const { rankModels, discoverChain, cacheIsFresh, orderByHealth } = require("../modelScout");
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
  ok("newest first", ranked[0] === "gemini-3.7-flash", ranked[0]);
  ok("then 3.6", ranked[1] === "gemini-3.6-flash", ranked[1]);
  ok("full flash beats lite at the same version",
    ranked.indexOf("gemini-3.5-flash") < ranked.indexOf("gemini-3.5-flash-lite"), ranked);
  ok("drops preview builds", !ranked.some(n => /preview/.test(n)), ranked);
  ok("drops the alias — the caller heads the chain with it",
    !ranked.includes("gemini-flash-latest"), ranked);
  ok("drops pro (different tier and quota)", !ranked.some(n => /pro/.test(n)), ranked);
  ok("drops omni / banana / lyria / deep-research",
    !ranked.some(n => /omni|banana|lyria|research/.test(n)), ranked);
  ok("keeps the withdrawn 2.5 in the ranking (the PROBE removes it, not the name)",
    ranked.includes("gemini-2.5-flash"), ranked);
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
  }, { limit: 4, now: 1000 });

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

console.log("\n== a fresh cache spends no requests at all ==");
{
  let probes = 0;
  let listed = 0;
  const cache = { checkedAt: 5000, chain: ["gemini-3.6-flash"], checked: [] };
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
  const out = orderByHealth({ primary: "gemini-flash-latest", checked: REAL });
  ok("stops leading with the slow alias", out.chain[0] === "gemini-3.6-flash", out.chain);
  ok("keeps it in the chain rather than dropping it",
    out.chain.includes("gemini-flash-latest"), out.chain);
  ok("puts it LAST, behind every healthy model",
    out.chain[out.chain.length - 1] === "gemini-flash-latest", out.chain);
  ok("reports the measurement that decided it", out.degraded.factor === 27.2, out.degraded);
  ok("names both sides of the comparison",
    out.degraded.bestModel === "gemini-3.6-flash" && out.degraded.ms === 29160, out.degraded);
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
  }, { limit: 4, now: 1000, primary: "gemini-flash-latest" });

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

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
})();
