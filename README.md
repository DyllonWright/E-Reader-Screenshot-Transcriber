# E-Reader Screenshot Transcriber

> *"The palest ink is better than the best memory."* — Chinese proverb

A local pipeline that turns a pile of e-reader screenshots into a dated, searchable Markdown note. Tesseract reads the pixels on your own machine, fuzzy matching stitches overlapping pages back into continuous prose, full-screen illustrations get cropped and named from their surrounding context, and a single batched Gemini call cleans the day into something you would actually want to re-read. Everything lands in `output/YYYY-MM-DD.md` with Obsidian-style embeds, ready to drop straight into a vault.

📺 **[Watch the usage guide](https://youtu.be/qgqcT_7qKWU)**

![The import step: daily batches, the model picker, and the book settings](docs/screenshot-step1-import.png)

*Step 1. Screenshots land in dated batches, each showing how many pages OCR has already cached. The header names the model doing the work. Every screenshot on this page uses invented books and dates — see [Screenshots](#screenshots).*

## Why this exists

Reading on a phone produces screenshots. A passage lands, you press the buttons, and the moment goes into the camera roll — hundreds of them, stacked like pressed flowers. The words inside stay locked in pixels: you cannot search them, quote them, link them, or fold them into anything you write later. The archive grows while the reading evaporates.

The usual advice splits three ways. Export highlights from your bookstore — which works only when you bought the book there and read it in their app. Retype the passages by hand — which nobody sustains past week two. Or push the images through a generic cloud OCR — which charges per page, ships your reading list to a stranger, and hands back a wall of noise: page numbers, battery icons, clock times, and the same paragraph three times over.

That last complaint deserves attention, because it explains why raw OCR alone never finished the job. **Screenshots overlap.** Scroll a little, capture again, and the top of the new image repeats the tail of the old one. An honest transcription has to find that seam and sew it, not staple the pages together and call it a day.

So this tool does the whole job locally first and reaches for the network last. A worker pool sized to your CPU runs Tesseract across every screenshot and caches each result, so re-runs cost nothing. A pixel check on the reader's header band sorts text pages from illustrations — which means a near-empty chapter opener classifies correctly instead of passing for a picture. Fuzzy Levenshtein matching locates the overlap between consecutive pages and merges them. Illustrations get cropped to their bounding box. Only then does Gemini see anything, and only twice: one batched call names every illustration, one cleans the day's text. A typical reading day spends **one or two API calls** total.

Your books stay yours, your reading list stays on your machine, and the day comes out as a note you can actually use.

Nothing else did this, so this had to exist. Now it does, and you can have it for free.

## How it works

One reading day flows through in a single pass. The two Gemini calls appear in cyan; the cache path in green costs nothing at all:

```mermaid
flowchart TD
    A(["Import screenshots via the GUI"]) --> B["Parallel Tesseract OCR<br/>worker pool sized to CPU cores"]
    B --> C{"OCR cache hit?"}
    C -->|yes| D["Reuse cached text + classification<br/>zero API calls, near-instant"]
    C -->|no| E["Read once, then cache<br/>text · isTextPage · mtime"]
    D --> F{"Header-color band:<br/>text page or illustration?"}
    E --> F
    F -->|"text page"| G["Fuzzy overlap dedup<br/>Levenshtein seam-finding · trim · merge"]
    F -->|"illustration"| H["Auto-crop to bounding box<br/>corner-sampled background"]
    H --> I[["Gemini call 1<br/>name every illustration at once,<br/>using surrounding text as context"]]
    G --> J[["Gemini call 2<br/>clean and format the prose<br/>up to 50 pages per call"]]
    I --> K["Review + rename grid<br/>edit any filename before writing"]
    J --> K
    K --> L["Finalize:<br/>sequential chronological crop writes"]
    L --> M(["output/YYYY-MM-DD.md<br/>timestamped text + Obsidian embeds"])

    classDef gemini fill:#0891b2,stroke:#164e63,color:#fff;
    classDef cache fill:#065f46,stroke:#022c22,color:#fff;
    class I,J gemini;
    class D cache;
```

Two details carry most of the weight. The **classifier** keys on a UI band that appears on every reading page rather than on word count, so sparse pages — chapter starts, pull quotes, tables of contents — never get misfiled as artwork. The **deduplicator** slides an anchor window from the tail of one page against the head of the next and scores it with a pure-JavaScript edit-distance ratio, so a mid-scroll double-capture collapses into one continuous passage.

## A day in the life

You read forty minutes before bed, screenshotting whatever lands. Two of those captures overlap, and one holds a full-page diagram:

```mermaid
flowchart LR
    subgraph cap["Tonight's camera roll"]
        S1["3 text screenshots<br/>(two of them overlap)"]
        S2["1 full-page diagram"]
    end
    S1 --> P["Dedup finds the seam<br/>3 captures → 2 clean passages"]
    S2 --> Q["Cropped, then named from<br/>the paragraphs around it"]
    P --> N(["One dated note,<br/>continuous prose,<br/>diagram embedded in place"])
    Q --> N
```

The diagram arrives as `2026 05 29 My Book Title Chapter Map.jpg`, embedded exactly where it fell in the reading — not appended to the bottom as an orphan.

## Setup

### Prerequisites

- Node.js (LTS recommended) — from [nodejs.org](https://nodejs.org/)
- A Google Gemini API key — from [Google AI Studio](https://aistudio.google.com/)

### Installation

```mermaid
flowchart LR
    A["1 · Clone the repo"] --> B["2 · Add GEMINI_API_KEY<br/>to .env (or paste it in the GUI)"]
    B --> C["3 · Double-click run.bat"]
    C --> D(["Dependencies self-install,<br/>the GUI opens in your browser"])
```

1. **Clone it:**
   ```bash
   git clone https://github.com/DyllonWright/E-Reader-Screenshot-Transcriber
   cd E-Reader-Screenshot-Transcriber
   ```

2. **Add your key** — copy the template and fill in one line:
   ```bash
   cp .env.example .env      # PowerShell: copy .env.example .env
   ```
   ```dotenv
   GEMINI_API_KEY=YOUR_KEY_HERE
   ```
   Get a free key, no card required, from [Google AI Studio](https://aistudio.google.com/apikey).
   You can skip this file entirely and paste the key into the GUI on first launch instead; it writes `.env` for you.

   `.env.example` documents every optional setting too — the key ring, the model
   override, the port. `.env` itself is gitignored, along with every file the
   rotation writes beside it, so your key cannot follow a commit out of the repo.

   **Several keys?** Label them and comment out the spares. That layout *is* the
   state — on a quota error the pipeline comments the dry key out, uncomments
   the next, and rewrites the file, so tomorrow's run starts on a key that still
   has room:
   ```dotenv
   # Everyday account
   GEMINI_API_KEY=AIza...
   # Spare account
   #GEMINI_API_KEY=AIza...
   ```
   One thing worth knowing before you go hunting for a second key: Google meters
   the free tier **per project, not per key**. Two keys from one Google account
   draw on one pool and go dry together, so a spare only widens the budget when
   it comes from a different account.

3. **Double-click `run.bat`.** It installs dependencies on first run, starts the server, and opens the interface. No build step, no global installs.

## The four steps

**1 — Configure & import.** Set the current book title (it persists to `meta.json` and pre-fills every later session). Load screenshots through the native file picker; they copy into `screenshots/` and start OCR-caching in the background immediately. Pick the date batch to process. Optionally type a hint beside any detected illustration — *"world map"*, *"chapter opener"* — to sharpen how Gemini names it.

**2 — AI processing.** A live terminal streams every OCR read, each dedup decision, and both Gemini calls as they happen.

![Constellation Run armed, with two text-only days ticked and one skipped](docs/screenshot-constellation.png)

*Constellation Run, off by default, transcribes many text-only days at once — four in flight, the same 12s pace gate, three rounds before it gives up. A day holding illustrations is stepped over rather than blocked on, which is the "skipped — not ready" row above.*

**3 — Review & rename.** Each cropped illustration appears beside its suggested filename in an editable field. Fix anything you dislike before a single file gets written.

**4 — Complete.** Crops write to `output/YYYY-MM-DD Extracted Images/` spaced 100 ms apart, which keeps Windows creation timestamps in true chronological order. The daily note writes to `output/YYYY-MM-DD.md`. One button opens the folder.

## Output format

```markdown
# Reading – [[2026-05-29]]

**12:34:14**
This is the first passage of cleaned-up text, with paragraphs joined into a single line.

**12:34:28**
![[2026 05 29 My Book Title Chapter Map.jpg]]

**12:35:19**
This passage continues after the illustration entry above.
```

Timestamps come from the screenshot filenames, so the note reads back in the order you actually read it.

## API quota notes

### Which model it uses, and why you do not have to choose

**Nothing is pinned, and you should not need to touch this.** On start-up the app
asks Google which models exist, spends one two-token request on the best few to
see which actually answer, and keeps the rest as a fallback chain behind the
leader. A model Google withdraws drops out on its own; a model that starts
refusing gets stepped past mid-run and picked back up when it recovers. Nothing
in the repo names a version, so nothing rots.

The default primary is the floating `gemini-flash-lite-latest` alias — **lite,
deliberately.** Cleaning OCR text is deterministic reformatting: strip the
battery icon, bold the timestamp, join the wrapped lines. There is no reasoning
in it to reward, and the reasoning tier is the half of the free tier that keeps
refusing work. Sending one identical 50-page batch to each model on 2026-09-09:

| model | result |
|---|---|
| `gemini-flash-latest`, `3.8`, `3.7`, `3.6` | **503 high demand** — every one |
| `gemini-flash-lite-latest` | 200 in 33.9s, all 50 pages |
| `gemini-3.5-flash-lite` | 200 in 34.8s, all 50 pages |

Both tiers carry the identical 1,048,576-token context window and 65,536-token
output ceiling, so the lite tier gives up nothing this pipeline uses. Full-flash
models stay in the chain *behind* the lite ones, for the day the lite tier is the
one having trouble.

![The model picker in the header, showing the default and a green health dot](docs/screenshot-model-picker.png)

**To change it, use the selector in the header**, beside Dev Stats. Hovering an
option tells you what that model actually did on a real 50-page batch — *"Answered
in 33.9s with all 50 pages"* against *"Returned 503"* — rather than leaving you to
pick from a list of names. A model nobody has measured says so instead of
guessing at you. The dot beside the selector carries the verdict of whatever is
serving right now, and the caption under it always names the default, so the way
back is never more than one click. `GEMINI_MODEL` in `.env` overrides the
selector, which then shows itself as locked.

The chosen model keeps the lead even when a health check comes back slow. That
reverses an earlier rule, and the measurement is why: the lite alias answered a
two-token check in 33.3s and the real 50-page batch in 33.9s, so the slow check
predicted nothing about the batch. A model that genuinely stops serving still
gets stepped past — that is the breaker's job, and it now takes about 45 seconds.

### Quota

This tool calls one model per stage, and that model carries a free daily request cap. The pipeline treats that cap as a real constraint:

| Stage | Cost |
|---|---|
| Illustration naming | **1 call**, no matter how many illustrations |
| Text transcription | **1 call** per 50 OCR pages — a typical day needs one |
| Re-running a processed day | **0 calls** — the OCR cache absorbs it |

![The Dev Stats panel: last-run baseline and grouped 24-hour windows](docs/screenshot-dev-stats.png)

*Dev Stats tracks calls, requests, response times and token counts per 24-hour UTC window against a daily target you set yourself.*

Google trimmed free-tier limits considerably at the end of 2025, and the exact ceiling varies per project, so treat your [AI Studio rate-limit page](https://aistudio.google.com/rate-limit) as the authority. The **Dev Stats** panel tracks calls, response times, and token counts per 24-hour UTC window against a daily target you set yourself.

Transient errors and quota errors get told apart, because they want opposite
moves. A **503 overload** clears if you wait, so the pipeline waits — jittered
back-offs of 15s, 30s, 60s, then two-minute holds, up to ten minutes, showing a
countdown the whole way. A **429** on a free key never clears by waiting, so it
rotates to the next key in `.env` and retries at once. A revoked key gets
stepped over for the rest of the run, and a malformed request stops immediately
instead of spending ten minutes proving itself wrong.

Waiting has a limit, though, and knowing when to stop waiting is a separate
decision. **Three 503s in a row from one model mean the model is saturated, not
your key** — Google says as much in the error text, and rotating keys against it
changes nothing. So the run stops waiting after about 45 seconds and moves to the
next model in the chain, rather than spending its full ten minutes learning the
same fact seven more times. The saturated model gets a single probe request two
minutes later and takes the lead back the moment it answers.

Finished transcription batches bank to `.pipeline_cache/` as they land, so a
failure part-way through a long day resumes instead of paying for the completed
batches again.

The Dev Stats panel counts **requests**, not calls: one call that fought through
a spike sends several, and the gauge shows both (`4 calls, +4 retried`).

## Screenshots

Every screenshot in this README was captured against **invented data**, not a
real reading history. `/api/status` and `/api/gemini-stats` are intercepted in
the page before the interface renders, and the book titles, dates, batch counts,
archive rows, key label and telemetry are all replaced with fabrications — the
books shown are public-domain titles nobody here was reading.

That is deliberate rather than fussy. This repo already gitignores
`gemini_stats.json` on the grounds that it "publishes the timestamps of reading
sessions", and the first capture of the Dev Stats panel — taken before the
telemetry stub existed — showed real batch dates and real token counts. It
leaked precisely what that gitignore line protects.

To regenerate them, keep the interception: `scripts/capture-screenshots.js` does
it for you.

```bash
npm i -D puppeteer-core   # once; kept out of package.json so a normal install stays small
npm run dev              # port 3302
node scripts/capture-screenshots.js
```

## CLI mode (legacy)

The original headless script still runs the same core pipeline:

```powershell
node processScreenshots.js
```

Drop screenshots in `screenshots/`, run it, collect Markdown from `output/`. Handy for automation and unattended batches.

## Project layout

```
E-Reader-Screenshot-Transcriber/
│
├── gui/                          ← Local web GUI (Express + vanilla frontend)
│   ├── server.js                 ← API endpoints, OCR orchestration, Gemini calls, SSE streaming
│   ├── lib/                      ← Staying up when Gemini does not (`npm test` covers these)
│   │   ├── keyRing.js            ← which key runs; rotation written back to `.env`
│   │   ├── geminiRetry.js        ← how long to wait on one request, and whether waiting helps
│   │   ├── geminiPace.js         ← the 12s gate, held across concurrent callers
│   │   ├── geminiBreaker.js      ← has this MODEL stopped answering, and where to go instead
│   │   ├── ringLatch.js          ← has the RING run out of room until midnight Pacific
│   │   ├── modelScout.js         ← which models exist, which are healthy, in what order
│   │   └── constellation.js      ← many text-only days at once: concurrency, rounds, cancellation
│   └── public/
│       ├── index.html            ← Four-step stepper interface
│       ├── style.css             ← Glassmorphic dark theme over an animated cosmic canvas
│       └── app.js                ← State, uploads, live log listener, review grid
│
├── screenshots/                  ← Drop raw captures here (Screenshot_YYYYMMDD_HHMMSS_*.jpg/png)
├── output/                       ← Daily notes + per-date image folders
│   ├── YYYY-MM-DD.md
│   └── YYYY-MM-DD Extracted Images/
│
├── .ocr_cache/                   ← Per-image OCR + classification cache (auto-managed)
├── .pipeline_cache/              ← Per-date pipeline state, allows resuming (git-ignored)
├── meta.json                     ← Book title, recent books, illustration hints (git-ignored)
├── gemini_stats.json             ← API timing/token log by UTC window (git-ignored)
├── .env.example                  ← Template + every optional setting, documented (tracked)
├── .env                          ← the GEMINI_API_KEY ring (git-ignored, with .env.bak/.env.tmp)
├── processScreenshots.js         ← Legacy CLI entrypoint
├── run.bat                       ← One-click launcher
└── eng.traineddata               ← Bundled Tesseract English model
```

`.ocr_cache/` and `.pipeline_cache/` rebuild themselves on demand, so deleting them costs only time.

## Built with

| Package | Role |
|---|---|
| `express` | Local server behind the GUI |
| `tesseract.js` | On-device OCR, multi-worker scheduler |
| `jimp` | Pure-JS image loading and bounding-box cropping |
| `@google/generative-ai` | Gemini client (`gemini-flash-lite-latest`) |
| `dotenv` | Reads `GEMINI_API_KEY` from `.env` |

Further architecture notes live in [ARCHITECTURE.md](ARCHITECTURE.md).
