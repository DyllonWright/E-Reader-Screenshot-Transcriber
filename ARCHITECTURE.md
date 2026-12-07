# Architecture & Developer Context Guide

This document explains how the E-Reader Screenshot Transcriber is structured, how data flows through the pipeline, and what you need to know before making changes. Keep it updated alongside the codebase.

---

## System Overview

The tool has two operational modes:

1. **GUI Mode** (primary) — `run.bat` → `node gui/server.js` → browser-based SPA
2. **CLI Mode** (legacy) — `node processScreenshots.js` directly

The GUI holds two ways in: the **Screenshots** pipeline (one screenshot per
screen → Gemini → daily note) and **Bookend** mode (a book file + a few
anchors per session → a whole-book Reading note, no Gemini). See
[Bookend Mode](#bookend-mode).

Both modes share the same core processing logic. The GUI server re-implements the pipeline from `processScreenshots.js` using the same algorithms — the duplication is intentional to allow headless CLI operation without Express overhead.

---

## Directory Map

```
/
├── gui/
│   ├── server.js           Express backend (all API endpoints + pipeline execution)
│   ├── bookend.js          Bookend mode's routes (registered from server.js)
│   ├── lib/                Key ring, retry patience, pacing, Constellation scheduler,
│   │                       and Bookend's bookIndex / bookendSessions / journalSessions / screenAnchor
│   └── public/
│       ├── index.html      HTML structure — 4-step stepper SPA
│       ├── bookend.html/.js/.css  Bookend mode page
│       ├── style.css       All styling — CSS variables, glassmorphic dark theme
│       └── app.js          All frontend JS — state management, fetch/SSE, DOM updates
│
├── processScreenshots.js   Standalone CLI pipeline (no GUI, shares algorithm logic)
├── run.bat                 Windows launcher: checks Node, auto-installs deps, starts server, opens browser
│
├── screenshots/            Input: raw phone screenshots (Screenshot_YYYYMMDD_HHMMSS_*.jpg/.png)
├── output/                 Output: YYYY-MM-DD.md daily notes + YYYY-MM-DD Extracted Images/ subdirs
├── archive/                Archived raw screenshots after finalize: archive/YYYY-MM-DD/*.jpg (git-ignored)
├── .ocr_cache/             Auto-managed JSON cache: {text, isTextPage, mtime} per screenshot filename
├── .pipeline_cache/        Per-date pipeline state: {draftContent, illustrations, status} (git-ignored)
├── bookend/<id>/           Bookend library: source book, flattened book.json, state.json, cover (git-ignored)
├── .bookend_cache/         Screenshot OCR + purple-highlight reads for Bookend, by mtime (git-ignored)
├── meta.json               Auto-managed GUI persistence: {bookTitle, recentBooks[], imageContexts}
├── gemini_stats.json       Auto-managed call/request telemetry, 24hr UTC windows (git-ignored)
├── .env                    Secret: the GEMINI_API_KEY ring (git-ignored, as are .env.bak/.env.tmp)
└── eng.traineddata         Bundled Tesseract English language model (required by tesseract.js)
```

---

## Core Data Flow (GUI Mode)

```
run.bat
  └── node gui/server.js
        ├── Serves gui/public/ at http://localhost:3301
        └── Opens browser to http://localhost:3301

Browser (app.js)
  └── GET /api/status
        ├── Reads screenshots/ directory
        ├── Groups files by date (parseDateTimeFromFilename)
        ├── Runs parallel OCR via Tesseract scheduler (ensureOcrCached)
        ├── Classifies each screenshot: text or image (checkHeaderColors → cached isTextPage)
        └── Returns: { dates, groups, bookTitle, apiKeyPresent }

User selects date, optionally imports files, types illustration hints
  └── POST /api/upload (base64 JSON, one file at a time)
        ├── Writes file to screenshots/
        └── Pre-caches OCR immediately

User clicks "Run AI Transcription & Extractor"
  └── POST /api/save-contexts → saves hint text to meta.json
  └── GET /api/process-stream?date=YYYY-MM-DD (Server-Sent Events)
        │
        ├── Step 1: Read all OCR results from cache (ensureOcrCached)
        ├── Step 2: SINGLE Gemini API call to name all illustrations
        │     └── Bundles all {prevText, nextText, userNotes} per illustration
        │     └── Returns JSON array: [{file, bookTitle, description, filename}]
        │     └── Falls back to "Book Illustration N" if API fails
        ├── Step 3: Fuzzy deduplication on text pages only (findOverlapFuzzy)
        │     └── Slides anchor window from tail of prev → matches prefix of next
        │     └── Merges/trims overlapping content in-place
        ├── Step 4: SINGLE Gemini API call (batch ≤50 pages) for text cleanup
        │     └── Image placeholders [IMAGE: filename.jpg] pass through untouched
        └── Sends SSE "complete" event with {draftContent, illustrations[]}

User reviews illustration names, edits in text areas
  └── POST /api/finalize
        ├── For each illustration: Jimp loads screenshot, samples corners for bg color,
        │   crops bounding box (ignoring top/bottom 8%), writes to Extracted Images/
        ├── Replaces [IMAGE: filename.jpg] in draft with ![[filename.jpg]]
        ├── Writes output/YYYY-MM-DD.md (appends if file already exists)
        └── 100ms delay between each crop write for sequential Windows timestamps

Step 4 (Complete): user chooses screenshot cleanup
  └── GET /api/archive-stream?date=YYYY-MM-DD&mode=archive|delete (SSE, live heartbeat)
        ├── archive → fs.rename each raw screenshot into archive/YYYY-MM-DD/
        ├── delete → PowerShell (Microsoft.VisualBasic) sends them to the Recycle Bin
        └── markBatchArchived() stamps .pipeline_cache/<date>.json status="archived"
        → the batch leaves the active list and appears in the "recently archived" strip

User clicks "Show in System Explorer"
  └── POST /api/open-explorer {target} → exec('explorer.exe "<output|input|archive>"')
```

---

## Key Functions

### `gui/server.js`

| Function | Purpose |
|---|---|
| `parseDateTimeFromFilename(filename)` | Extracts `{date, time}` from `Screenshot_YYYYMMDD_HHMMSS_*.jpg` |
| `checkHeaderColors(image)` | Samples the center column for the reader header's blue (`#3f4863`) and green (`#3c5e51`) bands; returns `true` (**text page**) only when both appear |
| `colorDistance(c1, c2)` | Euclidean RGB distance, used by `checkHeaderColors` with a match threshold of `< 25` |
| `ensureOcrCached(filename, filePath)` | Checks `.ocr_cache/{filename}.json` for matching mtime; on miss runs Tesseract **and** `checkHeaderColors`, writes `{text, isTextPage, mtime}`; returns `{text, isTextPage}` |
| `getTesseractScheduler()` | Lazily initializes a shared Tesseract scheduler with `min(4, cpus-1)` workers |
| `generateContentWithRetry(prompt, onStatusUpdate, meta)` | Wraps Gemini `generateContent`: waits out a 503 for up to 10 min, rotates the key ring on a 429/403, stops on a bad request. See `gui/lib/`. |
| `findOverlapFuzzy(prevText, newText)` | Fuzzy-matches the tail of prev against the head of new to detect/trim scroll overlaps |
| `fuzzRatio(s1, s2)` | Pure-JS Levenshtein edit distance ratio (matches Python `fuzz.ratio` substitution cost=2 behavior) |
| `readMeta() / writeMeta(data)` | Reads/writes `meta.json` for persistent GUI state (bookTitle, imageContexts) |

### `processScreenshots.js` (CLI)

Contains the same algorithms (fuzzRatio, findOverlapFuzzy, checkHeaderColors, getIllustrationFilename, getFormattedTranscriptions). The main difference: illustration naming makes **one call per image** (not batched) and offers no interactive review step. If you improve the core algorithms, update **both files**.

---

## API Endpoints (`gui/server.js`)

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/status` | Full system scan: files, dates, OCR classification, saved settings, `recentBooks[]`, and `archivedInfo[]` (cleared batches) |
| `GET` | `/api/screenshot/:name` | Serve raw screenshot from `screenshots/`, falling back to `archive/<date>/` for cleared batches |
| `GET` | `/api/cropped/:date/:name` | Serve cropped image from `output/YYYY-MM-DD Extracted Images/` |
| `GET` | `/api/load-cache` | Return the saved `.pipeline_cache/<date>.json` for resuming/redoing a batch |
| `POST` | `/api/settings` | Save `bookTitle` to `meta.json` (maintaining the 3-slot `recentBooks` queue), optionally upsert an API key into the `.env` ring (never overwrites the file) |
| `POST` | `/api/save-contexts` | Merge illustration hint text into `meta.json imageContexts` |
| `POST` | `/api/upload` | Receive base64 image, write to `screenshots/`, run background OCR cache |
| `GET` | `/api/process-stream` | SSE stream: full OCR → naming → dedup → Gemini text pipeline for a date |
| `POST` | `/api/finalize` | Crop illustrations, replace placeholders, write MD and image files |
| `GET` | `/api/archive-stream` | SSE stream: after finalize, move a date's raw screenshots to `archive/<date>/` (`mode=archive`) or send them to the Recycle Bin (`mode=delete`); stamps the pipeline cache `status: "archived"` |
| `GET` | `/api/constellation-stream` | SSE stream: run Step 2 for many **text-only** dates at once (`?dates=a,b,c`, optional `&concurrency=1..8`). See **Constellation Run** below |
| `GET` | `/api/constellation-finish-stream` | SSE stream: finalize each landed date's draft into its note, then clear its screenshots (`?dates=a,b,c&mode=archive\|delete\|keep`) |
| `POST` | `/api/open-explorer` | Run `explorer.exe` pointing to `output/`, `input` (screenshots), or `archive` per `{target}` |
| `GET` | `/api/gemini-stats` | Fetch Gemini API response times, model specs, and token usage aggregated by 24hr UTC windows |
| `POST` | `/api/clear-gemini-stats` | Reset recorded Gemini stats history (`gemini_stats.json`) |
| `GET` | `/api/bookend/library` | Bookend: books in `bookend/`, plus the saved journal folder |
| `POST` | `/api/bookend/add-book` | Bookend: `{path}` or `{name, data}` (EPUB / PDF) → flatten into `bookend/<id>/` |
| `GET` | `/api/bookend/book/:id` | Bookend: meta, chapter list, saved state |
| `POST` | `/api/bookend/book/:id/state` | Bookend: save `readingStart`, `readingEnd`, `since`, `finished`, `sessions`, `noteTitle` |
| `POST` | `/api/bookend/book/:id/locate` | Bookend: `{text}` / `{page, of?}` / `{percent}` → a position |
| `GET` | `/api/bookend/scan-stream` | Bookend SSE: OCR a folder's `_Evie` screenshots, place each in a book (`?folder&since&until&suffix`) |
| `POST` | `/api/bookend/book/:id/journal` | Bookend: recover sessions from `YYYY-MM-DD.md` journal notes linking the book |
| `POST` | `/api/bookend/book/:id/build-sessions` | Bookend: screenshots + journal → sessions (keeps hand edits) |
| `GET` | `/api/bookend/book/:id/render` | Bookend: resolved sessions, per-day markdown, the stitched note |
| `POST` | `/api/bookend/book/:id/save` | Bookend: write `output/books/<Note Title>.md` + cover |

**Port:** `3301` for user runtime (`run.bat`), `3302` for developer / agent testing (`npm run dev` with `NO_AUTO_OPEN=1`). Avoids conflict with common dev servers on 3000.

---

## Frontend Architecture (`gui/public/app.js`)

Single `DOMContentLoaded` closure, no framework. Key state:

```js
appState = {
  bookTitle, recentBooks, apiKeyPresent,    // From /api/status
  dates, datesInfo, archivedInfo, groups,   // Active batches + cleared batches + per-file items
  totalScreenshots,                         // Count shown in the slim input-folder bar
  selectedDate,                             // User's selected batch
  draftContent,                             // Formatted MD text from Gemini (Step 2 output)
  illustrations                             // [{originalFile, suggestedName, time}] for review grid
}
```

**Batch statuses** (`datesInfo[].status`) drive the color-coded cards on Step 1:
`ocr_active` (Analyzing — cyan pulse) → `ocr_done` (Ready — green/go) → `paused`
(Resume Draft — amber) → `completed` (Finalized — violet). Once a finalized batch's
screenshots are archived/deleted it leaves `datesInfo` and reappears in `archivedInfo`
(the collapsed "recently archived" strip). The 3 most-recent archived batches show by
default; the flag button expands the rest. `recentBooks` renders as quick-switch chips
under the book-title field so concurrently-read books swap in one click.

**Step transitions** are managed by `setStepActive(stepIndicator, targetPanel)`, which toggles `.active` / `.completed` CSS classes.

**SSE log streaming** uses the native `EventSource` API. Event types:
- `log` → append to terminal
- `progress` → update progress bar width and label
- `error` → show error in terminal + back button
- `complete` → navigate to review panel with `reviewData` payload

**File uploads** use `FileReader.readAsDataURL()` to base64-encode each file and POST them one at a time to `/api/upload`.

**Review grid** renders `<textarea rows="2" resize="none">` for each illustration. The `value` is the AI-suggested name; user edits are read back at `POST /api/finalize` time.

---

## CSS Design System (`gui/public/style.css`)

All colors are defined as CSS variables at the `:root` level. Theme: **Esoteric Quasar Blue**.

| Variable | Value | Role |
|---|---|---|
| `--bg-dark` | `hsl(240, 30%, 4%)` | Deep space background |
| `--bg-card` | `rgba(10, 11, 24, 0.7)` | Glass panel background |
| `--primary` | `hsl(195, 100%, 43%)` | Quasar neon blue — buttons, active stepper, focus rings |
| `--primary-hover` | `hsl(188, 100%, 52%)` | Electric cyan hover |
| `--accent-purple` | `hsl(280, 50%, 42%)` | Nebula violet — background blob gradient |
| `--accent-cyan` | `hsl(190, 100%, 50%)` | High-energy cyan — timestamps, key status |
| `--accent-gold` | `hsl(42, 85%, 55%)` | Esoteric sacred gold — completed steps, success icon |
| `--accent-green` | `hsl(150, 80%, 40%)` | Terminal success log text |

To update the theme, change only the `:root` variables — all component styles inherit them.

**Ambient cosmos:** a fixed, `z-index: -1` `.cosmos` layer holds three slowly-drifting
blurred nebula blobs (`.bg-grad-1/2/3`) plus a `.starfield` of 60 JS-generated `.star`
dots that twinkle via CSS custom properties (`--min-op/--max-op/--dur/--delay`). It stays
purely decorative (`pointer-events: none`) and freezes under `prefers-reduced-motion`.

**Status palette classes** (Step 1 batch cards): `.batch-status-ocr_active` (cyan, pulsing),
`.batch-status-ocr_done` (green — Ready/go), `.batch-status-paused` (amber),
`.batch-status-completed` (violet — Finalized), `.batch-status-archived` (slate).

---

## Staying up when Gemini does not

Three modules under `gui/lib/`, added 2026-08-27/28 after a night that spent
**217 requests against a 50-request target and landed one success.** Each owns a
different reason to stop asking, and they behave oppositely on purpose.

| module | the question | the move |
|---|---|---|
| `geminiBreaker.js` | has this MODEL stopped answering anyone? | refuse, probe again in 2 min |
| `ringLatch.js` | has the RING run out of daily room? | refuse until midnight Pacific |
| `modelScout.js` | which models exist, and which are healthy? | discover, probe, order, cache |

### The breaker, and the two ways to reach its verdict

**A 5xx opens it after 3 failures, on one key alone.** The server named itself:
a dry key answers 429, a revoked key answers 403, and Google's text here names
the model — "this model is currently experiencing high demand". No key
attribution exists to be confused about, so one key's evidence is the endpoint's.

**Anything without a status needs 6 failures across 3 different keys.** A dropped
socket or a DNS blip really can belong to this machine rather than to the model,
and tripping every model in the chain on one flaky local minute would abandon a
run that only needed to wait.

The 5xx path was added 2026-09-09, when the distinct-key rule alone proved
**unreachable in the outage it was written for**. That run: six Constellation
calls, ~40 requests, every one `503 high demand`, and `rotations 0` on all six.
A 503 classifies TRANSIENT, transient never rotates a key, and a ring that never
rotates shows the breaker exactly ONE key — so three was unreachable by
construction, the breaker stayed closed all run, and the chain never stepped off
a saturated primary onto the healthy fallbacks sitting one position behind it.
Every call spent its full ten minutes instead.

Three, because the retry schedule waits 15s then 30s: the third 5xx lands about
45 seconds in, and the call steps to a fallback there. Replaying the real
numbers: 2026-08-27 costs 3 requests rather than 217, and 2026-09-09 steps to a
working model in 45 seconds rather than failing six days after an hour.

Half-open admits **exactly one** caller. `blocked()` reports; `admit()` commits
and claims the probe slot. Without that split, four concurrent days all see the
cooldown expire at the same instant and fire together — four requests to answer
a one-request question. A claimed slot carries a lease so a caller that dies
mid-probe cannot wedge the breaker shut.

### The latch, and why it counts distinct ACCOUNTS

Google meters the free tier **per project, not per key**, and this ring holds
several keys per account (`alex.reader@example.com` and `alex.reader #2`
draw on one pool). Counting keys would call one project running out "the ring is
dry" while eleven keys still had room, so `accountOf()` collapses a label to its
account first.

Dated, not timed: it holds for the Pacific day it was set on and lifts itself
when that date rolls. The decision sits on the **give-up path**, not beside the
rotation — `Patience.consider` returns STOP on its own once the rotation budget
is spent, and `keys.rotate()` on a 13-key ring always finds another candidate,
so a latch placed by the rotation never ran.

### The scout, and why nothing here names a model

A hardcoded fallback list rots exactly like a pinned primary: `gemini-2.5-flash`
answered `404 no longer available` the day this was written. So the scout asks
`models.list`, ranks, probes the top few with an identical two-token prompt,
keeps what answered, and caches for a day.

**The ranking leads with flash-LITE, and the tier split outranks the version
number.** One identical 50-page batch — the pipeline's real prompt, ~17k input
tokens — sent to each model on the same key on 2026-09-09:

```
gemini-flash-latest      503   29.5s
gemini-3.8-flash         503    9.4s
gemini-3.7-flash         503   24.0s
gemini-3.6-flash         503  192.6s
gemini-3.5-flash-lite    200   34.8s   14,347 out, 0 thinking, all 50 pages
gemini-flash-lite-latest 200   33.9s   14,603 out, 0 thinking, all 50 pages
```

Every full flash refused and both lites answered, so the split that matters runs
across the tier rather than down the version numbers — a 2.5-lite that answers
outranks a 3.8-flash that does not. The reason sits in the `thinking` column:
full flash deliberates before it writes, and at this prompt size the free tier
declines to serve that. The work is deterministic reformatting — strip OCR
noise, bold a timestamp, join wrapped lines — with no reasoning in it to reward,
and both tiers carry the identical 1,048,576-token context and 65,536-token
output ceiling, so nothing gets traded for the change. The primary alias moved
with it: `gemini-flash-lite-latest`, still floating, still nothing pinned. Full
flash stays in the chain **behind** the lites — on a day the lite tier goes
down, a slow answer beats none. Pass `prefer: "full"` to restore newest-first.

**A two-token probe does not predict a fifty-page call.** That morning's scout
timed `gemini-flash-latest` at 1,082ms and led with it; the six real calls that
followed all returned 503. The probe still earns its request — it catches the
404s and the out-of-tier 429s below — but passing it means only that the model
exists for this key, never that it will serve the batch. Hence a bake-off at
real size behind the ranking, not probe latency alone.

**Probing is not optional.** `gemini-3.7-flash` appears in the listing and 429s
on this tier, and a 429 reads as "dry key" everywhere else — an unprobed
out-of-tier model would march the ring through all 13 keys.

**Ordering is by measured health, because slow never trips a breaker.** The
alias took 29,160ms to answer two tokens while `gemini-3.6-flash` took 1,072ms;
a 50-page batch met that as a timeout reported as a 503. Absolute latency cannot
judge this (a real batch legitimately takes a minute), but the probe prompt is
identical across models, so those numbers compare. A model answering **≥5×
slower than the best AND above 8s** drops behind the quick ones — the primary
included, demoted but never dropped. A primary that fails its own probe goes
last too: evidence one request old is still evidence.

**A verdict taken during an outage expires in 20 minutes, not a day.** `3.5-flash`
answered 503 to one check and 200 to the next, minutes apart; believing the bad
snapshot for a day would bench a live model.

**The cache is keyed to the terms it was reached under** — which alias led, and
which half of the tier the ranking preferred — not to its age alone. A verdict
reached under different terms answers a different question however recently it
was reached. Without this, moving the primary to the lite alias would have taken
effect tomorrow: the file written at 11:10 on 2026-09-09 still led with
`gemini-flash-latest` and still had twenty-three hours of credibility left.

**A merely SLOW primary keeps the lead** (`pinPrimary`, default since
2026-09-09). The demotion rule above was calibrated on a full-flash alias that
answered two tokens in 29,160ms and then met a fifty-page prompt as a timeout.
That inference does not survive contact with the lite alias:

```
gemini-flash-lite-latest   two-token probe     33.3s
gemini-flash-lite-latest   REAL 50-page batch  33.9s, all fifty pages
```

Near-identical, so the latency is fixed overhead in front of the request rather
than a model grinding through tokens — the probe predicted nothing about the
batch, and demoting on it cost the owner their chosen default for no measured
benefit. Slowness is still measured and still reported (`degraded.led` tells the
banner it led anyway); it just stops silently reordering the chain. Two guards
make that safe to give up: the breaker opens on three 5xx from one key in ~45s,
and a primary that fails its own **probe** still loses the lead — not answering
and answering slowly are different claims. Pass `pinPrimary: false` for the old
behaviour.

Rebuilding the chain **adopts** the previous breakers. Fresh ones would forgive
every model the run had just watched fail, so a model proven dead a minute ago
would re-enter rotation because someone pressed Check now.

### Choosing a model from the header

A selector sits in the header beside Dev Stats. It writes `primaryModel` to
`meta.json` via `POST /api/model`, which then re-probes — the cached verdict was
reached under the old primary, and the cache is keyed to that, so it could not
answer the new question anyway. Precedence: `GEMINI_MODEL` in `.env` wins (the
selector reports itself locked rather than pretending to work), then the saved
choice, then `DEFAULT_PRIMARY_MODEL`.

Its options come from whatever the scout probed this session plus the default, so
a model Google ships appears without an edit. Each one hovers what it actually
did on a real 50-page batch — `modelNote()` in `modelScout.js` owns those
verdicts, and a model nobody measured gets an inference from its tier that says
plainly that nobody measured it. A dot carries the verdict of whatever is
**serving**, which differs from the pick whenever the chain has stepped past it.

One thing that only broke once the selector existed: while the primary was always
a `-latest` alias it could never collide with a ranked candidate, because the
ranking drops aliases. Picking a concrete model made it collide, and the round
probed it twice. `discoverChain` de-duplicates its probe list now.

`GEMINI_MODEL` in `.env` overrides the primary. `POST /api/reset-model-breaker`
(`{rediscover:true}`) clears both breaker and latch and re-probes.

---

## Constellation Run

Added 2026-08-27, after Gemini's 503 rate made a serial backlog painful: one day
at a time meant ten minutes of silence per day before a failure surfaced.

**Switch reads OFF by default.** Step 1's batch header carries a toggle plus a
`?` popover (progressive disclosure — hover reveals, click pins). Turning it on
converts the batch cards into a multi-select.

### What qualifies

`constellationVerdict()` in `gui/server.js` owns the rule, and `/api/status`
ships its answer per date as `constellationEligible` / `constellationReason`
alongside `textCount` / `imageCount` / `pendingCount`. A date qualifies only when
it reads `ocr_done` **and holds zero illustrations**.

| condition | verdict |
|---|---|
| pending OCR / `ocr_active` | skipped — "still analyzing" |
| `imageCount > 0` | skipped — "N illustrations to crop" |
| `paused` | skipped — "draft already waiting" |
| `completed` | skipped — "already finalized" |
| `ocr_done`, zero images | **eligible** |

Illustrations want names and crop boxes chosen by a person, and an unattended run
over thirty days cannot stop halfway to ask about one. A loose image day never
blocks the text days behind it — the run steps over it and says why, on the card.
`transcribeTextOnlyDate` re-checks against the OCR cache rather than trusting the
browser, since a page open for an hour holds an hour-old answer.

### The scheduler (`gui/lib/constellation.js`)

Deliberately knows nothing about Gemini, OCR, or the filesystem — it takes dates
plus a `runOne(date, round)` and owns three decisions:

| decision | default | why |
|---|---|---|
| how many run at once | `maxInFlight: 4` | `pace.reserve()` already spaces every call 12s apart globally, so this governs how many REPLIES the run waits on concurrently — how much work one 503 can stall |
| what happens on a rejection | queue for the next round | each attempt already carries the 10-minute patience budget from `geminiRetry` |
| when to stop | `rounds: 3` | three rounds ≈ 30 minutes, then "failed all 3 rounds, try again later" |

An error carrying `noRetry` (set by `markFatal`) skips the remaining rounds:
a 400, a safety block, an empty ring, or a day holding illustrations answers the
same on round 3 as on round 1.

Because the 12s pace gate serializes call STARTS regardless of caller, running
four days concurrently never raises the request rate — it only overlaps the
waiting. `.pipeline_cache/<date>.partial.json` still banks each finished 50-page
batch, so a retry round resumes rather than re-billing.

### Step 2 in run mode

The console shows the **orchestrator only** — rounds opening and closing, days
starting, landing, giving up. Four days of Gemini chatter interleaved in one
scroll reads as noise. Per-day output records as it arrives into
`appState.constellationLogs[date]`, and a board tile expands that day into the
same terminal (the board doubles as the tab strip; `is-viewing` marks the open
one). An error logged on an unwatched day marks its tile with a dot.

### Step 4 in run mode

`showConstellationFinish()` swaps the single-batch cleanup for a run list, then
one **Mark all finished & archive** press drives
`/api/constellation-finish-stream`: per date it calls `finalizeBatch()` (the same
function `POST /api/finalize` calls — extracted so the bulk path cannot drift
from the single one) and then `archiveBatch()`. `mode=keep` writes the notes and
leaves the screenshots. A date already stamped `completed` skips the finalize and
goes straight to cleanup, so a repeat press cannot double-append a note.

---

## Bookend Mode

The owner reads long books by text-to-speech and screenshots
only the bookends of each sitting (sometimes one in the middle, sometimes no
closing one). Bookend mode takes the book file itself and lifts each
sitting's stretch out of it, then writes the note in the shape of the recent
`Book Readings/*.md` notes: blank line, `![[<title> cover.jpg|300]]`, days
newest-first headed `# Finished Reading` / `# Reading` / `# Started Reading`
(the oldest day always takes "Started"),
one `**HH:MM:SS**` chunk per ~1,900-character screen.

### Pieces (`gui/lib/`, all pure, tested in `__tests__/bookend.test.js`)

| File | Owns |
|---|---|
| `bookIndex.js` | EPUB → paragraphs (own zip reader over `zlib.inflateRaw`; no dependency), PDF via optional `pdfjs-dist`, cover extraction, a 3-word-shingle index, `locate()` |
| `screenAnchor.js` | Tesseract words + pixel sampler → screen text and the **purple TTS highlight** (`rgb(90,75,92)` on `rgb(42,42,42)`, measured on Evie's dark theme) |
| `bookendSessions.js` | shots → sittings, journal merge, the timeline (`resolveSessions`), chunking, rendering |
| `journalSessions.js` | daily notes → sittings from lines linking `[[<Title> by <Author> Reading]]` |

### Locating a screenshot

`locate()` votes: every 3-word run of the OCR that also occurs in the book
votes for an alignment, and neighbouring alignments pool (OCR drops and
doubles words). A screen counts as from a book at ≥25% of its runs found, so a
mixed folder sorts itself across the library — a screen from one book
scores `null` against another. With purple on screen the anchor is the
highlighted sentence; without it, the whole screen's block (top for a start,
bottom for an end).

### The one timeline rule

Lay sittings end to end on a clock that runs only while reading. Every known
position pins a point on that clock: screenshots, a typed phrase, a page, a
percent, "Began at", "finished" + "Ends at". Between pins, position grows in
proportion to reading time; past the last pin it grows at the measured pace
(median over sittings pinned at both ends), else 950 chars/min.

That one rule yields every mode:

| Evidence | Outcome |
|---|---|
| both bookends every sitting | reproduced exactly |
| missing closing screenshot | borrows the next sitting's opener (`next start`) |
| text between two screenshot sittings | joins the earlier sitting, which runs on at the measured pace (warned) |
| times only + "finished" (a book heard away from the phone) | split by sitting length (`time split`), snapped to paragraph starts |
| `~` before an anchor | a guess: pins like any anchor, but evidence that contradicts it wins |
| `p 118` on an EPUB | estimated at 2,000 chars/page; `p 118/320` scales by the real page count |
| two anchors under 2,500 chars apart in the wrong order | the same screen shot twice — the next sitting's start wins |

Every boundary carries its `source`, which the table colours: cyan = pinned
by evidence, violet = carried from a neighbour, green = the book's edge,
gold = time split, dashed = guess.

### Journal recovery

A line linking the book marks a sitting: its own `HH:MM`, else the nearest
timed line above; the end = the next timed line, when 5–180 minutes later. An
untimed line ("Read some [[…]]") borrowed a time that can sit hours early, so
it folds into the next screenshot sitting that day; a sitting whose screenshots
already closed does not swallow a later journal sitting (shots over four
minutes, then a journal sitting half an hour later). A list item opening with the link names the
book and records nothing. When the built note title finds no links (EPUB
titles arrive mangled), the journal's own most-used link opening with the
title's first words becomes the note title. Only daily notes get read, and only
matching lines leave the route.

---

## Illustration Detection Logic

The key insight: the Evie e-reader always paints a top bar when reading text — a blue status band above a green chapter-progress band. When an illustration goes full-screen, both bands disappear. Detection reads those two header colors directly from the pixels rather than from OCR text, so it no longer depends on which words a page happens to contain.

```
checkHeaderColors(image)            // samples the vertical center column, x = width/2
  ├── blue band  #3f4863 (rgb 63,72,99)  within y ∈ [6%, 10%] of height
  └── green band #3c5e51 (rgb 60,94,81)  within y ∈ [9%, 14%] of height
        match = Euclidean RGB distance < 25

  → both bands found   → TEXT page  (isTextPage = true)
  → either band absent → IMAGE page (full-screen illustration, isTextPage = false)
```

The result caches as `isTextPage` alongside the OCR text, so OCR content never gates the classification — a sparse or near-empty reading page (the original false-positive bug) still classifies as text because its header bands remain. `isTextPage` is the **sole** classifier across every code path (`/api/status`, `/api/process-stream`, and the CLI). Legacy cache entries written before this scheme carry no `isTextPage`; the pipeline detects that, recomputes `checkHeaderColors`, and writes the flag back on next read.

> **Why color, not OCR words:** the earlier classifier keyed on header *words* ("Evie", "Contents", "Sleep", "Read") in the OCR output. Chapter starts, quote screens, and tables of contents hide the header text — and a page with little body text yields few words — so genuine text pages fell through to "image." Reading the header *band colors* keys on a UI element present on every reading page regardless of text content.

Cropping logic (separate from detection) uses Jimp to find the bounding box of non-background pixels (sampled from image corners), ignoring the top and bottom 8% of height where on-screen UI overlays may appear.

---

## Gemini API Quota Strategy

Free tier limit: **20 requests/day** on `gemini-flash-lite-latest` (the GUI's
`dailyQuotaTarget` holds the authoritative number; AI Studio holds the real one).

Calls per processing run:
1. **Illustration naming**: always **1 call** (all illustrations bundled in one prompt)
2. **Text cleanup**: **ceil(mergedPages / 50) calls** — typically 1–2 for a normal reading day

A *call* and a *request* differ, and the meter tracks both. One call that fought
through a demand spike sends several requests, and the daily gauge reads
`totalRequests` — reading `totalCalls` there is what let 2026-07-27 record 4
calls against 8 real requests and show a 40% day as 20%.

To change the model, set `GEMINI_MODEL` in `.env` — both `PRIMARY_MODEL` in
`gui/server.js` and `MODEL_NAME` in `processScreenshots.js` read it. Current
primary: `gemini-flash-lite-latest`, with the discovered chain behind it.

---

## Key Ring, Patience, and Pacing (`gui/lib/`)

Three modules ported from ClipPipeline's `foundation/` and mission-control's
`shared/env-key-ring`, added 2026-08-27 after a 503 investigation. Each one owns
a decision the old single retry loop conflated.

| module | owns | the failure it ends |
|---|---|---|
| `keyRing.js` | which key runs, and rotating to the next | one key in `.env`, and a run that dies when it runs dry |
| `geminiRetry.js` | how long to wait, and whether waiting helps at all | 503 and 429 sharing one 30-second budget |
| `geminiPace.js` | the 12s rate window, and rotating *before* a ceiling | the call that discovers the ceiling is a call that failed |

### The policy, in one table

| fault | waiting helps? | the move |
|---|---|---|
| 503 / 500 / dropped connection | yes | back off, jittered 15→30→60→120s, **10 minutes** total |
| 429 / RESOURCE_EXHAUSTED | no — the key is dry | **rotate**, spending no transient try |
| 403 / revoked key | never | rotate off it, mark it dead for the run |
| 400 / bad request / safety block | never | stop at once |
| anything unrecognised | unknown | stop — the report is how it stops being unrecognised |
| a reply that ARRIVED unusable | n/a | its own budget of 3, never the transient one |

### The `.env` layout IS the state

Several keys, one uncommented, a label above each:

```dotenv
# Adam
GEMINI_API_KEY=AIza...
# D Data
#GEMINI_API_KEY=AIza...
```

On a 429 the ring comments the dry key out, uncomments the next, and rewrites
the file — so the next run *starts* on a key with room. Only the `#` moves;
lines, order, labels and line endings survive exactly, and `.env.bak` holds the
file as last written by hand.

`ENV_KEY_RING_PATH` points the ring at a shared file instead — mission-control's
`~/.env-key-ring/keys.env` is the same format, so one line borrows every key the
`ask-google` tool already rotates through.

**`.gitignore` must name `.env.bak` and `.env.tmp` explicitly.** The pattern
`.env` matches that one name, and both of those carry real key values.

### Resumable batches

Each finished text-cleanup batch lands in `.pipeline_cache/<date>.partial.json`
before the next one goes out, keyed by a hash of its own chunk. A failure on
batch 3 of 4 no longer discards batches 1 and 2, and the rerun reuses them for
zero API calls. The file gets deleted once the whole run lands.

### Tests

`npm test` — 171 assertions across `gui/lib/__tests__/`, no network and no real
`.env`. `retryLoop.test.js` stubs the SDK and the clock, so ten minutes of
patience costs no wall time, and drives the loop through a 503 spike, a dry key,
a revoked key, a ring gone dry, and an unusable reply.
`constellation.test.js` drives the parallel scheduler through a day that 503s
its way to a later round, a fatal that skips the remaining rounds, a concurrency
cap, and a cancelled run.

---

## Filename Conventions

Screenshots: `Screenshot_YYYYMMDD_HHMMSS_*.jpg` or `.png`
- Parsed by regex: `/^Screenshot_(\d{8})_(\d{6})/`

Extracted illustrations: `YYYY MM DD Book Title Short Description.jpg`
- Spaces as separators (not underscores or dashes) — matches natural language sorting in Obsidian
- Sanitized by: `s.replace(/[\/\\?%*:|"<>]/g, "").replace(/\s+/g, " ").trim()`

Daily notes: `output/YYYY-MM-DD.md`
- Always start with `# Reading – [[YYYY-MM-DD]]`
- Append-safe: existing header is detected and content is added after it

---

## Extending the Pipeline

**Add a new processing step:**
1. Add a new SSE `sendEvent("log", ...)` block inside the `/api/process-stream` handler.
2. Update `appendLog` logic in `app.js` if a new event type is needed.

**Add a new persistent setting:**
1. Add the field to the `readMeta()` / `writeMeta()` return shape.
2. Add a form input to `index.html` Step 1.
3. POST it to `/api/settings` or create a new endpoint.
4. Read it back in `loadStatus()` in `app.js`.

**Change the output Markdown format:**
- Edit the `getFormattedTranscriptions` prompt string in `gui/server.js` (and mirror in `processScreenshots.js`).
- Update the `![[filename.jpg]]` replacement regex if Obsidian embed syntax changes.

**Change crop behavior:**
- Edit the Jimp bounding box scan inside `POST /api/finalize` in `gui/server.js`.
- The `0.08` / `0.92` boundary constants control how much of the top/bottom to ignore during crop detection.
