// gui/bookend.js
//
// Bookend mode's HTTP side. The screenshot pipeline in server.js transcribes
// every screen it receives; this mode takes a book file instead and lifts
// each session's stretch out of it between two anchors (screenshots, pasted
// text, a page number, journal times). No Gemini call anywhere on this path.
//
// The logic lives in gui/lib/ (bookIndex, bookendSessions, journalSessions,
// screenAnchor). This file only moves bytes between disk, Tesseract, and
// those functions. See ARCHITECTURE.md "Bookend Mode".
//
// Disk layout (all git-ignored — books carry copyrighted text):
//   bookend/<id>/source.<ext>   the uploaded book
//   bookend/<id>/book.json      flattened paragraphs + chapters
//   bookend/<id>/state.json     sessions, located shots, settings
//   .bookend_cache/<shot>.json  one screenshot's OCR + highlight, by mtime

const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");
const { Jimp } = require("jimp");
const bi = require("./lib/bookIndex");
const bs = require("./lib/bookendSessions");
const { sessionsFromJournal } = require("./lib/journalSessions");
const { readScreen } = require("./lib/screenAnchor");

// A screen counts as "from this book" at this share of its 3-word runs found.
const MATCH_FLOOR = 25;
// A printed trade paperback page, roughly, for "page 118" on a book with no pages.
const CHARS_PER_PAGE = 2000;

function register(app, { projectRoot, outputDir, getTesseractScheduler, parseDateTimeFromFilename, readMeta, writeMeta }) {
  const libDir = path.join(projectRoot, "bookend");
  const cacheDir = path.join(projectRoot, ".bookend_cache");
  const booksOut = path.join(outputDir, "books");
  for (const d of [libDir, cacheDir]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });

  // ------------------------------------------------------------ library ---

  const loaded = new Map(); // id → {book, index}
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "book";
  const bookDir = (id) => {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error("bad book id");
    return path.join(libDir, id);
  };

  function loadBook(id) {
    if (loaded.has(id)) return loaded.get(id);
    const book = JSON.parse(fs.readFileSync(path.join(bookDir(id), "book.json"), "utf8"));
    book.text = book.paragraphs.map((p) => p.text).join("\n");
    const entry = { book, index: bi.buildIndex(book) };
    loaded.set(id, entry);
    return entry;
  }

  function readState(id) {
    const p = path.join(bookDir(id), "state.json");
    const base = { readingStart: 0, finished: false, sessions: [], shots: [], journal: [], noteTitle: "", cover: null };
    return fs.existsSync(p) ? { ...base, ...JSON.parse(fs.readFileSync(p, "utf8")) } : base;
  }
  const writeState = (id, state) => fs.writeFileSync(path.join(bookDir(id), "state.json"), JSON.stringify(state, null, 2), "utf8");

  function listBooks() {
    return fs.readdirSync(libDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(libDir, d.name, "book.json")))
      .map((d) => {
        const meta = JSON.parse(fs.readFileSync(path.join(libDir, d.name, "meta.json"), "utf8"));
        const st = readState(d.name);
        return { id: d.name, ...meta, sessions: st.sessions.length, shots: st.shots.length, finished: st.finished };
      })
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  async function addBook(buf, filename) {
    const book = await bi.flattenBook(buf, filename);
    if (book.paragraphs.length < 5) throw new Error("almost no text came out of that file — a scanned PDF needs OCR first");
    const title = book.title || path.basename(filename, path.extname(filename));
    const id = slug(title);
    const dir = bookDir(id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `source${path.extname(filename).toLowerCase()}`), buf);
    const { text, ...rest } = book; // text rebuilds from paragraphs on load
    fs.writeFileSync(path.join(dir, "book.json"), JSON.stringify(rest), "utf8");
    const noteTitle = bs.noteTitle(title, book.author);
    const meta = { title, author: book.author, format: book.format, length: book.length, paragraphs: book.paragraphs.length, chapters: book.chapters.length, file: filename };
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
    const state = readState(id);
    if (!state.noteTitle) state.noteTitle = noteTitle;
    const cover = book.format === "epub" ? bi.extractCover(buf) : null;
    if (cover) {
      state.cover = `${noteTitle.replace(/ Reading$/, "")} cover${cover.ext}`;
      fs.writeFileSync(path.join(dir, `cover${cover.ext}`), cover.data);
    }
    writeState(id, state);
    loaded.delete(id);
    return { id, ...meta };
  }

  app.get("/api/bookend/library", (req, res) => {
    try { res.json({ success: true, books: listBooks(), journalDir: readMeta().journalDir || "" }); }
    catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // {name, data: base64} from the drop zone, or {path} typed by the owner.
  app.post("/api/bookend/add-book", async (req, res) => {
    try {
      let buf, name;
      if (req.body.path) {
        const p = String(req.body.path).replace(/^"|"$/g, "");
        if (!fs.existsSync(p)) throw new Error(`no file at ${p}`);
        buf = fs.readFileSync(p); name = path.basename(p);
      } else {
        buf = Buffer.from(String(req.body.data || "").replace(/^data:[^;]+;base64,/, ""), "base64"); name = req.body.name;
      }
      if (!buf || !buf.length || !name) throw new Error("no book received");
      res.json({ success: true, book: await addBook(buf, name) });
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  app.get("/api/bookend/book/:id", (req, res) => {
    try {
      const { book } = loadBook(req.params.id);
      const meta = JSON.parse(fs.readFileSync(path.join(bookDir(req.params.id), "meta.json"), "utf8"));
      res.json({
        success: true,
        id: req.params.id,
        meta,
        chapters: book.chapters.map((c) => ({ title: c.title, offset: c.offset, pct: +(100 * c.offset / book.length).toFixed(1) })),
        state: readState(req.params.id),
      });
    } catch (err) { res.status(404).json({ success: false, error: err.message }); }
  });

  app.get("/api/bookend/cover/:id", (req, res) => {
    try {
      const dir = bookDir(req.params.id);
      const f = fs.readdirSync(dir).find((n) => /^cover\./.test(n));
      if (!f) return res.status(404).end();
      res.sendFile(path.join(dir, f));
    } catch { res.status(404).end(); }
  });

  app.post("/api/bookend/book/:id/state", (req, res) => {
    try {
      const prev = readState(req.params.id);
      const allowed = ["readingStart", "finished", "sessions", "noteTitle", "readingEnd", "since"];
      for (const k of allowed) if (k in req.body) prev[k] = req.body[k];
      writeState(req.params.id, prev);
      res.json({ success: true, state: prev });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // A typed anchor → a position: {text} | {page} | {percent}.
  app.post("/api/bookend/book/:id/locate", (req, res) => {
    try {
      const { book, index } = loadBook(req.params.id);
      const { text, page, percent, role = "start" } = req.body;
      let pos = null, detail = null;
      if (text) {
        const hit = bi.locate(index, text);
        if (!hit || hit.score < MATCH_FLOOR) throw new Error("that text did not turn up in this book");
        pos = role === "end" ? bi.sentenceEnd(book.text, hit.end - 1) : bi.sentenceStart(book.text, hit.start);
        detail = `${hit.score}% of the phrase matched`;
      } else if (page != null) {
        const p = book.pages.find((x) => x.page === +page);
        if (p && !req.body.of) {
          pos = role === "end" ? (book.pages.find((x) => x.page === +page + 1)?.offset ?? book.length) : p.offset;
        } else {
          // An EPUB has no pages, and a PDF's page 1 rarely matches the
          // print edition's: estimate. "p 118/320" scales by the owner's own
          // page count; bare "p 118" assumes ~2,000 characters a printed page.
          const of = +req.body.of || Math.max(1, Math.round(book.length / CHARS_PER_PAGE));
          if (+page > of) throw new Error(`page ${page} past the ${of}-page estimate — give "p ${page}/<total pages>"`);
          pos = bs.snapToParagraph(book, Math.round((book.length * (+page - (role === "end" ? 0 : 1))) / of));
          detail = `estimated: page ${page} of ${of}${req.body.of ? "" : " (≈2,000 chars/page)"}`;
        }
      } else if (percent != null) {
        pos = bs.snapToParagraph(book, Math.round((book.length * +percent) / 100));
      } else throw new Error("give text, page, or percent");
      res.json({ success: true, pos, pct: +(100 * pos / book.length).toFixed(2), preview: book.text.slice(pos, pos + 160), detail });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // ---------------------------------------------------------- screenshots --

  // One screenshot → {text, highlight}. OCR with word boxes, then the purple
  // band check. Cached by mtime like .ocr_cache, but separately: the main
  // pipeline's cache holds plain text without boxes.
  async function readShot(file) {
    const name = path.basename(file);
    const mtime = fs.statSync(file).mtimeMs;
    const cachePath = path.join(cacheDir, `${name}.json`);
    if (fs.existsSync(cachePath)) {
      try { const c = JSON.parse(fs.readFileSync(cachePath, "utf8")); if (c.mtime === mtime) return c; } catch {}
    }
    const scheduler = await getTesseractScheduler();
    const { data } = await scheduler.addJob("recognize", file, {}, { blocks: true });
    const words = [];
    for (const b of data.blocks || []) for (const p of b.paragraphs) for (const l of p.lines) for (const w of l.words) words.push({ text: w.text, bbox: w.bbox });
    const img = await Jimp.read(file);
    const sampleRgb = (x, y) => {
      const c = img.getPixelColor(Math.max(0, Math.min(img.bitmap.width - 1, Math.round(x))), Math.max(0, Math.min(img.bitmap.height - 1, Math.round(y))));
      return { r: (c >>> 24) & 255, g: (c >>> 16) & 255, b: (c >>> 8) & 255 };
    };
    const r = readScreen({ words, width: img.bitmap.width, height: img.bitmap.height, sampleRgb });
    const out = { mtime, text: r.text, highlight: r.highlight };
    fs.writeFileSync(cachePath, JSON.stringify(out), "utf8");
    return out;
  }

  // Which book, and where. Tries every book in the library: a mixed folder
  // (two books read in the same weeks) sorts itself.
  function placeShot(read) {
    let best = null;
    for (const b of listBooks()) {
      const { book, index } = loadBook(b.id);
      const screen = bi.locate(index, read.text);
      if (!screen || screen.score < MATCH_FLOOR) continue;
      if (best && best.score >= screen.score) continue;
      let from = bi.sentenceStart(book.text, screen.start);
      let to = bi.sentenceEnd(book.text, Math.max(screen.start, screen.end - 1));
      let highlight = false;
      if (read.highlight) {
        const hl = bi.locate(index, read.highlight, { near: screen.start });
        if (hl && hl.score >= 40 && hl.start >= screen.start - 2000 && hl.start <= screen.end + 2000) {
          from = bi.sentenceStart(book.text, hl.start);
          to = bi.sentenceEnd(book.text, Math.max(hl.start, hl.end - 1));
          highlight = true;
        }
      }
      best = { bookId: b.id, score: screen.score, from, to, highlight, pct: +(100 * from / book.length).toFixed(1) };
    }
    return best;
  }

  // SSE: scan a folder of phone screenshots for reader captures since a date, OCR
  // each, place it in a book, and rebuild each touched book's sessions.
  // Heartbeat: one `progress` event per screenshot.
  app.get("/api/bookend/scan-stream", async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    const send = (type, message, extra = {}) => res.write(`data: ${JSON.stringify({ type, message, ...extra })}\n\n`);
    let gone = false;
    req.on("close", () => { gone = true; });
    try {
      const folder = String(req.query.folder || "").replace(/^"|"$/g, "");
      const since = String(req.query.since || "0000-00-00");
      const until = String(req.query.until || "9999-99-99");
      const suffix = String(req.query.suffix ?? "Evie");
      if (!folder || !fs.existsSync(folder)) throw new Error(`no folder at ${folder}`);
      const meta = readMeta();
      meta.bookendScan = { folder, since, until, suffix };
      writeMeta(meta);

      const files = fs.readdirSync(folder)
        .filter((f) => /\.(jpe?g|png)$/i.test(f) && (!suffix || f.toLowerCase().includes(`_${suffix.toLowerCase()}`)))
        .map((f) => ({ f, dt: parseDateTimeFromFilename(f) }))
        .filter((x) => x.dt && x.dt.date >= since && x.dt.date <= until)
        .sort((a, b) => a.f.localeCompare(b.f));
      if (!listBooks().length) throw new Error("add a book first — screenshots get matched against the library");
      send("log", `${files.length} screenshot(s) between ${since} and ${until}`);

      const placed = new Map(); // bookId → shots
      let unmatched = 0;
      // OCR runs ahead in a window of 4 (the Tesseract scheduler's worker
      // count); placing and reporting stay in filename order.
      const reads = new Map();
      const startRead = (i) => { if (i < files.length && !reads.has(i)) reads.set(i, readShot(path.join(folder, files[i].f)).catch((err) => ({ text: "", highlight: null, error: err.message }))); };
      for (let i = 0; i < files.length && !gone; i++) {
        for (let k = i; k < i + 4; k++) startRead(k);
        const { f, dt } = files[i];
        const read = await reads.get(i);
        reads.delete(i);
        const hit = placeShot(read);
        if (hit) {
          if (!placed.has(hit.bookId)) placed.set(hit.bookId, []);
          placed.get(hit.bookId).push({ file: f, folder, date: dt.date, time: dt.time, from: hit.from, to: hit.to, highlight: hit.highlight, score: hit.score, pct: hit.pct });
        } else unmatched++;
        send("progress", `${f} → ${hit ? `${hit.bookId} · ${hit.pct}%${hit.highlight ? " ▮" : ""}` : "no book matched"}`, { value: i + 1, total: files.length });
      }

      for (const [id, shots] of placed) {
        const st = readState(id);
        const keep = st.shots.filter((s) => !shots.some((n) => n.file === s.file));
        st.shots = [...keep, ...shots].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
        writeState(id, st);
      }
      const summary = [...placed].map(([id, s]) => `${id}: ${s.length}`).join(" · ");
      send("complete", `${files.length - unmatched} placed${summary ? ` (${summary})` : ""}, ${unmatched} unmatched`, { placed: Object.fromEntries([...placed].map(([k, v]) => [k, v.length])), unmatched });
    } catch (err) {
      send("error", err.message);
    }
    res.end();
  });

  app.get("/api/bookend/shot", (req, res) => {
    const { folder, file } = req.query;
    const p = path.join(String(folder || ""), path.basename(String(file || "")));
    if (!fs.existsSync(p)) return res.status(404).end();
    res.sendFile(p);
  });

  // -------------------------------------------------------------- journal --

  function journalFiles(dir) {
    const out = [];
    const walk = (d, depth) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory() && depth < 2 && !e.name.startsWith(".")) walk(path.join(d, e.name), depth + 1);
        else if (/^\d{4}-\d{2}-\d{2}\.md$/.test(e.name)) out.push({ date: e.name.slice(0, 10), file: path.join(d, e.name) });
      }
    };
    walk(dir, 0);
    return out;
  }

  // Reads only daily notes (YYYY-MM-DD.md) and only keeps lines that link
  // the book — the rest of the journal never leaves this function.
  app.post("/api/bookend/book/:id/journal", (req, res) => {
    try {
      const dir = String(req.body.dir || readMeta().journalDir || "").replace(/^"|"$/g, "");
      if (!dir || !fs.existsSync(dir)) throw new Error("set the journal folder first");
      const meta = readMeta();
      meta.journalDir = dir;
      writeMeta(meta);
      const st = readState(req.params.id);
      const bookMeta = JSON.parse(fs.readFileSync(path.join(bookDir(req.params.id), "meta.json"), "utf8"));
      let link = st.noteTitle || bs.noteTitle(bookMeta.title, bookMeta.author);
      const files = journalFiles(dir).map((f) => ({ date: f.date, content: fs.readFileSync(f.file, "utf8") }));
      const short = bookMeta.title.split(/[:_]/)[0];
      let j = sessionsFromJournal(files, link, { shortTitle: short });
      // EPUB metadata titles run truncated or mangled ("A Long Title_ The
      // First Words of - Some Author"). When the built link finds
      // nothing, adopt the journal's own `[[... Reading]]` link that opens with
      // the title's first words — the note then lands where the links point.
      if (!j.sessions.length) {
        const opening = short.replace(/[^A-Za-z0-9 ]/g, " ").replace(/\s+/g, " ").trim().split(" ").slice(0, 3).join(" ").toLowerCase();
        const counts = new Map();
        for (const f of files) for (const m of f.content.matchAll(/\[\[([^\]|#]+? Reading)(?:[|#][^\]]*)?\]\]/g)) {
          if (m[1].toLowerCase().startsWith(opening)) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
        }
        const best = [...counts].sort((a, b) => b[1] - a[1])[0];
        if (best) {
          link = best[0];
          st.noteTitle = link;
          j = sessionsFromJournal(files, link, { shortTitle: short });
        }
      }
      st.journal = j.sessions;
      if (j.finishedDate) st.finishedDate = j.finishedDate;
      writeState(req.params.id, st);
      // The cover file follows the note's name.
      if (st.cover) st.cover = `${link.replace(/ Reading$/, "")} cover${path.extname(st.cover)}`;
      writeState(req.params.id, st);
      res.json({ success: true, link, sessions: j.sessions, finishedDate: j.finishedDate, scanned: files.length, noteTitle: st.noteTitle });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // ------------------------------------------------------- build / render --

  // Screenshots + journal → a fresh session list. Edits the owner made to a
  // session (times, anchors) survive a rebuild when its id still appears.
  app.post("/api/bookend/book/:id/build-sessions", (req, res) => {
    try {
      const st = readState(req.params.id);
      const built = bs.mergeSessions(bs.sessionsFromShots(st.shots), st.journal || []);
      const edited = new Map(st.sessions.filter((s) => s.edited).map((s) => [s.id, s]));
      st.sessions = built.map((s) => edited.get(s.id) || s).concat(st.sessions.filter((s) => s.manual));
      st.sessions.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
      writeState(req.params.id, st);
      res.json({ success: true, state: st });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  function render(id) {
    const { book } = loadBook(id);
    const st = readState(id);
    // "Sessions from" drops days already in the note some other way (the
    // screenshot pipeline, or a mention from a much earlier attempt).
    const sessions = st.sessions.filter((s) => !st.since || s.date >= st.since);
    const resolved = bs.resolveSessions(book, sessions, { readingStart: st.readingStart, finished: st.finished, readingEnd: st.readingEnd ?? book.length });
    // The oldest day always heads "Started Reading" — the owner's choice, even
    // when earlier pages reached the journal some other way.
    const days = bs.renderDays(book, resolved, { finished: st.finished, startedHere: true });
    const stitched = bs.renderStitched(days, { cover: st.cover });
    return {
      st,
      days,
      stitched,
      rate: resolved.rate,
      rateSource: resolved.rateSource,
      warnings: resolved.warnings,
      sessions: resolved.sessions.map((s) => ({
        id: s.id, date: s.date, start: bs.fmt(s.startSec), end: bs.fmt(s.endSec), estimatedTime: s.estimatedTime,
        from: s.from, to: s.to, fromSource: s.fromSource, toSource: s.toSource,
        fromPct: +(100 * s.from / book.length).toFixed(1), toPct: +(100 * s.to / book.length).toFixed(1),
        head: book.text.slice(s.from, s.from + 90), tail: book.text.slice(Math.max(s.from, s.to - 90), s.to),
      })),
    };
  }

  app.get("/api/bookend/book/:id/render", (req, res) => {
    try {
      const r = render(req.params.id);
      res.json({ success: true, days: r.days, stitched: r.stitched, rate: r.rate, rateSource: r.rateSource, warnings: r.warnings, sessions: r.sessions });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // Write output/books/<Note Title>.md and the cover beside it.
  // Open File Explorer on output/books with the saved note selected. The path
  // comes from this server's own note title (quotes and slashes stripped), never
  // from the request. explorer.exe exits 1 even on success, so its result is ignored.
  app.post("/api/bookend/book/:id/reveal", (req, res) => {
    try {
      const st = readState(req.params.id);
      const file = path.join(booksOut, `${st.noteTitle.replace(/[\/\\?%*:|"<>]/g, "")}.md`);
      if (!fs.existsSync(file)) throw new Error("save the note first");
      exec(`explorer.exe /select,"${file}"`, () => {});
      res.json({ success: true });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // Save touches disk only when something changed. output/books usually feeds
  // a synced vault, where every rewrite (even byte-identical) counts as a new
  // version or a conflict copy. Per file:
  //   same bytes already there   → left alone
  //   different bytes            → replaced in place
  //   note/cover renamed since the last save, old file untouched since we
  //   wrote it                   → the old file gets renamed, not duplicated
  //   old file edited by hand    → left where it stands, and the reply says so
  const sha = (buf) => crypto.createHash("sha1").update(buf).digest("hex");

  function placeFile(targetName, bytes, previous, notes) {
    const target = path.join(booksOut, targetName);
    const hash = sha(bytes);
    if (previous && previous.name !== targetName) {
      const old = path.join(booksOut, previous.name);
      if (fs.existsSync(old) && !fs.existsSync(target)) {
        if (sha(fs.readFileSync(old)) === previous.hash) { fs.renameSync(old, target); notes.push(`renamed ${previous.name}`); }
        else notes.push(`kept ${previous.name} (edited by hand)`);
      }
    }
    if (fs.existsSync(target) && sha(fs.readFileSync(target)) === hash) return { name: targetName, hash, wrote: false };
    fs.writeFileSync(target, bytes);
    return { name: targetName, hash, wrote: true };
  }

  app.post("/api/bookend/book/:id/save", (req, res) => {
    try {
      const r = render(req.params.id);
      if (!fs.existsSync(booksOut)) fs.mkdirSync(booksOut, { recursive: true });
      const saved = r.st.saved || {};
      const notes = [];
      const note = placeFile(`${r.st.noteTitle.replace(/[\/\\?%*:|"<>]/g, "")}.md`, Buffer.from(r.stitched, "utf8"), saved.note, notes);
      const dir = bookDir(req.params.id);
      const cov = fs.readdirSync(dir).find((n) => /^cover\./.test(n));
      const cover = cov && r.st.cover ? placeFile(r.st.cover, fs.readFileSync(path.join(dir, cov)), saved.cover, notes) : null;

      const next = { note: { name: note.name, hash: note.hash }, cover: cover && { name: cover.name, hash: cover.hash } };
      if (JSON.stringify(next) !== JSON.stringify(saved)) {
        const st = readState(req.params.id);
        st.saved = next;
        writeState(req.params.id, st);
      }
      res.json({
        success: true,
        file: path.join("output", "books", note.name),
        wrote: note.wrote,
        cover: cover ? cover.name : null,
        coverWrote: !!(cover && cover.wrote),
        notes,
      });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });
}

module.exports = { register };
