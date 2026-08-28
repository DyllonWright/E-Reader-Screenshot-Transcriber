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

// Names that answer `generateContent` but not for this pipeline's purpose —
// audio, images, video, embeddings, research agents. Matching on the NAME reads
// as fragile, and it is; the probe below is the real gate, and this only keeps
// the probe from spending requests on obvious non-candidates.
const OFF_PURPOSE = /(tts|image|audio|video|vision|embed|lyria|banana|omni|deep-research|thinking|guard|aqa)/i;

// Preview and experimental builds get skipped: they carry their own quotas and
// vanish without notice, which is the failure this module exists to end.
const UNSTABLE = /(preview|exp|experimental|latest-\d|test)/i;

/**
 * Order candidate model names newest-first, best-tier-first.
 *
 * Pure, so the ranking gets tested against a fixed roster rather than against
 * whatever Google served that morning.
 *
 * The order: higher version wins; at equal version a full `flash` beats a
 * `flash-lite`, because lite trades quality for speed and this pipeline cleans
 * OCR text where quality shows. Aliases (`gemini-flash-latest`) sort LAST here
 * — the caller puts the primary alias at the head of the chain deliberately,
 * and a second copy of it among the fallbacks would waste a probe.
 */
function rankModels(names, { tier = "flash" } = {}) {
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

  scored.sort((a, b) => {
    if (b.version !== a.version) return b.version - a.version;
    if (a.lite !== b.lite) return a.lite - b.lite;
    return a.name.localeCompare(b.name);
  });

  return scored.map((s) => s.name);
}

/** True when a cache entry may still be believed. */
function cacheIsFresh(cache, now, ttlMs) {
  return Boolean(cache) &&
    Array.isArray(cache.chain) &&
    cache.chain.length > 0 &&
    typeof cache.checkedAt === "number" &&
    (now - cache.checkedAt) < ttlMs;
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
async function discoverChain(io, opts = {}) {
  const {
    limit = DEFAULT_LIMIT,
    ttlMs = DEFAULT_TTL_MS,
    tier = "flash",
    now = Date.now(),
    force = false
  } = opts;
  const log = io.log || (() => {});

  if (!force && io.readCache) {
    const cache = io.readCache();
    if (cacheIsFresh(cache, now, ttlMs)) {
      log(`Model chain from cache (checked ${new Date(cache.checkedAt).toISOString()}): ${cache.chain.join(" → ")}`);
      return { chain: cache.chain, checked: cache.checked || [], cached: true };
    }
  }

  let listed = [];
  try {
    listed = await io.listModels();
  } catch (err) {
    log(`Could not list models (${err.message}) — keeping whatever the cache held.`);
    const cache = io.readCache ? io.readCache() : null;
    if (cache && Array.isArray(cache.chain) && cache.chain.length) {
      return { chain: cache.chain, checked: cache.checked || [], cached: true };
    }
    return { chain: [], checked: [], cached: false };
  }

  const ranked = rankModels(listed, { tier }).slice(0, limit);
  log(`Ranked candidates: ${ranked.join(", ") || "(none)"} — probing each once.`);

  const checked = [];
  const chain = [];
  for (const model of ranked) {
    let verdict;
    try {
      verdict = await io.probe(model);
    } catch (err) {
      verdict = { ok: false, status: null, ms: null, error: err.message };
    }
    checked.push({ model, ...verdict });
    if (verdict.ok) {
      chain.push(model);
      log(`  ${model}: answered in ${verdict.ms}ms — kept.`);
    } else {
      log(`  ${model}: ${verdict.status || verdict.error || "no answer"} — dropped.`);
    }
  }

  if (io.writeCache && chain.length > 0) {
    io.writeCache({ checkedAt: now, chain, checked });
  }

  return { chain, checked, cached: false };
}

module.exports = {
  rankModels,
  discoverChain,
  cacheIsFresh,
  DEFAULT_LIMIT,
  DEFAULT_TTL_MS,
};
