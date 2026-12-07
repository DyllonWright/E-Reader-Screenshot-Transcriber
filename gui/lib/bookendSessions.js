// gui/lib/bookendSessions.js
//
// Bookend mode's timeline: reading sessions (a date, a start and end time,
// maybe a start and end position in the book) → which stretch of the book
// each session covered → the journal note, one `**HH:MM:SS**` chunk per
// screenful, newest day on top.
//
// ONE rule covers every mode, from fully-bookended to
// journal-times-only:
//
//   Lay the sessions end to end on a clock that only runs while reading.
//   Every known position (screenshot, pasted phrase, page, "began here",
//   "finished") pins a point on that clock. Between pins, position grows in
//   proportion to reading time. Past the last pin, it grows at the measured
//   pace (or a text-to-speech default).
//
// So a book with both bookends on every session reproduces them exactly, a
// session missing its end borrows the next one's start, and a book with
// nothing but times and "finished" gets split by session length. Every
// boundary carries a `source` saying which of those produced it.
//
// Pure: no fs, no clock. Positions count characters into book.text.

// Evie's TTS voice at the owner's speed: a ~1,900-character screen every ~2
// minutes in the screenshot-built notes (Fire in the Heart, 2026-08/09).
const DEFAULT_RATE = 950; // chars per minute
const DEFAULT_SESSION_MIN = 40;
const SCREEN_CHARS = 1900;
// About one Evie screen: anchors disagreeing by less than this count as the
// same spot read twice.
const OVERLAP_SLACK = 2500;

function toSec(hms) {
  if (hms == null || hms === "") return null;
  const m = String(hms).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  return +m[1] * 3600 + +m[2] * 60 + (+m[3] || 0);
}
function fmt(sec) {
  sec = Math.max(0, Math.round(sec)) % 86400;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// Nearest paragraph start to `pos`: a time-split boundary should begin a
// chunk with a whole paragraph rather than mid-sentence.
function snapToParagraph(book, pos) {
  const ps = book.paragraphs;
  let lo = 0, hi = ps.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ps[mid].offset <= pos) lo = mid; else hi = mid - 1;
  }
  const before = ps[lo].offset;
  const after = ps[lo + 1] ? ps[lo + 1].offset : book.length;
  return pos - before <= after - pos ? before : after;
}

// sessions: [{id, date:"YYYY-MM-DD", start:"HH:MM[:SS]", end?, startPos?,
//   endPos?, startSource?, endSource?, checkpoints?: [{time, pos}]}]
// opts: {readingStart = 0, finished = false, readingEnd = book.length, rate}
//
// Returns {sessions: [... + {from, to, startSec, endSec, fromSource,
// toSource, estimatedTime}], rate, rateSource, warnings}
function resolveSessions(book, input, opts = {}) {
  const warnings = [];
  const readingStart = opts.readingStart ?? 0;
  const readingEnd = opts.readingEnd ?? book.length;
  const sessions = input
    .map((s) => ({ ...s, startSec: toSec(s.start), endSec: toSec(s.end), checkpoints: s.checkpoints || [] }))
    .filter((s) => s.date && s.startSec != null)
    .sort((a, b) => (a.date + fmt(a.startSec)).localeCompare(b.date + fmt(b.startSec)));
  if (!sessions.length) return { sessions: [], rate: DEFAULT_RATE, rateSource: "default", warnings };

  // Pace: measured from sessions pinned at both ends with both times known.
  const measured = sessions
    .filter((s) => s.endSec != null && s.startPos != null && s.endPos != null && s.endSec > s.startSec && s.endPos > s.startPos)
    .map((s) => (s.endPos - s.startPos) / ((s.endSec - s.startSec) / 60));
  let rate = opts.rate || median(measured) || DEFAULT_RATE;
  const rateSource = opts.rate ? "set" : measured.length ? `measured over ${measured.length} session(s)` : "default";

  // Durations. A missing end time comes from the positions when both are
  // pinned, else the typical session length.
  const knownMinutes = sessions.filter((s) => s.endSec != null && s.endSec > s.startSec).map((s) => (s.endSec - s.startSec) / 60);
  const typical = median(knownMinutes) || DEFAULT_SESSION_MIN;
  let clock = 0;
  for (const s of sessions) {
    s.estimatedTime = false;
    if (s.endSec == null || s.endSec <= s.startSec) {
      const mins = s.startPos != null && s.endPos != null && s.endPos > s.startPos ? (s.endPos - s.startPos) / rate : typical;
      s.endSec = s.startSec + Math.round(mins * 60);
      s.estimatedTime = true;
    }
    s.c0 = clock;
    s.c1 = clock + (s.endSec - s.startSec) / 60;
    clock = s.c1;
  }
  const total = clock;

  // Pins on the reading clock (minutes → book position).
  const pins = [];
  const first = sessions[0], last = sessions[sessions.length - 1];
  if (first.startPos == null) pins.push({ c: 0, pos: readingStart, source: "began here" });
  for (const s of sessions) {
    if (s.startPos != null) pins.push({ c: s.c0, pos: s.startPos, source: s.startSource || "anchor", owner: s, key: "startPos" });
    for (const cp of s.checkpoints) {
      const t = toSec(cp.time);
      if (t != null && cp.pos != null) pins.push({ c: s.c0 + Math.max(0, Math.min(t, s.endSec) - s.startSec) / 60, pos: cp.pos, source: cp.source || "checkpoint" });
    }
    if (s.endPos != null) pins.push({ c: s.c1, pos: s.endPos, source: s.endSource || "anchor", owner: s, key: "endPos" });
  }
  if (opts.finished && last.endPos == null) pins.push({ c: total, pos: readingEnd, source: "finished" });
  pins.sort((a, b) => a.c - b.c);

  // A pin behind an earlier one (a rewind, or a mismatched screenshot) would
  // run the book backwards; keep the timeline monotone and say what got dropped.
  // A guessed pin (source marked "≈") yields to evidence: when the two
  // disagree, the guess goes, whichever came first.
  const isGuess = (p) => /≈/.test(p.source);
  const mono = [];
  for (const p of pins) {
    while (mono.length && p.pos < mono[mono.length - 1].pos && isGuess(mono[mono.length - 1]) && !isGuess(p)) {
      const dropped = mono.pop();
      if (dropped.owner) delete dropped.owner[dropped.key]; // the session forgets it too
      warnings.push(`guess ${dropped.source} at ${dropped.pos} contradicts ${p.source} — guess ignored`);
    }
    // The closing screenshot of one sitting and the opening one of the next
    // usually show the same sentence, a few hundred characters apart in the
    // wrong order. That counts as agreement, not a rewind.
    if (mono.length && p.pos < mono[mono.length - 1].pos && mono[mono.length - 1].pos - p.pos <= OVERLAP_SLACK) {
      mono.push({ ...p, pos: mono[mono.length - 1].pos });
      continue;
    }
    if (mono.length && p.pos < mono[mono.length - 1].pos) {
      if (isGuess(p) && p.owner) delete p.owner[p.key];
      warnings.push(`${p.source} at ${p.pos} falls behind ${mono[mono.length - 1].pos} — ignored for the time split`);
      continue;
    }
    mono.push(p);
  }

  // With two or more pins and nothing measured, the pins themselves set the
  // pace for extrapolating past either end.
  if (!opts.rate && !measured.length && mono.length >= 2) {
    const span = mono[mono.length - 1].c - mono[0].c;
    if (span > 0) rate = (mono[mono.length - 1].pos - mono[0].pos) / span;
  }

  const posAt = (c) => {
    if (!mono.length) return readingStart + c * rate;
    if (c <= mono[0].c) return mono[0].pos - (mono[0].c - c) * rate;
    for (let i = 1; i < mono.length; i++) {
      const a = mono[i - 1], b = mono[i];
      if (c <= b.c) return b.c === a.c ? b.pos : a.pos + ((c - a.c) / (b.c - a.c)) * (b.pos - a.pos);
    }
    const z = mono[mono.length - 1];
    return z.pos + (c - z.c) * rate;
  };
  const clamp = (p) => Math.max(0, Math.min(book.length, Math.round(p)));

  // Boundaries. Between session i and i+1 one boundary serves both, so the
  // stitched note neither repeats nor skips a paragraph. When both sides carry
  // their own anchor and they overlap by a sentence or two (same screen shot
  // twice), the next session's start wins; a longer overlap means a real
  // re-listen, and each side keeps its own.
  sessions.forEach((s, i) => {
    const prev = sessions[i - 1];
    if (s.startPos != null) { s.from = s.startPos; s.fromSource = s.startSource || "anchor"; }
    else if (prev) { s.from = prev.to; s.fromSource = prev.toSource === "time split" ? "time split" : "previous end"; }
    else { s.from = clamp(readingStart); s.fromSource = "began here"; }

    const next = sessions[i + 1];
    if (s.endPos != null && next && next.startPos != null && next.startPos < s.endPos && s.endPos - next.startPos <= OVERLAP_SLACK) {
      s.to = Math.max(s.from, next.startPos); s.toSource = s.endSource || "anchor";
    }
    else if (s.endPos != null && next && next.startPos != null && next.startPos - s.endPos > OVERLAP_SLACK) {
      // Text between this sitting's last screenshot and the next one's first
      // got heard somewhere. A skipped closing screenshot explains it far more
      // often than an unlogged sitting, so it joins THIS sitting, which runs
      // on past its last screenshot at the measured pace.
      const gap = next.startPos - s.endPos;
      s.checkpoints = [...s.checkpoints, { time: fmt(s.endSec), pos: s.endPos, source: s.endSource || "anchor" }];
      s.endSec += Math.round((gap / rate) * 60);
      s.estimatedTime = true;
      s.to = next.startPos; s.toSource = "next start";
      warnings.push(`${s.date} ${fmt(s.startSec)}: ${(100 * s.endPos / book.length).toFixed(1)}%→${(100 * next.startPos / book.length).toFixed(1)}% had no screenshot — added to this sitting (~${Math.round(gap / rate)} min)`);
    }
    else if (s.endPos != null) { s.to = s.endPos; s.toSource = s.endSource || "anchor"; }
    else if (next && next.startPos != null) { s.to = next.startPos; s.toSource = "next start"; }
    else if (!next && opts.finished) { s.to = clamp(readingEnd); s.toSource = "finished"; }
    else { s.to = snapToParagraph(book, clamp(posAt(s.c1))); s.toSource = "time split"; }

    if (s.to < s.from) {
      warnings.push(`${s.date} ${fmt(s.startSec)}: end landed before start — session left empty`);
      s.to = s.from;
    }
  });

  // Clock times for the chunk stamps. A guessed end time follows the text the
  // session ended up holding (a quarter of a book does not fit in a
  // 14-minute default), and no sitting runs past the next one's start that day.
  sessions.forEach((s, i) => {
    if (s.estimatedTime && s.endPos == null && !s.checkpoints.length) {
      s.endSec = s.startSec + Math.max(60, Math.round(((s.to - s.from) / rate) * 60));
    }
    const next = sessions[i + 1];
    if (next && next.date === s.date && s.endSec > next.startSec && next.startSec > s.startSec) {
      s.endSec = next.startSec;
    }
  });

  return { sessions, rate: Math.round(rate), rateSource, warnings, posAt };
}

// --------------------------------------------------------------- chunks ----

function sentenceBreaks(text, from, to) {
  const out = [];
  const re = /[.!?]["”’)]*\s+/g;
  re.lastIndex = from;
  let m;
  while ((m = re.exec(text)) && m.index < to) out.push(m.index + m[0].length);
  return out;
}

// One session's stretch → screen-sized chunks with interpolated timestamps.
// Chunks break at paragraph ends; a paragraph longer than a screen and a half
// breaks at sentence ends instead.
// Chunk size stays one Evie screen whatever the pace — a book heard in a
// faster desktop reader still reads like the other notes.
function chunkSession(book, s, { chunkChars = SCREEN_CHARS } = {}) {
  const target = chunkChars;
  const text = book.text;
  const breaks = new Set();
  for (const p of book.paragraphs) {
    if (p.offset > s.from && p.offset < s.to) breaks.add(p.offset);
  }
  // Add sentence breaks inside oversized stretches between paragraph breaks.
  const sorted = [s.from, ...[...breaks].sort((a, b) => a - b), s.to];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] > target * 1.5) {
      for (const b of sentenceBreaks(text, sorted[i - 1], sorted[i])) breaks.add(b);
    }
  }
  const points = [...breaks].sort((a, b) => a - b);

  const chunks = [];
  let start = s.from;
  for (const b of points) {
    if (b - start >= target) { chunks.push([start, b]); start = b; }
  }
  if (s.to > start) {
    // A runt at the end folds into the chunk before it.
    if (chunks.length && s.to - start < target * 0.35) chunks[chunks.length - 1][1] = s.to;
    else chunks.push([start, s.to]);
  }

  // Time across the session, with any checkpoints as extra knots.
  const knots = [{ pos: s.from, sec: s.startSec }];
  for (const cp of s.checkpoints || []) {
    const t = toSec(cp.time);
    if (t != null && cp.pos != null && cp.pos > knots[knots.length - 1].pos && cp.pos < s.to && t > knots[knots.length - 1].sec && t < s.endSec) knots.push({ pos: cp.pos, sec: t });
  }
  knots.push({ pos: Math.max(s.to, s.from + 1), sec: s.endSec });
  const secAt = (pos) => {
    for (let i = 1; i < knots.length; i++) {
      const a = knots[i - 1], b = knots[i];
      if (pos <= b.pos) return a.sec + ((pos - a.pos) / (b.pos - a.pos)) * (b.sec - a.sec);
    }
    return s.endSec;
  };

  return chunks.map(([a, b]) => ({
    time: fmt(secAt(a)),
    from: a,
    to: b,
    // A book line opening with "#" would become a heading in the note and
    // break its day structure; escaped, Obsidian shows the "#" as text.
    text: text.slice(a, b).split("\n").map((l) => l.trim().replace(/^#/, "\\#")).filter(Boolean).join("\n"),
  }));
}

// ---------------------------------------------------------------- render ---

function dayHeading(kind, date) {
  const word = kind === "first" ? "Started Reading" : kind === "last" ? "Finished Reading" : "Reading";
  return `# ${word} – [[${date}]]`;
}

// resolved sessions → [{date, kind, markdown, chunks}] oldest first.
function renderDays(book, resolved, { finished = false, startedHere = true } = {}) {
  const byDate = new Map();
  for (const s of resolved.sessions) {
    if (!byDate.has(s.date)) byDate.set(s.date, []);
    byDate.get(s.date).push(s);
  }
  const dates = [...byDate.keys()].sort();
  return dates.map((date, i) => {
    const chunks = byDate.get(date).flatMap((s) => chunkSession(book, s));
    const kind = finished && i === dates.length - 1 ? "last" : startedHere && i === 0 ? "first" : "middle";
    const body = chunks.map((c) => `**${c.time}**\n${c.text}`).join("\n\n");
    return { date, kind, chunks: chunks.length, markdown: `${dayHeading(kind, date)}\n\n${body}\n` };
  });
}

// The whole Reading note, matching the owner's recent ones: a blank line, the
// cover embed, then days newest first.
function renderStitched(days, { cover = null } = {}) {
  const head = cover ? `\n![[${cover}|300]]\n\n` : "\n";
  return head + [...days].reverse().map((d) => d.markdown).join("\n");
}

// "The Lantern Atlas: Maps of the Inner Sea" + "Ada Writer & Bo Second"
// → the wikilink the journal already uses.
function noteTitle(title, author) {
  const clean = (s) => String(s || "").replace(/[\/\\?%*:|"<>]/g, "").replace(/_/g, " ").replace(/\s+/g, " ").trim();
  const by = clean(author).replace(/\s*&\s*/g, " and ").replace(/,(?=[^,]*$)/, " and");
  return `${clean(title)}${by ? ` by ${by}` : ""} Reading`;
}

// ------------------------------------------------------- assembling -------

const SHOT_GAP_MIN = 90;

// Located screenshots → sessions. Shots on one date within 90 minutes of each
// other belong to one sitting: the earliest pins the start, the latest the
// end, the rest become checkpoints. A lone shot pins only a start — the owner
// often skips the closing screenshot and lets the next day's opener mark it.
//
// shot: {file, date, time:"HH:MM:SS", from, to} where from/to = the
// highlighted sentence when Evie showed one, else the whole screen's text.
function sessionsFromShots(shots) {
  const sorted = [...shots].filter((s) => s.from != null).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const groups = [];
  for (const s of sorted) {
    const g = groups[groups.length - 1];
    const last = g && g[g.length - 1];
    if (last && last.date === s.date && toSec(s.time) - toSec(last.time) <= SHOT_GAP_MIN * 60) g.push(s);
    else groups.push([s]);
  }
  return groups.map((g) => {
    const first = g[0], last = g[g.length - 1];
    const session = {
      id: `shot-${first.date}-${first.time}`,
      date: first.date,
      start: first.time,
      startPos: first.from,
      startSource: first.highlight ? "screenshot ▮" : "screenshot",
      shots: g.map((s) => s.file),
      checkpoints: g.slice(1, -1).map((s) => ({ time: s.time, pos: s.from, source: "screenshot" })),
    };
    if (g.length > 1) {
      session.end = last.time;
      session.endPos = last.to;
      session.endSource = last.highlight ? "screenshot ▮" : "screenshot";
    }
    return session;
  });
}

// Journal sessions fold into screenshot sessions on the same date when their
// start lands within an hour; the journal fills whatever times the screenshots
// lack. Anything unmatched on either side stays its own session.
function mergeSessions(shotSessions, journalSessions) {
  const out = shotSessions.map((s) => ({ ...s }));
  for (const j of journalSessions) {
    if (!j.start) continue;
    // A journal line with its own time matches a sitting within the hour. An
    // untimed "Read some [[...]]" only borrowed the time of the line above —
    // hours early, sometimes (14:43 above, screenshots from 16:34) — so
    // it belongs to the next screenshot sitting that day, if one exists.
    // A sitting whose screenshots already closed it does not swallow a
    // journal session that starts after: shots over four minutes, then a
    // separate journal sitting half an hour later that covered a third of the book.
    const closedBefore = (s) => s.end && toSec(j.start) > toSec(s.end) + 600;
    const near = (s) => Math.abs(toSec(s.start) - toSec(j.start)) <= 3600 && !closedBefore(s);
    const after = (s) => toSec(s.start) >= toSec(j.start) && toSec(s.start) - toSec(j.start) <= 8 * 3600;
    const sameDay = out.filter((s) => s.date === j.date && s.startPos != null);
    const match = sameDay.find(near) || (j.startExact === false ? sameDay.find(after) : null);
    if (match) {
      if (toSec(j.start) < toSec(match.start) && match.startPos == null) match.start = j.start;
      if (!match.end && j.end && toSec(j.end) > toSec(match.start)) match.end = j.end;
      match.journal = j.line;
    } else {
      out.push({ id: `journal-${j.date}-${j.start}`, date: j.date, start: j.start, end: j.end || null, journal: j.line });
    }
  }
  return out.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
}

module.exports = {
  sessionsFromShots, mergeSessions,
  resolveSessions, chunkSession, renderDays, renderStitched, noteTitle, snapToParagraph,
  toSec, fmt, DEFAULT_RATE, DEFAULT_SESSION_MIN,
};
