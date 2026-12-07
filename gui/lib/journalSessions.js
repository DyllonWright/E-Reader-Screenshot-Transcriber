// gui/lib/journalSessions.js
//
// Reading sessions recovered from the owner's daily journal, for books read
// away from the phone (a desktop TTS reader) where no screenshot exists.
//
// The journal writes `HH:MM <what happened>` lines and links a book as
// `[[<Title> by <Author> Reading]]`. A line linking the book marks a session:
//   start = that line's own time, else the nearest timed line above it
//   end   = the next timed line below it, when 5–180 minutes later
// Pure: the server reads the files and hands in {date, content}.

const TIME = /^\s*(?:[-*]\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?\b/;
const MIN_GAP = 5, MAX_GAP = 180;

const timeOf = (line) => {
  const m = line.match(TIME);
  if (!m || +m[1] > 23) return null;
  return +m[1] * 60 + +m[2];
};
const hm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// link: the wikilink target, e.g. "The Lantern Atlas Maps of the Inner Sea by Ada Writer Reading"
// shortTitle: words that name the book in a bare "Finished reading The Lantern Atlas."
function sessionsFromJournal(files, link, { shortTitle = "" } = {}) {
  const needle = `[[${link.toLowerCase()}`;
  const titleWords = shortTitle.toLowerCase().split(/\W+/).filter((w) => w.length > 3 && !["the", "and", "with"].includes(w));
  const sessions = [];
  let finishedDate = null;

  for (const { date, content } of [...files].sort((a, b) => a.date.localeCompare(b.date))) {
    const lines = content.split(/\r?\n/);
    const times = lines.map(timeOf);
    let lastSession = null;
    lines.forEach((line, i) => {
      const lower = line.toLowerCase();
      const mentions = lower.includes(needle);
      // Every distinctive title word must appear: "finished" plus one common
      // title word ("mind", "game") fires on unrelated lines.
      const finishLine = /\bfinish(ed)?\b/.test(lower) && (mentions || (titleWords.length && titleWords.every((w) => lower.includes(w))));
      if (finishLine) finishedDate = date;
      if (!mentions) return;
      // A list item that opens with the link names the book ("1. **[[Some
      // Book ...]]** — essential ...", a reading-order list); it records no
      // sitting.
      if (/^\s*(?:\d+[.)]|[-*+])\s*(?:\*\*|__)?\[\[/.test(line)) return;
      // A line holding nothing but the link (a reading list, a pasted
      // reference) names the book too. A sitting reads "Reading [[...]]",
      // "Read some [[...]]", "08:15 Started: [[...]]" — words beside the link.
      if (!line.replace(/\[\[[^\]]*\]\]/g, "").replace(TIME, "").replace(/[\s.,;:!*_>#-]/g, "")) return;

      let start = times[i], startExact = start != null;
      if (start == null) for (let j = i - 1; j >= 0; j--) if (times[j] != null) { start = times[j]; break; }
      let end = null;
      for (let j = i + 1; j < lines.length; j++) if (times[j] != null) { end = times[j]; break; }
      if (start == null) return void sessions.push({ date, start: null, end: null, line: line.trim(), note: "no time on or above this line" });
      if (end != null && (end - start < MIN_GAP || end - start > MAX_GAP)) end = null;

      // Two mentions a few minutes apart ("08:15 Started: [[...]]" then a
      // comment) describe one sitting.
      if (lastSession && start - lastSession.startMin < 30) {
        if (end != null && (lastSession.endMin == null || end > lastSession.endMin)) { lastSession.endMin = end; lastSession.end = hm(end); }
        return;
      }
      lastSession = { date, start: hm(start), end: end != null ? hm(end) : null, startMin: start, endMin: end, startExact, line: line.trim().slice(0, 160) };
      sessions.push(lastSession);
    });
  }
  return {
    sessions: sessions.map(({ startMin, endMin, ...s }) => ({ ...s, source: "journal" })),
    finishedDate,
  };
}

module.exports = { sessionsFromJournal };
