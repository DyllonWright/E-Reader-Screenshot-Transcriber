// gui/lib/transcriptQuality.js
//
// Did the model return the day, or did it return the day plus its own
// inventions? And which of those can be fixed without spending another call?
//
// Written 2026-09-05/09-09 from one bad day's output. `output/2026-09-05.md`
// came back with, against 19 entries:
//
//   69  standalone `|` where the book says `I`   — Tesseract's error, uncorrected
//   18  `---` rules, one between every entry     — invented; the prompt asks for
//                                                   a blank line and nothing else
//  115  lines newly prefixed `- "`               — INVENTED. The raw OCR for that
//                                                   day contains no dash-led line
//                                                   anywhere; the book quotes its
//                                                   dialogue plainly.
//
// The third one is the serious one and it set the shape of this module. A model
// that drops a character is doing OCR cleanup badly; a model that ADDS
// punctuation the source never had is writing rather than transcribing, and no
// amount of re-reading the output alone can tell the difference. So every check
// that can be fooled by invention compares against the SOURCE text, not against
// a notion of what tidy prose looks like.
//
// ## Why repair first and re-ask second
//
// The free tier gives this project about 20 requests a day, which is the
// constraint every other module here bends around. A re-ask costs one of them
// and might come back just as mangled — flash-lite produced those 69 pipes over
// a whole day's prompt, so asking the same model the same question is not
// obviously the fix. Meanwhile `|` → `I` in word position is not a judgement
// call: no English prose contains a lone pipe.
//
// So: repair what is deterministic (free, certain), then measure what is LEFT,
// and re-ask only when the remainder says the model genuinely misunderstood the
// job. That ordering keeps the common case at zero API cost.
//
// No network, no clock, no model. Text in, text and complaints out.
"use strict";

// A lone `|` standing where a word belongs. Tesseract reads a capital I in a
// serif face as a pipe constantly, and no English sentence contains a bare one,
// so this rewrite is safe without looking at the source.
const LONE_PIPE = /(^|[\s"'“‘(\[])\|(?=[\s.,;:!?"'”’)\]]|$)/gm;

// A horizontal rule on its own line. The prompt asks for a blank line between
// entries; a model that adds `---` is decorating, and Obsidian renders it as a
// visible divider in the middle of a day's reading.
const RULE_LINE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm;

// A line the model opened with a dash or bullet before a quote or a capital.
// NEVER repaired without checking the source — plenty of books really do mark
// dialogue this way, and stripping those would damage a correct transcript.
const DASH_LED = /^[ \t]*[-–—•][ \t]+(?=["'“‘A-Z])/gm;

// Single stray glyphs left between words by the OCR of a page's UI furniture:
// ` ¥ `, ` @ `, ` \/ `, ` % `. Only ever matched BETWEEN whitespace, so a real
// `100%` or an email address stays untouched.
const STRAY_GLYPH = /(?<=\s)(?:[¥@%^~<>]|\\\/|\\|\/)(?=\s)/g;

// Three or more newlines collapsing to a paragraph break.
const EXTRA_BLANKS = /\n{3,}/g;

/** How many times `re` matches, without disturbing its lastIndex for callers. */
function count(text, re) {
  const m = String(text || "").match(new RegExp(re.source, re.flags.replace("g", "") + "g"));
  return m ? m.length : 0;
}

/**
 * Does the SOURCE mark its dialogue with dashes?
 *
 * The whole question behind the 2026-09-05 fabrication. If the OCR text already
 * carries dash-led lines then the book uses that convention and the model
 * preserving them is correct. If it carries none and the output has 115, the
 * model made them up.
 *
 * Ratio rather than a flat count, because one stray hyphenated line-break in a
 * long page should not vouch for a hundred invented ones.
 */
function sourceUsesDashDialogue(source) {
  const lines = String(source || "").split("\n");
  // DASH_LED is global. Start each line at zero even if the previous one matched.
  const dashed = lines.filter((l) => l.search(DASH_LED) !== -1 || /^[ \t]*[-–—][ \t]+\S/.test(l)).length;
  return dashed >= 3 && dashed / Math.max(1, lines.length) >= 0.02;
}

/**
 * What is wrong with `output`, judged against the `source` it came from.
 *
 * @param {string} output   the model's reply
 * @param {string} source   the OCR text the prompt was built from
 * @param {object} [opts]   {expectedEntries} to check nothing was dropped
 * @returns {{complaints: string[], counts: object, fabricated: boolean}}
 */
function inspect(output, source = "", opts = {}) {
  const text = String(output || "");
  const counts = {
    pipes: count(text, LONE_PIPE),
    rules: count(text, RULE_LINE),
    strays: count(text, STRAY_GLYPH),
    dashLed: count(text, DASH_LED),
    entries: count(text, /^\*\*\d{2}:\d{2}:\d{2}\*\*$/gm)
  };

  // Dash-led lines count as fabricated only when a source EXISTS and shows no
  // such habit. With no source there is nothing to contradict, so nothing is
  // claimed — see `repair` for why that distinction has teeth.
  const hasSource = String(source || "").trim().length > 0;
  const sourceDashes = sourceUsesDashDialogue(source);
  const fabricatedDashes = hasSource && !sourceDashes && counts.dashLed > 0;

  const complaints = [];
  if (counts.rules) {
    complaints.push(`${counts.rules} horizontal rule${counts.rules === 1 ? "" : "s"} ("---") between entries, which the format does not use`);
  }
  if (fabricatedDashes) {
    complaints.push(`${counts.dashLed} lines opened with a dash that the source text never had — the dialogue in this book is quoted plainly`);
  }
  if (counts.pipes) {
    complaints.push(`${counts.pipes} stray "|" where the word is "I"`);
  }
  if (counts.strays) {
    complaints.push(`${counts.strays} stray interface glyphs left between words`);
  }
  const expected = opts.expectedEntries;
  if (expected && counts.entries && counts.entries !== expected) {
    complaints.push(`${counts.entries} timestamped entries came back where the batch held ${expected}`);
  }

  return { complaints, counts, fabricated: fabricatedDashes, sourceDashes };
}

/**
 * Fix what can be fixed without asking anyone.
 *
 * Every rewrite here is one a person would make the same way every time, which
 * is the bar for doing it silently. Anything needing judgement stays for the
 * re-ask.
 *
 * Deliberately NOT repaired: misread words inside prose (`teggs` for `tears`,
 * `prajfia` for `prajna`). A dictionary pass would have to guess, and a wrong
 * guess is worse than a visible typo — the reader can see the second one and
 * cannot see the first.
 */
function repair(output, source = "") {
  let text = String(output || "");

  text = text.replace(LONE_PIPE, "$1I");
  text = text.replace(RULE_LINE, "");
  text = text.replace(STRAY_GLYPH, "");

  // Only when there IS a source and it shows no dash-dialogue habit of its own.
  //
  // The `hasSource` half is not a formality. Without it an empty source read as
  // "this book does not use dashes" and the dashes came out — so a file whose
  // OCR cache had been cleared would have its legitimate dash dialogue stripped,
  // with the source needed to prove otherwise no longer on disk. Absence of
  // evidence is not evidence of fabrication; with nothing to compare against,
  // the only safe move is to leave the text alone.
  const hasSource = String(source || "").trim().length > 0;
  if (hasSource && !sourceUsesDashDialogue(source)) {
    text = text.replace(DASH_LED, "");
  }

  // Tidy what the removals left: trailing spaces, then runs of blank lines.
  text = text.replace(/[ \t]+$/gm, "");
  text = text.replace(EXTRA_BLANKS, "\n\n");

  return text.trim();
}

/**
 * Is what remains bad enough to be worth another request?
 *
 * The bar sits deliberately high, because a re-ask costs one of about twenty
 * daily requests and may come back no better. Repair has already run by the time
 * this is asked, so anything counted here is something the rewrites could not
 * touch — which means the model misunderstood the job rather than fumbled a
 * character.
 */
function worthReasking(afterRepair, source = "", opts = {}) {
  const { counts, fabricated } = inspect(afterRepair, source, opts);
  // Structure the repair could not restore.
  if (opts.expectedEntries && counts.entries && counts.entries !== opts.expectedEntries) return true;
  // Repair should have removed these; if they survive, something is off.
  if (counts.rules > 0) return true;
  if (fabricated && counts.dashLed > 2) return true;
  if (counts.pipes > 2) return true;
  return false;
}

/**
 * The same prompt, said more firmly, naming what came back wrong.
 *
 * Quoting the actual complaint matters more than turning up the volume: the
 * first prompt already said "remove all OCR errors" and got 69 pipes back, so
 * repeating it louder is not the fix. Naming the specific artifact is.
 */
function sharpen(basePrompt, complaints = []) {
  if (!complaints.length) return basePrompt;
  return `${basePrompt}

---
IMPORTANT — a previous attempt at this exact batch came back with these problems:
${complaints.map((c) => `  - ${c}`).join("\n")}

Correct them this time. Specifically:
  - Write "I" wherever the OCR produced a bare "|". The character "|" must not appear in your reply.
  - Do NOT insert "---", "***" or any horizontal rule. Entries are separated by ONE BLANK LINE and nothing else.
  - Do NOT add a dash, hyphen or bullet to the start of any line. Reproduce the source's own punctuation; if the source quotes dialogue plainly, so must you.
  - Drop stray single characters left over from the reader's interface.
  - Return every timestamped entry the batch contains, in order, and nothing else.`;
}

module.exports = {
  inspect,
  repair,
  sharpen,
  worthReasking,
  sourceUsesDashDialogue,
  LONE_PIPE,
  RULE_LINE,
  DASH_LED,
};
