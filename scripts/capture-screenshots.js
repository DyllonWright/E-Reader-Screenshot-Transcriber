#!/usr/bin/env node
//
// Regenerate the README screenshots against INVENTED data.
//
// Not a build step and not a dependency of anything: run it by hand when the
// interface changes enough that the images in the README stop matching it.
//
//   npm i -D puppeteer-core          # once; deliberately not in package.json,
//                                    # so a normal install stays small
//   npm run dev                      # port 3302
//   node scripts/capture-screenshots.js
//
// ## Why the interception, and why you must keep it
//
// `/api/status` and `/api/gemini-stats` are replaced inside the page before the
// interface renders, so the book titles, dates, batch counts, archive rows, key
// label and telemetry in every image are fabrications.
//
// The telemetry half is the one that matters. `.gitignore` excludes
// `gemini_stats.json` on the grounds that it "publishes the timestamps of
// reading sessions" — and the first capture of the Dev Stats panel, taken
// before this stub existed, showed real batch dates and real token counts. It
// leaked precisely what that gitignore line protects. Screenshot anything in
// this GUI without the interception and you will do the same.
//
// Chrome comes from the puppeteer cache; point CHROME at any Chromium build.

const path = require("path");
const REPO = path.join(__dirname, "..");
const puppeteer = require(path.join(REPO, "node_modules/puppeteer-core"));

const CHROME = process.env.CHROME_PATH ||
  "C:/Users/djwri/.cache/puppeteer/chrome/win64-150.0.7871.24/chrome-win64/chrome.exe";
const OUT = path.join(REPO, "docs");
const BASE = process.env.PREVIEW_URL || "http://localhost:3302";

// Public-domain titles, invented dates, a fake key label. No real reading.
const SANITISE = `
window.__realFetch = window.__realFetch || window.fetch;
window.__stage = window.__stage || 'batches';
const DATES = ['2026-04-12','2026-04-14','2026-04-17'];
const mk = (d, i) => ({
  date: d, status: 'ocr_done', constellationEligible: i !== 1,
  totalFiles: [17,19,16][i], ocrCachedCount: [17,19,16][i],
  textCount: [17,18,16][i], illustrationCount: [0,1,0][i]
});
window.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('/api/status')) {
    const res = await window.__realFetch(url, opts);
    const data = await res.json();
    data.bookTitle = 'The Voyage of the Beagle';
    data.recentBooks = ['The Voyage of the Beagle', 'Meditations', 'On the Origin of Species'];
    data.apiKeyMasked = 'reading••••••••@example.com · 3f9a1c72';
    data.apiKeyPresent = true;
    data.keyRing = { total: 3, backups: 2, active: { label: 'reading••••••••@example.com', fingerprint: '3f9a1c72' } };
    data.dates = DATES;
    data.datesInfo = DATES.map(mk);
    data.archivedInfo = [
      { date: '2026-04-09', fileCount: 21, mode: 'archive', archivedAt: '2026-04-09T20:00:00Z', status: 'archived' },
      { date: '2026-04-06', fileCount: 14, mode: 'archive', archivedAt: '2026-04-06T21:30:00Z', status: 'archived' }
    ];
    data.totalUncached = 0;
    data.screenshotCount = 52;
    data.inputFolderCount = 52;
    data.ocrActive = false;
    return { ok: true, json: async () => data };
  }
  if (u.includes('/api/gemini-stats')) {
    // NEVER the real file. gemini_stats.json is gitignored in this repo
    // precisely because it "publishes the timestamps of reading sessions",
    // so a screenshot of it would leak exactly what that line protects.
    const call = (model, sec, inTok, outTok, items) => ({
      type: 'transcription', model, durationSec: sec, durationMs: sec * 1000,
      inputTokens: inTok, outputTokens: outTok, totalTokens: inTok + outTok,
      timestamp: '2026-04-17T20:14:02.000Z', itemCount: items,
      status: 'success', attempts: 1, requests: 1, rotations: 0
    });
    return { ok: true, json: async () => ({
      success: true, dailyQuotaTarget: 20,
      stats: {
        lastRun: {
          date: '2026-04-17', timestamp: '2026-04-17T20:14:02.000Z',
          stage2TotalDurationMs: 41200, stage2TotalDurationSec: 41.2,
          geminiDurationMs: 39800, geminiDurationSec: 39.8,
          callsCount: 1, totalInputTokens: 8905, totalOutputTokens: 8449,
          totalTokens: 17354,
          ocrStats: { totalScreenshots: 16, hits: 16, misses: 0, hitRatePct: 100, durationMs: 12 },
          dedupStats: { textPagesCount: 16, duplicatesDiscarded: 1, trimmedChars: 2140, rawTextChars: 41200, finalTextChars: 38600, reductionPct: 6.3 },
          yieldStats: { totalWords: 6685, wordsPerPage: 417.8, tokensPer100Words: 259 },
          quotaStats: { callsToday: 2, requestsToday: 2, quotaLimit: 20, quotaUsedPct: 10 },
          keyRing: { active: { label: 'reading••••••••@example.com', fingerprint: '3f9a1c72' }, total: 3, backups: 2 },
          calls: [call('gemini-flash-lite-latest', 39.8, 8905, 8449, 16)]
        },
        dailyStats: {
          '2026-04-17': { utcDate: '2026-04-17', totalCalls: 2, totalDurationMs: 74300, avgDurationMs: 37150,
            totalInputTokens: 17420, totalOutputTokens: 15980, totalTokens: 33400,
            models: { 'gemini-flash-lite-latest': 2 },
            calls: [call('gemini-flash-lite-latest', 39.8, 8905, 8449, 16), call('gemini-flash-lite-latest', 34.5, 8515, 7531, 15)] },
          '2026-04-14': { utcDate: '2026-04-14', totalCalls: 2, totalDurationMs: 71100, avgDurationMs: 35550,
            totalInputTokens: 16880, totalOutputTokens: 15220, totalTokens: 32100,
            models: { 'gemini-flash-lite-latest': 2 },
            calls: [call('gemini-flash-lite-latest', 36.2, 8440, 7610, 19)] },
          '2026-04-12': { utcDate: '2026-04-12', totalCalls: 1, totalDurationMs: 33900, avgDurationMs: 33900,
            totalInputTokens: 8200, totalOutputTokens: 7400, totalTokens: 15600,
            models: { 'gemini-flash-lite-latest': 1 },
            calls: [call('gemini-flash-lite-latest', 33.9, 8200, 7400, 17)] }
        },
        history: []
      }
    }) };
  }
  return window.__realFetch(url, opts);
};
`;

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    defaultViewport: { width: 1500, height: 940, deviceScaleFactor: 2 },
    args: ["--force-color-profile=srgb", "--hide-scrollbars"]
  });
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(SANITISE);
  await page.goto(BASE, { waitUntil: "networkidle2" });
  await new Promise((r) => setTimeout(r, 4000));

  const shots = [];

  // 1 — Step 1, the batch list and the model picker.
  await page.screenshot({ path: path.join(OUT, "screenshot-step1-import.png") });
  shots.push("screenshot-step1-import.png");

  // 2 — Constellation Run armed.
  await page.evaluate(() => {
    const t = document.getElementById("toggle-constellation");
    if (t && !t.checked) t.click();
  });
  await new Promise((r) => setTimeout(r, 1200));
  await page.screenshot({ path: path.join(OUT, "screenshot-constellation.png") });
  shots.push("screenshot-constellation.png");

  // 3 — the model picker, opened, with its hover hints readable.
  const box = await page.$("#model-pick");
  if (box) {
    await page.evaluate(() => {
      const el = document.getElementById("model-pick");
      el.scrollIntoView({ block: "center" });
    });
    const clip = await page.evaluate(() => {
      const r = document.getElementById("model-pick").getBoundingClientRect();
      return { x: Math.max(0, r.x - 300), y: Math.max(0, r.y - 8), width: r.width + 340, height: r.height + 16 };
    });
    await page.screenshot({ path: path.join(OUT, "screenshot-model-picker.png"), clip });
    shots.push("screenshot-model-picker.png");
  }

  // 4 — Dev Stats.
  await page.evaluate(() => {
    const b = document.getElementById("btn-dev-stats");
    if (b) b.click();
  });
  await new Promise((r) => setTimeout(r, 1800));
  await page.screenshot({ path: path.join(OUT, "screenshot-dev-stats.png") });
  shots.push("screenshot-dev-stats.png");

  console.log("wrote:\n  " + shots.join("\n  "));
  await browser.close();
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });
