// gui/lib/modelScout.js
//
// Which models exist right now, and which of them actually answer.
//
// The owner's constraint, 2026-08-27: "I preferred the flash-latest since they
// update it so often — I don't want it to break and have to manually change
// EVERY api thing every time." A hardcoded fallback list has exactly that
// problem one level down: `gemini-2.5-flash` answered 404 "no longer available"
// the day this was written, so a list written today rots the same way a pinned
// model does.
//
// So nothing here names a model. The scout ASKS the API what exists
// (`models.list`), ranks what came back newest-first, spends one two-token
// request on each of the top few to learn which ones really answer, and caches
// the verdict for a day. The fallback chain therefore rewrites itself as Google
// ships models, and a withdrawn model drops out on its own.
//
// WHY PROBE AT ALL, rather than trusting the listing: `gemini-3.7-flash`
// appeared in the listing and returned 429 on first contact — present, but not
// for this tier. A 429 reads as "dry key" everywhere else in this codebase, so
// an unprobed model outside the tier would march the key ring through all
// thirteen keys before failing. One cheap probe per candidate per day buys
// immunity from that.
//
// The IO comes in as arguments — `listModels` and `probe` — so the ranking and
// the caching get tested without a network.
"use strict";

// Candidates to probe. Beyond a handful the probing costs more than the
// resilience buys: the chain only ever needs somewhere to go while the primary
// misbehaves.
const DEFAULT_LIMIT = 4;

// A day. Model rosters change on Google's release cadence, not on ours.
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

// ...but only for a verdict where EVERY candidate answered. A probe that lands
// during an outage records a healthy model as dead, and a day is far too long
// to believe that: 3.5-flash answered 503 to one check on 2026-08-28 and 200 to
// the next, minutes apart. When any candidate failed, the verdict keeps only
// this much credibility, so the chain re-checks soon instead of running a day
// on a snapshot of a bad minute.
const DEFAULT_DOUBTED_TTL_MS = 20 * 60 * 1000;

// How many times slower than the best answer a model may be before the chain
// stops leading with it. Five, against a measurement that made the case: on
// 2026-08-27 the alias answered a two-token prompt in 29,160ms and
// `gemini-3.6-flash` answered the same prompt in 1,072ms — twenty-seven times.
// A model that slow never FAILS on a small prompt, so no breaker sees it; it
// fails on a fifty-page one, as a timeout reported as a 503, ten minutes later.
const DEFAULT_SLOW_FACTOR = 5;

// ...and never below this, so a 40ms-vs-200ms difference reorders nothing.
// Only a wait a person would notice counts as degradation.
const DEFAULT_SLOW_FLOOR_MS = 8000;

// Does a merely SLOW primary lose the lead? Since 2026-09-09, no.
//
// The rule above was calibrated on 2026-08-27 against a full-flash alias that
// answered two tokens in 29,160ms and then met a fifty-page prompt as a timeout.
// The inference — slow probe, therefore doomed batch — held for that model and
// does not hold for this one. Measured the same day the primary moved to the lite
// alias:
//
//   gemini-flash-lite-latest   two-token probe  33.3s
//   gemini-flash-lite-latest   REAL 50-page batch  33.9s, all fifty pages
//
// Nearly identical. That is fixed queueing overhead in front of the request, not
// a model grinding through tokens — so the probe latency predicted nothing about
// the batch, and demoting on it cost the owner their chosen default for no
// measured benefit. A slow probe still gets REPORTED, because a person watching a
// 34-second call deserves to know why; it just stops silently reordering the
// chain.
//
// Two guards make that safe to give up. The breaker now opens on three 5xx from
// one key (~45s), so a primary that genuinely stops serving gets stepped past
// mid-run rather than at the end of a ten-minute call. And a primary that fails
// its own PROBE still loses the lead below — that is evidence of not answering,
// which is a different claim from answering slowly.
const DEFAULT_PIN_PRIMARY = true;

// Names that answer `generateContent` but not for this pipeline's purpose —
// audio, images, video, embeddings, research agents. Matching on the NAME reads
// as fragile, and it is; the probe below is the real gate, and this only keeps
// the probe from spending requests on obvious non-candidates.
const OFF_PURPOSE = /(tts|image|audio|video|vision|embed|lyria|banana|omni|deep-research|thinking|guard|aqa)/i;

// Preview and experimental builds get skipped: they carry their own quotas and
// vanish without notice, which is the failure this module exists to end.
const UNSTABLE = /(preview|exp|experimental|latest-\d|test)/i;

// Which half of the flash tier leads: `"lite"` (the default) or `"full"`.
//
// Measured 2026-09-09, one identical 50-page batch — the pipeline's real prompt,
// ~17k input tokens — sent to each model on the same key, minutes apart:
//
//   gemini-flash-latest      503   29.5s
//   gemini-3.8-flash         503    9.4s
//   gemini-3.7-flash         503   24.0s
//   gemini-3.6-flash         503  192.6s
//   gemini-3.5-flash-lite    200   34.8s   14,347 out, 0 thinking, all 50 pages
//   gemini-flash-lite-latest 200   33.9s   14,603 out, 0 thinking, all 50 pages
//
// EVERY full flash refused and BOTH lites answered, which says the split that
// matters here runs across the tier, not down the version numbers. The reason
// sits in the `thinking` column: full flash deliberates before it writes, and on
// a prompt this size that deliberation is what the free tier declines to serve.
// Lite spends none of it.
//
// The work is deterministic reformatting — strip OCR noise, bold a timestamp,
// join wrapped lines. It has no reasoning in it to reward, so the tier that
// reasons buys nothing here and costs the run. Both tiers carry the identical
// 1,048,576-token context and 65,536-token output ceiling, so nothing gets
// traded away for it.
//
// Full flash stays in the chain BEHIND the lites rather than being dropped: on a
// day the lite tier goes down, a slow answer beats none.
const DEFAULT_PREFER = "lite";

/**
 * Order candidate model names newest-first, best-tier-first.
 *
 * Pure, so the ranking gets tested against a fixed roster rather than against
 * whatever Google served that morning.
 *
 * The order: the preferred half of the tier first (see `DEFAULT_PREFER` — lite,
 * on the 2026-09-09 measurement), then higher version wins within each half.
 *
 * That inverts what this function did until 2026-09-09, which read "at equal
 * version a full `flash` beats a `flash-lite`, because lite trades quality for
 * speed and this pipeline cleans OCR text where quality shows." The premise was
 * never tested and the bake-off contradicts both halves of it: lite returned all
 * fifty pages correctly formatted, and full flash returned nothing at all.
 *
 * Aliases (`gemini-flash-latest`) sort LAST here — the caller puts the primary
 * alias at the head of the chain deliberately, and a second copy of it among the
 * fallbacks would waste a probe.
 */
function rankModels(names, { tier = "flash", prefer = DEFAULT_PREFER } = {}) {
  const wantLite = prefer !== "full";
  const scored = [];

  for (const raw of names || []) {
    const name = String(raw).replace(/^models\//, "");
    if (!name.startsWith("gemini-")) continue;
    if (OFF_PURPOSE.test(name)) continue;
    if (UNSTABLE.test(name)) continue;
    if (!name.includes(tier)) continue;
    if (name.endsWith("-latest")) continue;      // the alias, handled by the caller

    const version = name.match(/gemini-(\d+(?:\.\d+)?)/);
    if (!version) continue;

    scored.push({
      name,
      version: parseFloat(version[1]),
      lite: /-lite/.test(name) ? 1 : 0
    });
  }

  // The two preferences do not merely mirror each other, and the asymmetry is
  // the point. Leading with lite rests on a measurement at real prompt size, so
  // it outranks the version number outright: a 2.5-lite that answers serves this
  // pipeline better than a 3.8-flash that returns 503. Leading with full rests
  // on nothing stronger than a preference, so it stays what it always was — a
  // tie-break WITHIN a version, never a reason to reach past a newer model.
  scored.sort((a, b) => {
    if (wantLite && a.lite !== b.lite) return b.lite - a.lite;
    if (b.version !== a.version) return b.version - a.version;
    if (a.lite !== b.lite) return a.lite - b.lite;
    return a.name.localeCompare(b.name);
  });

  return scored.map((s) => s.name);
}

/**
 * Order a verified chain, demoting the primary only when measurably degraded.
 *
 * THE COMPARISON IS ONLY FAIR BECAUSE THE PROMPT IS IDENTICAL. Every latency
 * here comes from the same two-token probe, so the numbers mean the same thing
 * across models. Absolute latency from real traffic would not work: a fifty-page
 * batch legitimately takes a minute, and a threshold that tolerated that would
 * never notice a model taking a minute to say "OK".
 *
 * With `pinPrimary` (the default — see `DEFAULT_PIN_PRIMARY`), the primary keeps
 * the lead whenever it ANSWERED, however slowly, and the slowness is reported
 * rather than acted on. Pass `pinPrimary: false` to let latency reorder the
 * chain, which is what this did before 2026-09-09.
 *
 * Either way a primary that FAILED its probe drops behind the models that
 * answered. Not answering and answering slowly are different claims, and only
 * the first one says the chain should go elsewhere.
 *
 * `degraded.led` tells the caller which happened, so a banner can say "leading
 * anyway" rather than "leading with the quicker model" and be right both times.
 *
 * @param {object} opts
 * @param {string} opts.primary          the alias the owner wants leading
 * @param {object[]} opts.checked        [{model, ok, ms}] from the probes
 * @param {boolean} [opts.pinPrimary]    keep the lead when merely slow
 * @returns {{chain: string[], degraded: null|{model, ms, bestModel, bestMs, factor, led}}}
 */
function orderByHealth({ primary, checked = [], slowFactor = DEFAULT_SLOW_FACTOR,
                         slowFloorMs = DEFAULT_SLOW_FLOOR_MS,
                         pinPrimary = DEFAULT_PIN_PRIMARY } = {}) {
  const answered = checked.filter((c) => c.ok && Number.isFinite(c.ms));
  const primaryProbe = answered.find((c) => c.model === primary) || null;
  const primaryAttempt = checked.find((c) => c.model === primary) || null;
  const others = answered.filter((c) => c.model !== primary);

  // Ranked order already; keep it, and only ask whether the primary leads.
  const fallbacks = others.map((c) => c.model);

  if (others.length === 0) {
    // Nowhere else to go, so the order cannot improve on itself.
    return { chain: [primary, ...fallbacks], degraded: null };
  }

  // The primary was probed and did NOT answer, while others did.
  //
  // Leaving it in front here was a real bug, caught by running this against the
  // live API on 2026-08-28: the alias returned 503 to its own probe, and the
  // chain still led with it — so the first real call would spend its full
  // ten-minute patience and eight requests rediscovering what the one-request
  // probe had just established. Evidence a moment old is still evidence.
  if (primaryAttempt && !primaryProbe) {
    const bestOther = others.reduce((a, b) => (b.ms < a.ms ? b : a));
    const slowTest = (ms) => ms >= slowFloorMs && (ms / Math.max(1, bestOther.ms)) >= slowFactor;
    return {
      chain: [...healthyFirst(others, slowTest), primary],
      degraded: {
        model: primary,
        ms: null,
        status: primaryAttempt.status || null,
        bestModel: fallbacks[0],
        bestMs: others[0] ? others[0].ms : null,
        factor: null,
        reason: "no answer",
        led: false
      }
    };
  }

  if (!primaryProbe) {
    // Never probed at all — no evidence either way, so leave the order alone.
    return { chain: [primary, ...fallbacks], degraded: null };
  }

  const best = others.reduce((a, b) => (b.ms < a.ms ? b : a));
  const isSlow = (ms) => ms >= slowFloorMs && (ms / Math.max(1, best.ms)) >= slowFactor;
  const factor = primaryProbe.ms / Math.max(1, best.ms);
  const degraded = isSlow(primaryProbe.ms);

  if (!degraded) return { chain: [primary, ...healthyFirst(others, isSlow)], degraded: null };

  const note = {
    model: primary,
    ms: primaryProbe.ms,
    bestModel: best.model,
    bestMs: best.ms,
    factor: Math.round(factor * 10) / 10,
    reason: "slow",
    led: pinPrimary
  };

  // Pinned: slow is a thing to SAY, not a thing to act on. The 50-page batch
  // that mattered took the same 34 seconds as the probe did.
  if (pinPrimary) return { chain: [primary, ...healthyFirst(others, isSlow)], degraded: note };

  // Unpinned: demoted, not dropped. It stays in the chain behind the healthy
  // models, so it still serves if every faster one goes down.
  return { chain: [...healthyFirst(others, isSlow), primary], degraded: note };
}

/**
 * Rank order, but any model that is itself crawling drops behind the rest.
 *
 * The fallbacks used to keep pure newest-first order, which the live roster on
 * 2026-08-28 showed to be wrong: `gemini-3.5-flash` answered the two-token
 * probe in 26,919ms and `gemini-3.5-flash-lite` in 526ms, yet the slow one sat
 * ahead of the quick one. Stepping off a failed leader would have landed on the
 * twenty-seven-second model — the exact failure the chain exists to avoid,
 * reached one position later.
 *
 * Order within each group stays as ranked, so newer still beats older among
 * models that answer at comparable speed.
 */
function healthyFirst(entries, isSlow) {
  const quick = [];
  const crawling = [];
  for (const entry of entries) (isSlow(entry.ms) ? crawling : quick).push(entry.model);
  return [...quick, ...crawling];
}

// --- What each model did on a REAL batch ------------------------------------
//
// The selector in the header hovers these. They exist because the two-token
// probe a person can see in the log says almost nothing about the job: on
// 2026-09-09 the scout timed `gemini-flash-latest` at 1,082ms and led with it,
// and the six real calls that followed all returned 503.
//
// So every verdict here comes from ONE identical 50-page batch — the pipeline's
// actual prompt, ~17k input tokens — sent to each model on the same key that
// day. Not a synthetic probe, and not a guess.
const BAKE_OFF_DATE = "2026-09-09";

const MEASURED = {
  "gemini-flash-lite-latest": { verdict: "good", ms: 33900, note: "Answered in 33.9s with all 50 pages and no thinking tokens." },
  "gemini-3.5-flash-lite":    { verdict: "good", ms: 34800, note: "Answered in 34.8s with all 50 pages and no thinking tokens." },
  "gemini-3.1-flash-lite":    { verdict: "good", ms: 39200, note: "Answered in 39.2s with all 50 pages and no thinking tokens." },
  "gemini-2.5-flash-lite":    { verdict: "mixed", ms: null, note: "Answered a two-token check in 0.6s, then returned 503 on the real batch — the oldest lite, and the least dependable of them." },
  "gemini-flash-latest":      { verdict: "poor", ms: null, note: "Returned 503 (29.5s)." },
  "gemini-3.8-flash":         { verdict: "poor", ms: null, note: "Returned 503 (9.4s)." },
  "gemini-3.7-flash":         { verdict: "poor", ms: null, note: "Returned 503 (24.0s)." },
  "gemini-3.6-flash":         { verdict: "poor", ms: null, note: "Returned 503, after grinding for 192.6s." },
};

// Why the full-flash models fail this particular job, said once.
const WHY_FULL_FAILS =
  "Full flash deliberates before it writes, and the free tier will not serve that " +
  "on a prompt this size. Reformatting OCR text rewards no reasoning anyway.";

const WHY_LITE_WORKS =
  "Lite spends no thinking tokens and carries the same 1M-token context and 65k " +
  "output ceiling, so it gives up nothing this pipeline uses.";

/**
 * A one-line hover hint for `model`, and a verdict word to colour it with.
 *
 * Measured models get what they actually did. Anything else gets an inference
 * from its tier, clearly labelled as untested — a guess presented as a guess
 * beats an empty tooltip, and beats a confident sentence nobody measured.
 *
 * @returns {{verdict: "good"|"mixed"|"poor"|"unknown", note: string, measured: boolean}}
 */
function modelNote(model, { isDefault = false } = {}) {
  const name = String(model || "").replace(/^models\//, "");
  const known = MEASURED[name];
  const lead = isDefault ? "This project's default. " : "";

  if (known) {
    const why = known.verdict === "poor" ? ` ${WHY_FULL_FAILS}`
      : known.verdict === "good" ? ` ${WHY_LITE_WORKS}`
      : "";
    return {
      verdict: known.verdict,
      measured: true,
      note: `${lead}On a real 50-page batch, ${BAKE_OFF_DATE}: ${known.note}${why}`
    };
  }

  const lite = /-lite(-latest)?$/.test(name) || /-lite-/.test(name);
  if (lite) {
    return {
      verdict: "unknown",
      measured: false,
      note: `${lead}Not measured here. Every lite model tested on ${BAKE_OFF_DATE} handled a real 50-page batch. ${WHY_LITE_WORKS}`
    };
  }
  if (/flash/.test(name)) {
    return {
      verdict: "unknown",
      measured: false,
      note: `${lead}Not measured here — but every full-flash model tested on ${BAKE_OFF_DATE} returned 503 on a real batch. ${WHY_FULL_FAILS}`
    };
  }
  return {
    verdict: "unknown",
    measured: false,
    note: `${lead}Not measured here. Nothing is known about how it handles a 50-page batch.`
  };
}

/**
 * True when a cache entry may still be believed.
 *
 * `want` names the question the cached answer was supposed to answer — which
 * alias led, and which half of the tier the ranking preferred. A verdict reached
 * under different terms answers a different question, however recently it was
 * reached, so it expires the moment the terms change rather than a day later.
 * Without this, moving the primary to the lite alias would have taken effect
 * tomorrow: the file written at 11:10 on 2026-09-09 still led with
 * `gemini-flash-latest` and still had twenty-three hours of credibility left.
 */
function cacheIsFresh(cache, now, ttlMs, doubtedTtlMs = DEFAULT_DOUBTED_TTL_MS, want = null) {
  if (!cache || !Array.isArray(cache.chain) || cache.chain.length === 0) return false;
  if (typeof cache.checkedAt !== "number") return false;
  if (want) {
    // `undefined` on an older cache file reads as "written before anyone asked",
    // which is a mismatch — re-probe once and the file carries the terms after.
    if (cache.primary !== want.primary) return false;
    if (cache.prefer !== want.prefer) return false;
  }
  // A verdict recorded while something was failing gets believed briefly; one
  // recorded with everything answering gets believed all day.
  const budget = cache.doubted ? Math.min(doubtedTtlMs, ttlMs) : ttlMs;
  return (now - cache.checkedAt) < budget;
}

/**
 * Build a verified fallback chain, spending at most `limit` probe requests.
 *
 * @param {object}   io
 * @param {Function} io.listModels  async () => [names]
 * @param {Function} io.probe       async (model) => {ok, status, ms}
 * @param {Function} [io.readCache] () => cache object or null
 * @param {Function} [io.writeCache](cache)
 * @param {Function} [io.log]
 * @param {object}   [opts] {limit, ttlMs, tier, now, force}
 * @returns {Promise<{chain: string[], checked: object[], cached: boolean}>}
 */
/**
 * The model Google really routed a numbered name to, or null.
 *
 * `models.list` keeps listing a deprecated name after Google starts routing it
 * elsewhere: on 2026-10-09 `gemini-3.5-flash` answered as `gemini-3.6-flash`
 * and `gemini-3.7-flash` as `gemini-3.8-flash`, both still listed. Read from
 * the probe's own reply (`modelVersion`), so the next deprecation needs no edit
 * here. An alias (`-latest`) routes by design and never counts, and a dated
 * build of the same model (`<name>-05-2026`) answers for itself. Mirrors
 * `redirected_to` in ClipPipeline's `foundation/model_scout.py`.
 */
function redirectedTo(model, verdict) {
  const served = String((verdict && verdict.served) || "").replace("models/", "");
  if (!served || !(verdict && verdict.ok) || String(model).endsWith("-latest")) return null;
  if (served === model || served.startsWith(`${model}-`)) return null;
  return served;
}

async function discoverChain(io, opts = {}) {
  const {
    limit = DEFAULT_LIMIT,
    ttlMs = DEFAULT_TTL_MS,
    doubtedTtlMs = DEFAULT_DOUBTED_TTL_MS,
    tier = "flash",
    prefer = DEFAULT_PREFER,
    now = Date.now(),
    force = false,
    // The alias the caller wants leading. Probed ALONGSIDE the candidates so
    // its latency can be compared against theirs on an identical prompt —
    // without that measurement a merely-slow primary is invisible, because
    // slow-but-200 never trips a breaker.
    primary = null,
    slowFactor = DEFAULT_SLOW_FACTOR,
    slowFloorMs = DEFAULT_SLOW_FLOOR_MS,
    pinPrimary = DEFAULT_PIN_PRIMARY
  } = opts;
  const log = io.log || (() => {});

  if (!force && io.readCache) {
    const cache = io.readCache();
    if (cacheIsFresh(cache, now, ttlMs, doubtedTtlMs, { primary, prefer })) {
      log(`Model chain from cache (checked ${new Date(cache.checkedAt).toISOString()}): ${cache.chain.join(" → ")}`);
      return {
        chain: cache.chain,
        checked: cache.checked || [],
        degraded: cache.degraded || null,
        cached: true
      };
    }
  }

  let listed = [];
  try {
    listed = await io.listModels();
  } catch (err) {
    log(`Could not list models (${err.message}) — keeping whatever the cache held.`);
    const cache = io.readCache ? io.readCache() : null;
    if (cache && Array.isArray(cache.chain) && cache.chain.length) {
      return {
        chain: cache.chain,
        checked: cache.checked || [],
        degraded: cache.degraded || null,
        cached: true
      };
    }
    return { chain: [], checked: [], degraded: null, cached: false };
  }

  const ranked = rankModels(listed, { tier, prefer }).slice(0, limit);
  // The primary goes through the SAME probe as the candidates. One extra
  // request a day, and it is the only way to learn that the alias answers but
  // takes twenty-nine seconds to do it.
  //
  // De-duplicated, and that matters now the primary need not be an alias. The
  // ranking drops `-latest` names, so while the primary was always an alias it
  // could never collide with a candidate. Since the header selector lets a
  // person pick a concrete model, it can: choosing `gemini-3.5-flash-lite`
  // probed it twice in one round (seen 2026-09-09), spending a request to learn
  // something the previous line had just learned.
  const toProbe = [...new Set(primary ? [primary, ...ranked] : ranked)];
  log(`Probing: ${toProbe.join(", ") || "(none)"} — one two-token request each.`);

  const checked = [];
  const chain = [];
  for (const model of toProbe) {
    let verdict;
    try {
      verdict = await io.probe(model);
    } catch (err) {
      verdict = { ok: false, status: null, ms: null, error: err.message };
    }
    const redirect = redirectedTo(model, verdict);
    if (redirect) {
      // Not a model of its own any more, so stepping onto it from a failing
      // `redirect` would land on the same backend. Kept out of `ok` so the
      // chain never holds it, and out of `doubted` below, because a redirect
      // is a fact about the listing, not an outage.
      checked.push({ model, ...verdict, ok: false, redirectedTo: redirect });
      log(`  ${model}: answers as ${redirect} — a deprecated name, dropped.`);
      continue;
    }
    checked.push({ model, ...verdict });
    if (verdict.ok) {
      if (model !== primary) chain.push(model);
      log(`  ${model}: answered in ${verdict.ms}ms — kept.`);
    } else {
      log(`  ${model}: ${verdict.status || verdict.error || "no answer"} — dropped.`);
    }
  }

  // Ordering is a separate decision from verification, and stays pure.
  let ordered = chain;
  let degraded = null;
  if (primary) {
    const verdict = orderByHealth({ primary, checked, slowFactor, slowFloorMs, pinPrimary });
    ordered = verdict.chain;
    degraded = verdict.degraded;
    // Name what actually LEADS, which is the highest-ranked healthy model — not
    // `bestModel`, which is merely the quickest. They differ whenever a newer
    // model answers a little slower than an older one.
    const leader = ordered[0] || primary;
    if (degraded && degraded.reason === "slow" && degraded.led) {
      log(`${degraded.model} answered, but in ${degraded.ms}ms against ` +
          `${degraded.bestMs}ms from ${degraded.bestModel} — ${degraded.factor}x slower. ` +
          `Keeping the lead anyway: a slow two-token probe has not predicted a slow ` +
          `batch on this alias, and the breaker steps past a model that truly stops serving.`);
    } else if (degraded && degraded.reason === "slow") {
      log(`${degraded.model} answered, but in ${degraded.ms}ms against ` +
          `${degraded.bestMs}ms from ${degraded.bestModel} — ${degraded.factor}x slower. ` +
          `Leading with ${leader} until it recovers.`);
    } else if (degraded) {
      log(`${degraded.model} did not answer its own check (${degraded.status || "no status"}). ` +
          `Leading with ${leader} rather than spending a full call to learn it again.`);
    }
  }

  // Did anything fail this round? Then this verdict describes a moment, not a
  // roster, and it should not outlive the moment by much.
  const doubted = checked.some((c) => !c.ok && !c.redirectedTo);

  if (io.writeCache && ordered.length > 0) {
    io.writeCache({ checkedAt: now, primary, prefer, chain: ordered, checked, degraded, doubted });
  }
  if (doubted) {
    log(`Some candidates failed this check, so the verdict expires in ` +
        `${Math.round(Math.min(doubtedTtlMs, ttlMs) / 60000)}m rather than a day.`);
  }

  return { chain: ordered, checked, degraded, doubted, cached: false };
}

module.exports = {
  rankModels,
  redirectedTo,
  orderByHealth,
  modelNote,
  discoverChain,
  cacheIsFresh,
  DEFAULT_LIMIT,
  DEFAULT_PREFER,
  DEFAULT_TTL_MS,
  DEFAULT_DOUBTED_TTL_MS,
  DEFAULT_SLOW_FACTOR,
  DEFAULT_SLOW_FLOOR_MS,
  DEFAULT_PIN_PRIMARY,
};
