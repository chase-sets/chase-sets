import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { tcgplayerYugiohPrintingSynonyms } from "./option-vocabulary";
import { yugiohSingleEdition } from "./yugioh-single-editions";
import singleEditions from "./yugioh-single-editions.json" with { type: "json" };

describe("the only edition a Yu-Gi-Oh! card was printed in", () => {
  it("knows a tin, a structure deck and a reprint that came in one edition", () => {
    expect(yugiohSingleEdition("MP18-EN131")).toBe("first-edition");
    expect(yugiohSingleEdition("SDWA-EN041")).toBe("first-edition");
    expect(yugiohSingleEdition("LEDE-EN000")).toBe("first-edition");
    expect(yugiohSingleEdition("DB2-EN227")).toBe("unlimited");
  });

  it("knows none for a card printed in two editions", () => {
    for (const number of ["CRMS-EN023", "SOFU-EN014", "MRD-041"]) expect(yugiohSingleEdition(number)).toBeNull();
  });

  it("reads the whole number, its regional part and its zeros included", () => {
    expect(yugiohSingleEdition("MRD-EN041")).toBe("unlimited");
    for (const number of ["MRD-041", "MRD-E041", "MRD-EN41", "MRD-EN0041", "mrd-en041", " MRD-EN041"])
      expect(yugiohSingleEdition(number)).toBeNull();
  });

  it("knows none for a number it does not list", () => {
    // A set YGOJSON gives no edition, one it does not have, and a number past the end of a set it does.
    for (const number of ["GFTP-EN001", "SRL-100", "MP18-EN234", "MP18-EN", "025/165", "", "constructor1"])
      expect(yugiohSingleEdition(number)).toBeNull();
  });

  it("reads a long run of digits once", () => {
    expect(yugiohSingleEdition(`${"0".repeat(200_000)}x`)).toBeNull();
  });

  it("keeps the list as the generator wrote it, in the names TCGplayer's editions have here", () => {
    const { printedNumbers, printedNumbersSha256, source } = singleEditions;
    expect(createHash("sha256").update(JSON.stringify(printedNumbers)).digest("hex")).toBe(printedNumbersSha256);
    expect(source).toMatchObject({ license: "MIT", commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    const known = tcgplayerYugiohPrintingSynonyms.map(({ optionKey }) => optionKey as string);
    expect(known).toEqual(expect.arrayContaining(Object.keys(printedNumbers)));
    for (const ranges of Object.values(printedNumbers).flatMap((prefixes) => Object.values(prefixes)))
      expect(ranges).toMatch(/^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/);
  });
});
