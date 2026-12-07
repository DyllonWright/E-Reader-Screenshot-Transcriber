// Tests for Bookend mode: book flattening, locating a scrap of OCR, the
// time-split timeline, journal session recovery, and purple-band detection.
//
// The EPUB gets built in memory (stored zip, no compression), the screen gets
// painted by a sampler function, and the book's text comes from a generator —
// no real book, screenshot, or journal touches this file.
"use strict";

const bi = require("../bookIndex");
const bs = require("../bookendSessions");
const { sessionsFromJournal } = require("../journalSessions");
const { readScreen, HIGHLIGHT, PAGE_BG } = require("../screenAnchor");

let pass = 0;
let fail = 0;
function ok(label, condition, detail) {
  if (condition) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.log(`  FAIL ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); }
}

// --- a minimal stored-method zip writer, for building a test EPUB ---
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8"), nm = Buffer.from(name, "utf8"), crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nm, data); centrals.push(ch, nm);
    offset += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// Deterministic prose: every sentence unique, so a locate has one right answer.
const NOUNS = ["river", "lantern", "monk", "mirror", "garden", "teacher", "storm", "bridge", "city", "letter", "harbor", "candle"];
const VERBS = ["remembers", "follows", "carries", "answers", "forgets", "watches", "builds", "names"];
function sentence(n) {
  return `The ${NOUNS[n % 12]} ${VERBS[(n * 7) % 8]} the ${NOUNS[(n * 5 + 3) % 12]} number ${n} beside the ${NOUNS[(n * 11 + 1) % 12]}.`;
}
function chapterHtml(title, from, paras, perPara) {
  let body = `<h1>${title}</h1>`;
  for (let p = 0; p < paras; p++) {
    const s = [];
    for (let k = 0; k < perPara; k++) s.push(sentence(from + p * perPara + k));
    body += `<p>${s.join(" ")}</p>`;
  }
  return `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title><style>p{}</style></head><body>${body}</body></html>`;
}
const epub = makeZip({
  "mimetype": "application/epub+zip",
  "META-INF/container.xml": `<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  "OEBPS/content.opf": `<package><metadata><dc:title>A Test: Of Things</dc:title><dc:creator>Ada Writer</dc:creator><dc:creator>Bo Second</dc:creator></metadata>
    <manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/></manifest>
    <spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
  "OEBPS/ch1.xhtml": chapterHtml("One &amp; Only", 0, 40, 5),
  "OEBPS/text/ch2.xhtml": chapterHtml("Two", 200, 40, 5),
});

(async () => {

console.log("\n== an EPUB flattens to paragraphs in spine order ==");
const book = bi.flattenEpub(epub);
{
  ok("title read from the OPF", book.title === "A Test: Of Things", book.title);
  ok("both creators kept", book.author === "Ada Writer & Bo Second", book.author);
  ok("82 paragraphs (2 headings + 80)", book.paragraphs.length === 82, book.paragraphs.length);
  ok("entities decode", book.paragraphs[0].text === "One & Only", book.paragraphs[0].text);
  ok("headings flagged", book.paragraphs[0].heading && !book.paragraphs[1].heading);
  ok("chapter 2 starts at its heading", book.text.slice(book.chapters[1].offset).startsWith("Two\n"), book.chapters);
  ok("offsets index into text", book.paragraphs.every((p) => book.text.slice(p.offset, p.offset + p.text.length) === p.text));
  ok("style contents never leak", !book.text.includes("p{}"));
}

console.log("\n== locate finds OCR-mangled text, and refuses text from elsewhere ==");
const index = bi.buildIndex(book);
{
  const truth = book.text.indexOf(sentence(123));
  const clean = [sentence(123), sentence(124), sentence(125), sentence(126)].join(" ");
  // OCR damage: dropped letters, a joined word, a stray mark, a lost word.
  const noisy = clean.replace("number 123", "nurnber 123").replace(/beside the/, "besidethe").replace("124", "I24").replace(" the ", " ") + " |";
  const hit = bi.locate(index, noisy);
  ok("noisy screen lands on the right sentence", hit && Math.abs(hit.start - truth) < 40, { hit, truth });
  ok("score reports a strong match", hit && hit.score >= 40, hit && hit.score);
  ok("text from another book finds nothing", bi.locate(index, "Quarterly revenue grew while the board approved new spending on logistics software") === null);
  ok("too short to judge finds nothing", bi.locate(index, "the river") === null);
}

console.log("\n== sentence edges ==");
{
  const at = book.text.indexOf(sentence(50)) + 10;
  ok("sentenceStart backs up to the capital", book.text.slice(bi.sentenceStart(book.text, at)).startsWith(sentence(50)));
  ok("sentenceEnd runs to the period", book.text.slice(0, bi.sentenceEnd(book.text, at)).endsWith(sentence(50)));
}

console.log("\n== both bookends on every session reproduce them exactly ==");
{
  const p = (n) => book.text.indexOf(sentence(n));
  const r = bs.resolveSessions(book, [
    { date: "2030-01-02", start: "10:00", end: "10:20", startPos: p(100), endPos: p(140), startSource: "screenshot", endSource: "screenshot" },
    { date: "2030-01-01", start: "09:00", end: "09:30", startPos: p(0), endPos: p(60) },
  ]);
  ok("sorted oldest first", r.sessions[0].date === "2030-01-01");
  ok("anchors kept verbatim", r.sessions[1].from === p(100) && r.sessions[1].to === p(140));
  ok("sources carried through", r.sessions[1].fromSource === "screenshot");
  ok("pace measured, not assumed", /measured over 2/.test(r.rateSource), r.rateSource);
}

console.log("\n== a missing end borrows the next session's start ==");
{
  const p = (n) => book.text.indexOf(sentence(n));
  const r = bs.resolveSessions(book, [
    { date: "2030-01-01", start: "09:00", startPos: p(10) },
    { date: "2030-01-03", start: "18:00", end: "18:30", startPos: p(90), endPos: p(150) },
  ]);
  ok("end = next start", r.sessions[0].to === p(90) && r.sessions[0].toSource === "next start", r.sessions[0]);
  ok("no gap, no repeat", r.sessions[0].to === r.sessions[1].from);
}

console.log("\n== time split: only times, a start, and 'finished' ==");
{
  const r = bs.resolveSessions(book, [
    { date: "2030-01-01", start: "09:00", end: "10:00" },  // 60 min
    { date: "2030-01-02", start: "20:00", end: "20:30" },  // 30 min
    { date: "2030-01-04", start: "12:00", end: "13:30" },  // 90 min
  ], { readingStart: 0, finished: true });
  const [a, b, c] = r.sessions;
  ok("first starts at 'began here'", a.from === 0 && a.fromSource === "began here");
  ok("last ends at the book's end", c.to === book.length && c.toSource === "finished");
  ok("sessions tile the book", a.to === b.from && b.to === c.from);
  const share = (s) => (s.to - s.from) / book.length;
  ok("shares follow reading time (1/3, 1/6, 1/2 ± a paragraph)",
    Math.abs(share(a) - 1 / 3) < 0.03 && Math.abs(share(b) - 1 / 6) < 0.03 && Math.abs(share(c) - 1 / 2) < 0.03,
    [share(a), share(b), share(c)]);
  ok("split points land on paragraph starts", book.paragraphs.some((pp) => pp.offset === a.to) && book.paragraphs.some((pp) => pp.offset === b.to));
  ok("labelled as time split", a.toSource === "time split" && b.toSource === "time split");
}

console.log("\n== a mid-book screenshot pins the split on both sides ==");
{
  const mid = book.text.indexOf(sentence(200));
  const r = bs.resolveSessions(book, [
    { date: "2030-01-01", start: "09:00", end: "10:00" },
    { date: "2030-01-02", start: "09:00", end: "10:00", startPos: mid, startSource: "screenshot" },
    { date: "2030-01-03", start: "09:00", end: "09:10" },
  ], { finished: true });
  ok("session 1 ends exactly at the screenshot", r.sessions[0].to === mid);
  ok("session 3 (short) gets the small remainder after session 2", r.sessions[2].to - r.sessions[2].from < r.sessions[1].to - r.sessions[1].from);
}

console.log("\n== a missing end time comes from the typical session ==");
{
  const r = bs.resolveSessions(book, [
    { date: "2030-01-01", start: "09:00", end: "09:20" },
    { date: "2030-01-02", start: "09:00" },
    { date: "2030-01-03", start: "09:00", end: "09:20" },
  ]);
  ok("estimated length follows its share of the text", r.sessions[1].endSec > r.sessions[1].startSec, r.sessions[1].endSec - r.sessions[1].startSec);
  ok("flagged as estimated time", r.sessions[1].estimatedTime && !r.sessions[0].estimatedTime);
}

console.log("\n== a backwards pin gets dropped, with a warning ==");
{
  const p = (n) => book.text.indexOf(sentence(n));
  const r = bs.resolveSessions(book, [
    { date: "2030-01-01", start: "09:00", end: "09:30", startPos: p(100) },
    { date: "2030-01-02", start: "09:00", end: "09:30" },
    { date: "2030-01-03", start: "09:00", end: "09:30", endPos: p(50) },
  ]);
  ok("warned", r.warnings.length > 0, r.warnings);
  ok("no session runs backwards", r.sessions.every((s) => s.to >= s.from));
}

console.log("\n== a guess yields to evidence; mixed anchor kinds coexist ==");
{
  const p = (n) => book.text.indexOf(sentence(n));
  const r = bs.resolveSessions(book, [
    { date: "2030-01-01", start: "09:00", end: "09:30", startPos: p(0), startSource: "screenshot" },
    { date: "2030-01-02", start: "09:00", end: "09:30", startPos: p(300), startSource: "≈page" },   // guessed too far
    { date: "2030-01-03", start: "09:00", end: "09:30", startPos: p(150), startSource: "text", endPos: p(220), endSource: "≈%" },
  ]);
  ok("the guess got dropped from the time split", r.warnings.some((w) => /guess ≈page/.test(w)), r.warnings);
  ok("the phrase anchor survived", r.sessions[2].from === p(150) && r.sessions[2].fromSource === "text");
  ok("the session that held the guess falls back to the time split", r.sessions[1].from < r.sessions[2].from && r.sessions[1].to === r.sessions[2].from, [r.sessions[1].from, r.sessions[1].to]);
  ok("a guessed end still pins when nothing contradicts it", r.sessions[2].to === p(220) && r.sessions[2].toSource === "≈%");
}

console.log("\n== text between two screenshot sittings joins the earlier one ==");
{
  const p = (n) => book.text.indexOf(sentence(n));
  const r = bs.resolveSessions(book, [
    { date: "2030-01-15", start: "17:00", end: "17:10", startPos: p(0), endPos: p(40), startSource: "screenshot", endSource: "screenshot" },
    { date: "2030-01-16", start: "19:00", end: "19:10", startPos: p(200), endPos: p(240), startSource: "screenshot", endSource: "screenshot" },
  ]);
  const [a, b] = r.sessions;
  ok("nothing falls between", a.to === b.from, [a.to, b.from]);
  ok("the earlier sitting runs on past its last screenshot", a.endSec > bs.toSec("17:10"));
  ok("said so", r.warnings.some((w) => /had no screenshot/.test(w)), r.warnings);
  const chunks = bs.chunkSession(book, a);
  const i = chunks.findIndex((c) => c.from <= p(40) && p(40) < c.to);
  ok("the old last screenshot still reads 17:10 on the clock",
    i >= 0 && chunks[i].time <= "17:10:00" && (!chunks[i + 1] || chunks[i + 1].time >= "17:10:00"),
    i >= 0 && [chunks[i].time, chunks[i + 1] && chunks[i + 1].time]);
}

console.log("\n== journal sittings merge into screenshot sittings only where they fit ==");
{
  const shots = bs.sessionsFromShots([
    { file: "a", date: "2030-01-30", time: "09:00:00", from: 100, to: 200 },
    { file: "b", date: "2030-01-30", time: "09:05:00", from: 300, to: 400 },
    { file: "c", date: "2030-01-23", time: "16:30:00", from: 500, to: 600 },
  ]);
  const merged = bs.mergeSessions(shots, [
    { date: "2030-01-30", start: "08:30", end: "09:40", startExact: false },  // overlaps the shots → merges
    { date: "2030-01-30", start: "10:00", end: "13:00", startExact: false },  // after the shots closed → own session
    { date: "2030-01-23", start: "14:00", end: null, startExact: false, line: "Read some [[x]]" }, // untimed, hours early → next shots
  ]);
  ok("three sessions", merged.length === 3, merged.map((s) => `${s.date} ${s.start}`));
  ok("10:00–13:00 kept apart", merged.some((s) => s.start === "10:00" && s.end === "13:00" && s.startPos == null));
  ok("untimed 14:00 folded into the 16:30 shots", merged.filter((s) => s.date === "2030-01-23").length === 1 && merged.find((s) => s.date === "2030-01-23").journal !== undefined);
}

console.log("\n== a guessed end time follows the text it holds ==");
{
  const p = (n) => book.text.indexOf(sentence(n));
  const r = bs.resolveSessions(book, [
    { date: "2030-01-23", start: "09:00", startPos: p(0), startSource: "screenshot" },
    { date: "2030-01-23", start: "12:00", startPos: p(380), startSource: "screenshot" },
  ], { rate: 1000 });
  const a = r.sessions[0];
  const minutes = (a.endSec - a.startSec) / 60;
  ok("length ≈ chars / pace", Math.abs(minutes - (p(380) - p(0)) / 1000) < 1.5, minutes);
  ok("never past the next sitting's start", a.endSec <= bs.toSec("12:00"));
}

console.log("\n== chunks: screen-sized, timestamped across the session ==");
{
  const r = bs.resolveSessions(book, [{ date: "2030-01-01", start: "09:00:00", end: "09:10:00", startPos: 0, endPos: 9500 }]);
  const chunks = bs.chunkSession(book, r.sessions[0], { rate: r.rate });
  ok("about five 2-minute chunks", chunks.length >= 4 && chunks.length <= 6, chunks.length);
  ok("first stamp = session start", chunks[0].time === "09:00:00", chunks[0].time);
  ok("stamps rise", chunks.every((c, i) => i === 0 || c.time > chunks[i - 1].time));
  ok("last stamp before the end", chunks[chunks.length - 1].time < "09:10:00");
  ok("chunks tile the session", chunks.every((c, i) => i === 0 || c.from === chunks[i - 1].to) && chunks[chunks.length - 1].to === 9500);
}

console.log("\n== render matches the owner's Reading notes ==");
{
  const r = bs.resolveSessions(book, [
    { date: "2030-01-01", start: "09:00", end: "09:06" },
    { date: "2030-01-01", start: "21:00", end: "21:04" },
    { date: "2030-01-02", start: "09:00", end: "09:05" },
  ], { finished: true });
  const days = bs.renderDays(book, r, { finished: true });
  ok("one block per day", days.length === 2);
  ok("first day: Started Reading", days[0].markdown.startsWith("# Started Reading – [[2030-01-01]]\n\n**09:00:00**\n"), days[0].markdown.slice(0, 60));
  ok("last day: Finished Reading", days[1].markdown.startsWith("# Finished Reading – [[2030-01-02]]"));
  ok("same-day sessions share a heading", (days[0].markdown.match(/^# /gm) || []).length === 1 && days[0].markdown.includes("**21:00:00**"));
  const note = bs.renderStitched(days, { cover: "X cover.jpg" });
  ok("stitched: blank line, cover, newest day first", note.startsWith("\n![[X cover.jpg|300]]\n\n# Finished Reading – [[2030-01-02]]"), note.slice(0, 80));
  ok("note title follows the journal's links", bs.noteTitle("The Lantern Atlas: Maps of the Inner Sea", "Ada Writer & Bo Second") === "The Lantern Atlas Maps of the Inner Sea by Ada Writer and Bo Second Reading");
}

console.log("\n== a book line opening with # stays text, not a heading ==");
{
  const hashBook = bi.assemble({ title: "x", author: "", format: "epub", sections: [{ title: "s", paras: [{ text: "Plain opening line." }, { text: "# 1 on the list # 2." }, { text: "Closing line." }] }] });
  const chunks = bs.chunkSession(hashBook, { from: 0, to: hashBook.length, startSec: 0, endSec: 60, checkpoints: [] });
  const all = chunks.map((c) => c.text).join("\n");
  ok("escaped as \\#", all.includes("\\# 1 on the list # 2."), all);
  ok("no line opens with a bare #", !/^#/m.test(all));
}

console.log("\n== journal sessions ==");
{
  const link = "The Lantern Atlas Maps of the Inner Sea by Ada Writer Reading";
  const files = [
    { date: "2030-01-11", content: `08:10 Coffee.\n08:15 Started: [[${link}]]\n\tOdd first chapter\n08:30 Walk.\n20:00 Tea.\nBack to: [[${link}]]\n20:45 Bed.` },
    { date: "2030-01-18", content: `10:00 Errands.\nReading [[${link}]].\nA thought.\n15:00 Gym.` },
    { date: "2030-02-03", content: `11:00 Reading [[${link}]].\nFinished reading The Lantern Atlas.\n12:00 Lunch.` },
    { date: "2030-01-12", content: `09:00 Nothing about the book.` },
    { date: "2030-01-20", content: `12:00 A reading list:\n1. **[[${link}]]** — essential.\n12:30 Done.` },
    { date: "2030-01-21", content: `09:00 Books to get to:\n[[Another Book Reading]]\n[[${link}]]\n09:30 Gym.` },
    { date: "2030-02-05", content: `14:00 Notes on the tool.\n[[${link}]].\n14:20 Coffee.` },
  ];
  const j = sessionsFromJournal(files, link, { shortTitle: "The Lantern Atlas" });
  ok("four sessions (list item and bare-link lines skipped)", j.sessions.length === 4, j.sessions.map((x) => x.date));
  ok("own time wins", j.sessions[0].start === "08:15" && j.sessions[0].end === "08:30");
  ok("untimed line takes the time above", j.sessions[1].start === "20:00" && j.sessions[1].end === "20:45");
  ok("gap over 3h leaves the end open", j.sessions[2].start === "10:00" && j.sessions[2].end === null, j.sessions[2]);
  ok("'Finished reading The Lantern Atlas' found", j.finishedDate === "2030-02-03");
}

console.log("\n== purple band → the sentence Evie had reached ==");
{
  const W = 1080, H = 2340;
  const words = [];
  const line = (y, texts, hl) => texts.forEach((t, i) => words.push({ text: t, bbox: { x0: 40 + i * 120, y0: y, x1: 140 + i * 120, y1: y + 40 }, hl }));
  line(60, ["12:00", "battery"], false);         // status bar — ignored
  line(400, ["plain", "words", "before"], false);
  line(460, ["The", "lantern", "crossed", "over"], true);
  line(520, ["the", "harbor", "today."], true);
  line(580, ["After", "that"], false);
  const sample = (x, y) => {
    const w = words.find((ww) => x >= ww.bbox.x0 && x <= ww.bbox.x1 && y >= ww.bbox.y0 && y <= ww.bbox.y1);
    // A word box: mostly background with a few text pixels.
    if ((x + y) % 5 === 0) return { r: 216, g: 216, b: 216 };
    return w && w.hl ? HIGHLIGHT : PAGE_BG;
  };
  const r = readScreen({ words, width: W, height: H, sampleRgb: sample });
  ok("highlight text read", r.highlight === "The lantern crossed over the harbor today.", r.highlight);
  ok("status bar left out", !r.text.includes("battery"));
  const none = readScreen({ words: words.map((w) => ({ ...w, hl: false })), width: W, height: H, sampleRgb: () => PAGE_BG });
  ok("no purple → no highlight, full block kept", none.highlight === null && none.text.startsWith("plain words before"));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();
