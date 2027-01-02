#!/usr/bin/env node
/**
 * Writes contracts/tcgplayer-market-observations/yugioh-single-editions.json: the printed numbers of
 * English Yu-Gi-Oh! cards that YGOJSON lists in exactly one edition. It reads a local copy of YGOJSON's
 * `sets.json` (branch `v1/aggregate`) and never the network:
 *
 *   node scripts/generate-yugioh-single-editions.mjs <sets.json> --commit=<sha> --date=<yyyy-mm-dd> [--check]
 *
 * It writes the same file into the native rematch runner, whose images are built without `contracts/`.
 * `--check` writes nothing and fails when either file is not what that copy gives.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The contract's file, then the native runner's copy of it. */
export const outputUrls = [
  "../contracts/tcgplayer-market-observations/yugioh-single-editions.json",
  "../bounded-contexts/inventory/features/channel-sku-links/api/channel-sku-rematch-runner/src/yugioh-single-editions.json",
].map((path) => new URL(path, import.meta.url));
/** YGOJSON's edition names, as the TCGplayer printing keys in option-vocabulary.ts. */
const editionKeys = { "1st": "first-edition", unlimited: "unlimited", limited: "limited" };
/** A printed number that is not a letter-and-digit code ending in digits (`LART-EN0??`) is left out. */
const printedNumber = /^([A-Z0-9-]*?)([0-9]+)$/;

/** YGOJSON's licence, which every copy of its data has to carry. */
const licenseNotice = [
  "Copyright 2024 iconmaster",
  "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the “Software”), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:",
  "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.",
  "THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.",
];

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** The edition of one print, or null when its set does not say exactly one. */
function onlyEdition(locale, content, cardId) {
  const listed = [locale.editions, content.editions].filter((editions) => editions !== undefined);
  if (listed.length === 0 || listed.some((editions) => editions.length !== 1 || editions[0] !== listed[0][0])) {
    return null;
  }
  const pictured = Object.entries(locale.cardImages ?? {}).filter(([, images]) => images[cardId] !== undefined);
  return pictured.every(([edition]) => edition === listed[0][0]) ? (editionKeys[listed[0][0]] ?? null) : null;
}

/** `["001", "002", "003", "007"]` as `"001-003,007"`; numbers of another length are their own ranges. */
function ranges(numbers) {
  const runs = [];
  for (const number of [...numbers].sort((left, right) => left.length - right.length || (left < right ? -1 : 1))) {
    const run = runs.at(-1);
    if (run && run[1].length === number.length && Number(run[1]) + 1 === Number(number)) run[1] = number;
    else runs.push([number, number]);
  }
  return runs.map(([from, to]) => (from === to ? from : `${from}-${to}`)).join(",");
}

/**
 * Printed numbers by edition. A number that any English print of it leaves without one clear edition,
 * or that two prints give different ones, is in no list.
 */
export function singleEditions(sets) {
  const editions = new Map();
  for (const set of sets) {
    for (const content of set.contents ?? []) {
      for (const name of content.locales ?? []) {
        const locale = set.locales?.[name];
        if (locale?.language !== "en") continue;
        for (const card of content.cards ?? []) {
          if (!card.suffix) continue;
          const number = `${locale.prefix ?? ""}${card.suffix}`;
          const edition = onlyEdition(locale, content, card.id);
          editions.set(number, editions.has(number) && editions.get(number) !== edition ? null : edition);
        }
      }
    }
  }
  const byEdition = Object.fromEntries(Object.values(editionKeys).map((edition) => [edition, new Map()]));
  for (const [number, edition] of editions) {
    const parts = printedNumber.exec(number);
    if (!edition || !parts) continue;
    const prefixes = byEdition[edition];
    prefixes.set(parts[1], [...(prefixes.get(parts[1]) ?? []), parts[2]]);
  }
  return Object.fromEntries(
    Object.entries(byEdition).map(([edition, prefixes]) => [
      edition,
      Object.fromEntries(
        [...prefixes].sort(([left], [right]) => (left < right ? -1 : 1)).map(([prefix, own]) => [prefix, ranges(own)]),
      ),
    ]),
  );
}

export function document(source, { commit, date }) {
  const printedNumbers = singleEditions(Object.values(JSON.parse(source)));
  return {
    about:
      "Printed numbers of English Yu-Gi-Oh! cards that YGOJSON lists in exactly one edition. Made by scripts/generate-yugioh-single-editions.mjs; do not edit.",
    source: {
      repository: "https://github.com/iconmaster5326/YGOJSON",
      file: "sets.json",
      commit,
      date,
      sha256: sha256(source),
      license: "MIT",
      notice: licenseNotice,
    },
    printedNumbersSha256: sha256(JSON.stringify(printedNumbers)),
    printedNumbers,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = process.argv.slice(2);
  const named = (name) => options.find((option) => option.startsWith(`--${name}=`))?.slice(name.length + 3);
  const file = options.find((option) => !option.startsWith("--"));
  const [commit, date] = [named("commit"), named("date")];
  if (!file || !/^[0-9a-f]{40}$/.test(commit ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) {
    throw new Error("Usage: <sets.json> --commit=<40 hex digits> --date=<yyyy-mm-dd> [--check]");
  }
  const text = `${JSON.stringify(document(readFileSync(file), { commit, date }), null, 2)}\n`;
  for (const url of outputUrls) {
    if (!options.includes("--check")) writeFileSync(url, text);
    else if (readFileSync(url, "utf8") !== text)
      throw new Error(`${fileURLToPath(url)} is not what this copy of YGOJSON gives.`);
  }
}
