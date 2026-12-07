// gui/lib/screenAnchor.js
//
// One Evie screenshot → the text on screen, plus the sentence Evie's
// text-to-speech voice had reached (the purple band) when there is one.
//
// Measured on Evie captures (dark theme): page background rgb(42,42,42),
// highlight band rgb(90,75,92), body text rgb(216,216,216). Pixel sampling
// stays here; OCR stays with the caller, which hands in Tesseract's words with
// bounding boxes. `sampleRgb(x, y)` keeps this file free of Jimp so the tests
// can paint a fake screen.

const HIGHLIGHT = { r: 90, g: 75, b: 92 };
const PAGE_BG = { r: 42, g: 42, b: 42 };

// Evie's chrome: status bar + title bar + tab strip on top, nav bar below.
const BODY_TOP = 0.14;
const BODY_BOTTOM = 0.94;

const dist = (a, b) => Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2);

// Is this word sitting on the purple band? Sample a grid inside its box and
// compare the dark (background) pixels against both candidate backgrounds.
function wordHighlighted(bbox, sampleRgb) {
  let hl = 0, bg = 0;
  const { x0, y0, x1, y1 } = bbox;
  const stepX = Math.max(1, Math.floor((x1 - x0) / 8));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 4));
  for (let y = y0; y <= y1; y += stepY) {
    for (let x = x0; x <= x1; x += stepX) {
      const c = sampleRgb(x, y);
      if (!c) continue;
      if (dist(c, HIGHLIGHT) < 22) hl++;
      else if (dist(c, PAGE_BG) < 22) bg++;
    }
  }
  return hl > 2 && hl > bg;
}

// words: [{text, bbox:{x0,y0,x1,y1}}] in reading order.
// Returns {text, highlight, highlightIndex} — `highlight` null when the screen
// carries no purple (TTS stopped, or a capture from another reader), in which
// case the caller falls back to the whole block of `text`.
function readScreen({ words, width, height, sampleRgb }) {
  const body = words.filter((w) => {
    const cy = (w.bbox.y0 + w.bbox.y1) / 2;
    return cy > height * BODY_TOP && cy < height * BODY_BOTTOM && w.text.trim();
  });
  const text = body.map((w) => w.text).join(" ").replace(/\s+/g, " ").trim();

  const flags = sampleRgb ? body.map((w) => wordHighlighted(w.bbox, sampleRgb)) : body.map(() => false);
  // The longest run of highlighted words, tolerating one-word gaps where a
  // word's box clipped mostly text pixels.
  let best = null, cur = null;
  flags.forEach((f, i) => {
    const gapOk = !f && cur && flags[i + 1];
    if (f || gapOk) {
      if (!cur) cur = { from: i, to: i };
      cur.to = i;
    } else if (cur) {
      if (!best || cur.to - cur.from > best.to - best.from) best = cur;
      cur = null;
    }
  });
  if (cur && (!best || cur.to - cur.from > best.to - best.from)) best = cur;

  let highlight = null;
  if (best && best.to - best.from >= 3) {
    highlight = body.slice(best.from, best.to + 1).map((w) => w.text).join(" ");
  }
  return { text, highlight, words: body.length, highlightedWords: best ? best.to - best.from + 1 : 0 };
}

module.exports = { readScreen, wordHighlighted, HIGHLIGHT, PAGE_BG };
