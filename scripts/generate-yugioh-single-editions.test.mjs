import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { document, outputUrls, sha256, singleEditions } from "./generate-yugioh-single-editions.mjs";

const cards = (...suffixes) => suffixes.map((suffix) => ({ id: `print-${suffix}`, suffix }));
const set = (prefix, editions, suffixes, { language = "en", contentEditions = editions, cardImages } = {}) => ({
  locales: { one: { language, ...(prefix === null ? {} : { prefix }), editions, cardImages } },
  contents: [{ locales: ["one"], editions: contentEditions, cards: cards(...suffixes) }],
});

test("a print listed in exactly one edition is kept under that edition, as ranges", () => {
  assert.deepEqual(
    singleEditions([
      set("TIN-EN", ["1st"], ["003", "001", "002", "007", "10"]),
      set("DB-EN", ["unlimited"], ["099", "100"]),
      set(null, ["limited"], ["PRO-001"]),
    ]),
    {
      "first-edition": { "TIN-EN": "10,001-003,007" },
      unlimited: { "DB-EN": "099-100" },
      limited: { "PRO-": "001" },
    },
  );
});

test("a print without one clear edition is left out", () => {
  const none = { "first-edition": {}, unlimited: {}, limited: {} };
  for (const [name, sets] of Object.entries({
    "two editions": [set("A-EN", ["1st", "unlimited"], ["001"])],
    "no edition": [set("A-EN", undefined, ["001"])],
    "an empty list": [set("A-EN", [], ["001"])],
    "an edition the list has no name for": [set("A-EN", ["other"], ["001"])],
    "contents that say another edition": [set("A-EN", ["1st"], ["001"], { contentEditions: ["unlimited"] })],
    "a picture of another edition": [
      set("A-EN", ["1st"], ["001"], { cardImages: { unlimited: { "print-001": "a.png" } } }),
    ],
    "another language": [set("A-JP", ["1st"], ["001"], { language: "ja" })],
    "an unfinished number": [set("A-EN", ["1st"], ["0??", "TKN"])],
    "two sets that disagree": [set("A-EN", ["1st"], ["001"]), set("A-EN", ["unlimited"], ["001"])],
    "two sets, one without an edition": [set("A-EN", ["1st"], ["001"]), set("A-EN", undefined, ["001"])],
    "three sets, the last like the first": [
      set("A-EN", ["1st"], ["001"]),
      set("A-EN", ["unlimited"], ["001"]),
      set("A-EN", ["1st"], ["001"]),
    ],
  })) {
    assert.deepEqual(singleEditions(sets), none, name);
  }
});

test("only the numbers two sets share have to agree", () => {
  assert.deepEqual(singleEditions([set("A-EN", ["1st"], ["001", "002"]), set("A-EN", ["limited"], ["002", "003"])]), {
    "first-edition": { "A-EN": "001" },
    unlimited: {},
    limited: { "A-EN": "003" },
  });
});

test("the file says where it came from and carries the licence", () => {
  const source = JSON.stringify({ a: set("A-EN", ["1st"], ["001"]) });
  const made = document(source, { commit: "0".repeat(40), date: "2026-01-01" });
  assert.equal(made.source.sha256, sha256(source));
  const committed = JSON.parse(readFileSync(outputUrls[0], "utf8"));
  assert.deepEqual(Object.keys(committed), Object.keys(made));
  assert.deepEqual(committed.source.notice, made.source.notice);
  assert.match(committed.source.notice.join(" "), /^Copyright 2024 iconmaster Permission is hereby granted/);
  assert.equal(committed.printedNumbersSha256, sha256(JSON.stringify(committed.printedNumbers)));
});

test("the native runner's copy is the contract's file", () => {
  const [contract, copy] = outputUrls.map((url) => readFileSync(url, "utf8"));
  assert.ok(copy === contract, "Run scripts/generate-yugioh-single-editions.mjs, which writes both files.");
});
