#!/usr/bin/env node
//
// Apply the transcription repairs to notes ALREADY on disk.
//
// The pipeline repairs every batch from 2026-09-09 onward, but 51 of the 181
// notes written before that carry the artifacts it now removes: bare `|` where
// the book says `I`, invented `---` rules between entries, stray interface
// glyphs, and dash prefixes the source never had. This is the retrofit, and it
// spends no API calls — every fix here is deterministic (see
// `gui/lib/transcriptQuality.js` for why each one is safe, and which are
// deliberately left alone).
//
//   node scripts/repair-output.js                 # report only, changes nothing
//   node scripts/repair-output.js --write         # repair every affected note
//   node scripts/repair-output.js 2026-09-05 --write
//
// `--write` keeps a `.bak` beside anything it touches, so a bad result is one
// `mv` away from undone.
"use strict";

const fs = require("fs");
const path = require("path");
const quality = require("../gui/lib/transcriptQuality");

const projectRoot = path.join(__dirname, "..");
const outputDir = path.join(projectRoot, "output");
const ocrCacheDir = path.join(projectRoot, ".ocr_cache");

const args = process.argv.slice(2);
const write = args.includes("--write");
const only = args.filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));

/**
 * The OCR text a note was built from, or "" when the cache no longer holds it.
 *
 * Returning "" matters: `transcriptQuality` treats a missing source as "no
 * evidence" and leaves dash-led dialogue alone rather than assuming the model
 * invented it. A cleared cache must never cost a book its punctuation.
 */
function sourceFor(date) {
  if (!fs.existsSync(ocrCacheDir)) return "";
  const stamp = date.replace(/-/g, "");
  return fs.readdirSync(ocrCacheDir)
    .filter((n) => n.includes(stamp))
    .map((n) => {
      try { return JSON.parse(fs.readFileSync(path.join(ocrCacheDir, n), "utf8")).text || ""; }
      catch (err) { return ""; }
    })
    .join("\n");
}

function main() {
  if (!fs.existsSync(outputDir)) {
    console.log("No output/ directory yet — nothing to repair.");
    return;
  }

  const notes = fs.readdirSync(outputDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .filter((f) => only.length === 0 || only.includes(f.replace(".md", "")));

  if (notes.length === 0) {
    console.log(only.length ? `No note found for ${only.join(", ")}.` : "No daily notes found.");
    return;
  }

  let touched = 0;
  let clean = 0;
  const totals = { pipes: 0, rules: 0, strays: 0, dashes: 0 };

  for (const file of notes) {
    const date = file.replace(".md", "");
    const full = path.join(outputDir, file);
    const before = fs.readFileSync(full, "utf8");
    const source = sourceFor(date);
    const seen = quality.inspect(before, source, {});
    const after = quality.repair(before, source);

    if (after === before.trim()) { clean++; continue; }

    const dashes = seen.fabricated ? seen.counts.dashLed : 0;
    totals.pipes += seen.counts.pipes;
    totals.rules += seen.counts.rules;
    totals.strays += seen.counts.strays;
    totals.dashes += dashes;
    touched++;

    const parts = [];
    if (seen.counts.pipes) parts.push(`${seen.counts.pipes} pipe→I`);
    if (seen.counts.rules) parts.push(`${seen.counts.rules} rule`);
    if (seen.counts.strays) parts.push(`${seen.counts.strays} glyph`);
    if (dashes) parts.push(`${dashes} invented dash`);
    if (!source) parts.push("no OCR source cached — dashes left alone");

    console.log(`${write ? "repaired" : "would repair"}  ${date}  ${parts.join(", ")}`);

    if (write) {
      fs.writeFileSync(`${full}.bak`, before, "utf8");
      fs.writeFileSync(full, `${after}\n`, "utf8");
    }
  }

  console.log("");
  console.log(`${touched} note${touched === 1 ? "" : "s"} to repair, ${clean} already clean.`);
  if (touched) {
    console.log(`  ${totals.pipes} bare "|", ${totals.rules} invented rules, ` +
                `${totals.strays} stray glyphs, ${totals.dashes} invented dashes.`);
  }
  if (touched && !write) {
    console.log("");
    console.log("Nothing was changed. Re-run with --write to apply (a .bak is kept beside each file).");
  }
}

main();
