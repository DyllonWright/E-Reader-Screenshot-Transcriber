// gui/lib/bookIndex.js
//
// Bookend mode's half of the library: turn a book file into one flat run of
// paragraphs, and find where a scrap of text (OCR off a screenshot, a pasted
// phrase) sits inside it.
//
// Pure apart from `flattenPdf` (which loads pdfjs-dist on demand) — no network,
// no server state — so `__tests__/bookIndex.test.js` drives it with a
// hand-built EPUB in memory.
//
// Positions throughout count CHARACTERS into `book.text`, where
// `book.text === book.paragraphs.map(p => p.text).join("\n")`. One number
// space for anchors, chapters, pages and the session timeline keeps the
// arithmetic in bookendSessions.js free of unit conversion.

const zlib = require("zlib");
const path = require("path");

// ---------------------------------------------------------------- zip ------

// A zip reader that only reads: the central directory, then stored or
// deflated members. EPUB needs no more, and Node already ships inflateRaw.
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip archive (no end-of-directory record)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("zip central directory corrupt");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString("utf8");
    entries.set(name, { method, compSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    read(name) {
      const e = entries.get(name);
      if (!e) return null;
      const lh = e.localOffset;
      const start = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
      const raw = buf.slice(start, start + e.compSize);
      if (e.method === 0) return raw;
      if (e.method === 8) return zlib.inflateRawSync(raw);
      throw new Error(`zip member ${name} uses unsupported method ${e.method}`);
    },
  };
}

// --------------------------------------------------------------- html ------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", shy: "" };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const BLOCK = /^(p|div|h[1-6]|li|blockquote|tr|section|article|header|footer|figcaption|dt|dd|pre|table|aside|nav)$/i;

// XHTML chapter → [{text, heading}] paragraphs. A regex walk rather than a DOM:
// EPUB XHTML runs regular enough, and the result only needs paragraph breaks.
function htmlToParagraphs(html) {
  const body = (html.match(/<body[^>]*>([\s\S]*)<\/body>/i) || [, html])[1]
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const out = [];
  let buf = "";
  let heading = false;
  const flush = () => {
    const text = decodeEntities(buf).replace(/[ \t\r\n ]+/g, " ").trim();
    if (text) out.push({ text, heading });
    buf = "";
    heading = false;
  };
  const re = /<(\/?)([a-z0-9]+)[^>]*?(\/?)>|([^<]+)/gi;
  let m;
  while ((m = re.exec(body))) {
    if (m[4] !== undefined) { buf += m[4]; continue; }
    const [, close, tag] = m;
    if (/^br$/i.test(tag)) { buf += " "; continue; }
    if (/^img$/i.test(tag)) continue;
    if (BLOCK.test(tag)) {
      flush();
      if (!close && /^h[1-6]$/i.test(tag)) heading = true;
    }
  }
  flush();
  return out;
}

// ---------------------------------------------------------------- epub -----

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
  return m ? decodeEntities(m[2] ?? m[3]) : null;
}

function flattenEpub(buf) {
  const zip = readZip(buf);
  const container = zip.read("META-INF/container.xml");
  if (!container) throw new Error("EPUB lacks META-INF/container.xml");
  const opfPath = attr(container.toString("utf8").match(/<rootfile\s[^>]*>/i)[0], "full-path");
  const opf = zip.read(opfPath).toString("utf8");
  const base = path.posix.dirname(opfPath);
  const resolve = (href) => path.posix.normalize(base === "." ? href : `${base}/${href}`).split("#")[0];

  const title = decodeEntities((opf.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i) || [, ""])[1]).trim();
  const authors = [...opf.matchAll(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/gi)].map((m) => decodeEntities(m[1]).trim());

  const manifest = new Map();
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) manifest.set(attr(m[0], "id"), { href: attr(m[0], "href"), type: attr(m[0], "media-type") });
  const spine = [...opf.matchAll(/<itemref\b[^>]*>/gi)].map((m) => attr(m[0], "idref"));

  // Table-of-contents titles by file, from EPUB 2's NCX (EPUB 3 books
  // almost always still carry one). Headings found in the text fill gaps.
  const tocByFile = new Map();
  const ncxItem = [...manifest.values()].find((v) => v.type === "application/x-dtbncx+xml");
  if (ncxItem) {
    const ncx = zip.read(resolve(ncxItem.href));
    if (ncx) {
      for (const m of ncx.toString("utf8").matchAll(/<navPoint[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content[^>]*src\s*=\s*"([^"]*)"/gi)) {
        const file = resolve(m[2]);
        if (!tocByFile.has(file)) tocByFile.set(file, decodeEntities(m[1]).replace(/\s+/g, " ").trim());
      }
    }
  }

  const sections = [];
  for (const id of spine) {
    const item = manifest.get(id);
    if (!item || !/x?html/i.test(item.type || item.href)) continue;
    const file = resolve(item.href);
    const raw = zip.read(file);
    if (!raw) continue;
    const paras = htmlToParagraphs(raw.toString("utf8"));
    if (!paras.length) continue;
    sections.push({ title: tocByFile.get(file) || (paras.find((p) => p.heading) || paras[0]).text.slice(0, 80), paras });
  }
  return assemble({ title, author: authors.join(" & "), sections, format: "epub" });
}

// ----------------------------------------------------------------- pdf -----

// PDF text arrives as positioned runs, not paragraphs. Lines join into a
// paragraph until a vertical gap wider than ~1.6 lines or a line that stops
// well short of the margin. Page numbers stay real, so a page anchor works.
async function flattenPdf(buf) {
  let pdfjs;
  try { pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"); }
  catch { throw new Error("PDF support needs pdfjs-dist: run `npm install pdfjs-dist`"); }
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false }).promise;
  const meta = await doc.getMetadata().catch(() => ({}));
  const sections = [];
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const { items } = await page.getTextContent();
    const lines = [];
    for (const it of items) {
      if (!it.str) continue;
      const y = Math.round(it.transform[5]);
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - y) < 3) { last.text += (it.hasEOL || /\s$/.test(last.text) ? "" : "") + it.str; last.right = it.transform[4] + it.width; }
      else lines.push({ y, x: it.transform[4], right: it.transform[4] + it.width, text: it.str, h: it.height || 10 });
    }
    const paras = [];
    let cur = "";
    const maxRight = Math.max(0, ...lines.map((l) => l.right));
    lines.forEach((l, i) => {
      cur += (cur && !cur.endsWith("-") ? " " : "") + l.text.trim();
      if (cur.endsWith("-")) cur = cur.slice(0, -1);
      const next = lines[i + 1];
      const gap = next ? l.y - next.y : Infinity;
      if (!next || gap > l.h * 1.6 || l.right < maxRight * 0.8) { if (cur.trim()) paras.push({ text: cur.replace(/\s+/g, " ").trim(), heading: false }); cur = ""; }
    });
    sections.push({ title: `Page ${n}`, paras, page: n });
    pages.push(n);
  }
  const info = meta.info || {};
  return assemble({ title: info.Title || "", author: info.Author || "", sections, format: "pdf", pageSections: true });
}

// --------------------------------------------------------------- shared ----

function assemble({ title, author, sections, format, pageSections = false }) {
  const paragraphs = [];
  const chapters = [];
  const pages = [];
  let offset = 0;
  for (const s of sections) {
    const entry = { title: s.title, offset };
    if (pageSections) pages.push({ page: s.page, offset });
    else chapters.push(entry);
    for (const p of s.paras) {
      paragraphs.push({ offset, text: p.text, heading: !!p.heading });
      offset += p.text.length + 1;
    }
  }
  // Short all-caps lines ("STEP 1: SELECT A TARGET") read as headings even
  // when the publisher styled them as plain paragraphs, as some EPUBs do.
  for (const p of paragraphs) {
    if (p.heading) continue;
    const letters = p.text.replace(/[^A-Za-z]/g, "");
    if (p.text.length <= 70 && letters.length >= 3 && letters === letters.toUpperCase() && !/[.,;]$/.test(p.text)) p.heading = true;
  }
  // The chapter list a person picks "reading began here" from: headings in
  // the text, plus the table of contents where a file carries no heading.
  if (!pageSections) {
    const seen = new Set(chapters.map((c) => c.offset));
    for (const p of paragraphs) if (p.heading && !seen.has(p.offset)) chapters.push({ title: p.text.slice(0, 80), offset: p.offset });
    chapters.sort((a, b) => a.offset - b.offset);
    // A TOC entry and the heading it points at land on one offset or a few
    // characters apart; keep the first.
    for (let i = chapters.length - 1; i > 0; i--) if (chapters[i].offset - chapters[i - 1].offset < 2) chapters.splice(i, 1);
  }
  const text = paragraphs.map((p) => p.text).join("\n");
  return { title, author, format, text, paragraphs, chapters, pages, length: text.length };
}

// The EPUB's cover image, for the `![[... cover.jpg|300]]` line atop the note.
// EPUB 3 marks it `properties="cover-image"`; EPUB 2 names it in
// `<meta name="cover" content="<item id>">`.
function extractCover(buf) {
  try {
    const zip = readZip(buf);
    const opfPath = attr(zip.read("META-INF/container.xml").toString("utf8").match(/<rootfile\s[^>]*>/i)[0], "full-path");
    const opf = zip.read(opfPath).toString("utf8");
    const base = path.posix.dirname(opfPath);
    const items = [...opf.matchAll(/<item\b[^>]*>/gi)].map((m) => m[0]);
    let tag = items.find((t) => /cover-image/.test(attr(t, "properties") || ""));
    if (!tag) {
      const meta = opf.match(/<meta\b[^>]*name\s*=\s*["']cover["'][^>]*>/i);
      const id = meta && attr(meta[0], "content");
      tag = id && items.find((t) => attr(t, "id") === id);
    }
    if (!tag) tag = items.find((t) => /image\//.test(attr(t, "media-type") || "") && /cover/i.test(attr(t, "href") || ""));
    if (!tag) return null;
    const href = attr(tag, "href");
    const data = zip.read(path.posix.normalize(base === "." ? href : `${base}/${href}`));
    return data ? { data, ext: path.extname(href).toLowerCase() || ".jpg" } : null;
  } catch {
    return null;
  }
}

async function flattenBook(buf, filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".epub") return flattenEpub(buf);
  if (ext === ".pdf") return flattenPdf(buf);
  throw new Error(`${ext || "this file type"} not read directly — convert to EPUB first (Calibre: ebook-convert in.mobi out.epub)`);
}

// ---------------------------------------------------------------- locate ---

// Words reduced to lowercase alphanumerics, each remembering where it starts
// and ends in the original string. OCR mangles punctuation and quotes far more
// than letters, so matching runs on this skeleton.
function tokenize(text) {
  const words = [];
  const re = /[A-Za-z0-9À-ɏ']+/g;
  let m;
  while ((m = re.exec(text))) {
    const w = m[0].toLowerCase().replace(/'/g, "");
    if (w) words.push({ w, start: m.index, end: m.index + m[0].length });
  }
  return words;
}

const SHINGLE = 3;

// An index of every 3-word run in the book → word positions. Built once per
// book and kept in memory by the server.
function buildIndex(book) {
  const words = tokenize(book.text);
  const shingles = new Map();
  for (let i = 0; i + SHINGLE <= words.length; i++) {
    const key = words[i].w + " " + words[i + 1].w + " " + words[i + 2].w;
    const list = shingles.get(key);
    if (list) { if (list.length < 64) list.push(i); } else shingles.set(key, [i]);
  }
  return { words, shingles };
}

// Find a scrap of text in the book. Each 3-word run in the query that also
// occurs in the book votes for an alignment (book word − query word); the
// alignment with the most votes wins. Robust to OCR noise because a dozen
// clean shingles out of a hundred settle it.
//
// Returns {start, end, score, votes} in book characters, or null.
function locate(index, query, { near = null } = {}) {
  const q = tokenize(query);
  if (q.length < SHINGLE) return null;
  const votes = new Map();
  for (let j = 0; j + SHINGLE <= q.length; j++) {
    const hits = index.shingles.get(q[j].w + " " + q[j + 1].w + " " + q[j + 2].w);
    if (!hits) continue;
    for (const i of hits) {
      // Bucket by 4-word slack: OCR drops and doubles words.
      const diag = Math.round((i - j) / 4);
      const v = votes.get(diag) || { n: 0, first: Infinity, last: -1 };
      v.n++;
      v.first = Math.min(v.first, i);
      v.last = Math.max(v.last, i + SHINGLE - 1);
      votes.set(diag, v);
    }
  }
  let best = null;
  for (const [diag, v] of votes) {
    // Neighbouring buckets belong to the same alignment.
    const n = v.n + (votes.get(diag - 1)?.n || 0) * 0.5 + (votes.get(diag + 1)?.n || 0) * 0.5;
    const tieBreak = near == null ? 0 : -Math.abs(index.words[v.first].start - near) / 1e9;
    if (!best || n + tieBreak > best.n + best.tieBreak) best = { diag, n, tieBreak, v };
  }
  const possible = q.length - SHINGLE + 1;
  if (!best) return null;
  // OCR drops, splits and doubles words, so one screen's votes drift across
  // neighbouring alignments. Pool every bucket within ~40 words of the winner.
  const pooled = { n: 0, first: Infinity, last: -1 };
  for (let d = best.diag - 10; d <= best.diag + 10; d++) {
    const v = votes.get(d);
    if (!v) continue;
    pooled.n += v.n;
    pooled.first = Math.min(pooled.first, v.first);
    pooled.last = Math.max(pooled.last, v.last);
  }
  if (pooled.n < Math.min(3, possible)) return null;
  return {
    start: index.words[pooled.first].start,
    end: index.words[pooled.last].end,
    score: Math.min(100, Math.round((pooled.n / possible) * 100)),
    votes: pooled.n,
  };
}

// Character position → the paragraph holding it (binary search).
function paragraphAt(book, pos) {
  const ps = book.paragraphs;
  let lo = 0, hi = ps.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ps[mid].offset <= pos) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// Where a sentence containing `pos` begins / ends — highlight anchors land
// mid-word on OCR noise, and a journal chunk reads better from a capital.
function sentenceStart(text, pos) {
  for (let i = Math.min(pos, text.length - 1); i > 0; i--) {
    if (text[i - 1] === "\n") return i;
    if (/[.!?]["”’)]?\s/.test(text.slice(Math.max(0, i - 3), i + 1)) && /\s/.test(text[i - 1])) return i;
  }
  return 0;
}
function sentenceEnd(text, pos) {
  const m = /[.!?]["”’)]*(?=\s|$)|\n/g;
  m.lastIndex = pos;
  const hit = m.exec(text);
  return hit ? (hit[0] === "\n" ? hit.index : hit.index + hit[0].length) : text.length;
}

module.exports = {
  readZip, htmlToParagraphs, flattenEpub, extractCover, flattenPdf, flattenBook, assemble,
  tokenize, buildIndex, locate, paragraphAt, sentenceStart, sentenceEnd,
};
