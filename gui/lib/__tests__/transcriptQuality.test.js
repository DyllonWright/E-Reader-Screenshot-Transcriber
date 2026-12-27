// Tests for the transcription quality gate.
//
// The fixtures are the real shapes from `output/2026-09-05.md`, the day that
// prompted this module: a batch that came back with 69 uncorrected pipes, 18
// invented horizontal rules, and 115 dash prefixes the source never contained.
"use strict";

const q = require("../transcriptQuality");

let pass = 0;
let fail = 0;
function ok(label, condition, detail) {
  if (condition) {
    pass++;
    console.log(`  ok   ${label}`);
  } else {
    fail++;
    console.log(`  FAIL ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
  }
}

// Raw OCR as Tesseract really returned it that day: pipes for capital I, plainly
// quoted dialogue, no dash-led line anywhere.
const SOURCE_PLAIN_DIALOGUE = `he chuckled and shook his head. "You are becoming," he said, "a
master of suggestion."

"| am just imitating you," | replied in a similar tone.

Daskalos taught that the mental problems people suffer from
are caused by elementals working within the subconscious.`;

// A book that really does mark its dialogue with dashes. Same module, opposite
// correct answer.
const SOURCE_DASH_DIALOGUE = `The room fell quiet.
- Are you coming with us?
- I cannot, she answered.
- Then we go alone.
- As you wish.
He turned back to the window and said nothing more.`;

console.log("\n== the 2026-09-05 shape: what came back ==");
{
  const bad = `**17:43:38**
| was sitting in my father's backyard. | was to meet Kostas.

---
**17:45:57**
- "Come, Anna," | said and led her into the room.
- "Concentrate on the candle," | whispered.
It was as if she were ¥ watching me.`;

  const out = q.inspect(bad, SOURCE_PLAIN_DIALOGUE, { expectedEntries: 2 });
  ok("counts the bare pipes", out.counts.pipes === 4, out.counts);
  ok("counts the invented rule", out.counts.rules === 1, out.counts);
  ok("counts the dash-led lines", out.counts.dashLed === 2, out.counts);
  ok("counts the stray glyph", out.counts.strays === 1, out.counts);
  ok("counts the entries", out.counts.entries === 2, out.counts);
  ok("calls the dashes fabricated, because the source has none",
    out.fabricated === true, out);
  ok("complains about all four", out.complaints.length === 4, out.complaints);
  ok("names the pipe in words a person can act on",
    out.complaints.some(c => /"\|".*"I"/.test(c)), out.complaints);
}

console.log("\n== repair fixes what needs no judgement ==");
{
  const bad = `**17:43:38**
| was sitting there. | asked her.

---
- "Come, Anna," | said.
It was as if she were ¥ watching.`;

  const fixed = q.repair(bad, SOURCE_PLAIN_DIALOGUE);
  ok("every bare pipe became I", !/(^|\s)\|(\s|$)/.test(fixed), fixed);
  ok("the rule line is gone", !/^-{3,}$/m.test(fixed), fixed);
  ok("the invented dash is gone", !/^-\s+"/m.test(fixed), fixed);
  ok("the stray glyph is gone", !/¥/.test(fixed), fixed);
  ok("the timestamp survived", /\*\*17:43:38\*\*/.test(fixed), fixed);
  ok("the words survived", /was sitting there/.test(fixed), fixed);
  ok("the quote itself survived, only its dash removed",
    /"Come, Anna," I said\./.test(fixed), fixed);
  ok("no run of blank lines left behind", !/\n{3,}/.test(fixed), JSON.stringify(fixed));
}

console.log("\n== a book that really uses dash dialogue keeps its dashes ==");
{
  ok("the source is recognised as dash-marked",
    q.sourceUsesDashDialogue(SOURCE_DASH_DIALOGUE) === true);
  ok("and the plain one is not",
    q.sourceUsesDashDialogue(SOURCE_PLAIN_DIALOGUE) === false);

  const output = `**09:00:00**
- Are you coming with us?
- I cannot, she answered.`;

  const out = q.inspect(output, SOURCE_DASH_DIALOGUE, {});
  ok("dashes here are NOT called fabricated", out.fabricated === false, out);
  ok("and nothing complains about them",
    !out.complaints.some(c => /dash/.test(c)), out.complaints);

  const fixed = q.repair(output, SOURCE_DASH_DIALOGUE);
  ok("repair leaves them alone — this is the book's own voice",
    /^- Are you coming with us\?$/m.test(fixed), fixed);
  ok("both dash lines survive",
    (fixed.match(/^- /gm) || []).length === 2, fixed);
}

{
  const bullets = "• Alpha\n• Bravo\n• Charlie";
  ok("adjacent bullets count as three source lines", q.sourceUsesDashDialogue(bullets));
  ok("repair preserves adjacent bullets from the source", q.repair(bullets, bullets) === bullets);
}

console.log("\n== re-asking is reserved for what repair cannot fix ==");
{
  // Everything here is repairable, so it must NOT cost a request.
  const repairable = `**09:00:00**
| went home.

---
- "Hello," | said.`;
  const repaired = q.repair(repairable, SOURCE_PLAIN_DIALOGUE);
  ok("after repair, nothing is worth a request",
    q.worthReasking(repaired, SOURCE_PLAIN_DIALOGUE, {}) === false, repaired);

  // A dropped entry is structural: no rewrite can invent the missing text.
  const short = `**09:00:00**\nOnly one entry came back.`;
  ok("a missing entry IS worth a request",
    q.worthReasking(short, SOURCE_PLAIN_DIALOGUE, { expectedEntries: 3 }) === true);

  // A clean reply asks for nothing.
  const clean = `**09:00:00**\nI went home and shut the door.`;
  ok("a clean reply costs nothing",
    q.worthReasking(clean, SOURCE_PLAIN_DIALOGUE, { expectedEntries: 1 }) === false);
  ok("and reads as clean", q.inspect(clean, SOURCE_PLAIN_DIALOGUE, {}).complaints.length === 0);
}

console.log("\n== the sharpened prompt names the artifact ==");
{
  const base = "Format this batch.";
  ok("no complaints leaves the prompt alone", q.sharpen(base, []) === base);

  const sharper = q.sharpen(base, ['69 stray "|" where the word is "I"']);
  ok("keeps the original brief", sharper.startsWith(base), sharper.slice(0, 40));
  ok("quotes the actual complaint", /69 stray/.test(sharper), sharper);
  ok("forbids the pipe outright", /must not appear/.test(sharper));
  ok("forbids the invented rules", /horizontal rule/.test(sharper));
  ok("forbids the invented dashes", /Do NOT add a dash/.test(sharper));
}

console.log("\n== repair never damages already-clean prose ==");
{
  // The guard against a fix that costs more than the bug. Ordinary prose with
  // legitimate punctuation must come back byte-identical.
  const clean = `**12:00:00**
She earned 100% of the vote, and the ratio was 3/4 by then. "Well," he said, "that settles it."
The e-mail went to team@example.com before the meeting — twice.

**12:05:00**
A second entry, with an em-dash — and a hyphenated word: well-meaning.`;
  const out = q.repair(clean, SOURCE_PLAIN_DIALOGUE);
  ok("clean prose survives untouched", out === clean.trim(), out);
  ok("the percentage survived", /100%/.test(out));
  ok("the fraction survived", /3\/4/.test(out));
  ok("the address survived", /team@example\.com/.test(out));
  ok("the em-dash survived", /vote|em-dash — and/.test(out));
}

console.log("\n== with NO source, nothing is called fabricated ==");
{
  // The safety bug this guard closes: an empty source used to read as "this book
  // does not use dashes", so a day whose OCR cache had been cleared would have
  // its legitimate dash dialogue stripped \u2014 using the absence of the very
  // evidence needed to prove otherwise. Absence of evidence is not evidence of
  // fabrication.
  const dashOutput = `**09:00:00**
- Are you coming with us?
- I cannot, she answered.`;

  ok("no source means no fabrication claim",
    q.inspect(dashOutput, "", {}).fabricated === false);
  ok("and no complaint about dashes",
    !q.inspect(dashOutput, "", {}).complaints.some(c => /dash/.test(c)));
  ok("repair leaves the dashes alone",
    (q.repair(dashOutput, "").match(/^- /gm) || []).length === 2, q.repair(dashOutput, ""));
  ok("whitespace-only source counts as no source",
    (q.repair(dashOutput, "   \n  ").match(/^- /gm) || []).length === 2);

  // The source-free repairs still run: those never needed a comparison.
  ok("pipes are still fixed without a source",
    q.repair("| went home.", "") === "I went home.");
  ok("invented rules are still removed without a source",
    !/---/.test(q.repair("a\n\n---\n\nb", "")));
}

console.log("\n== junk in never throws ==");
{
  ok("null output", q.repair(null, "") === "" && q.inspect(null, "").complaints.length === 0);
  ok("undefined source", typeof q.repair("**09:00:00**\nhi") === "string");
  ok("empty everything", q.sourceUsesDashDialogue("") === false);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
