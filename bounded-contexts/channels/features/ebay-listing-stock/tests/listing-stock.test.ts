import { describe, expect, it } from "vitest";
import { catalogSeedIds, gradesAwardedBy } from "@chase-sets/catalog-seed/ids";
import { ebayCondition, ebayConditionKey } from "../../ebay-connection/domain/condition";
import type { EbayLegacyItem, EbayLegacyListing } from "../../ebay-connection/domain/legacy-listings";
import { judgeStockListings, parseStockCommand, slabIdentity, slabOptions } from "../domain/listing-stock";

const { form, gradingCompany, grade } = catalogSeedIds.dimensions;
const scope = { bindingId: "seller", setupGeneration: 2 };
const slab = (company: keyof typeof gradingCompany.optionIds, value: keyof typeof grade.optionIds) =>
  ebayConditionKey(ebayCondition(slabOptions(gradingCompany.optionIds[company], grade.optionIds[value]), true)!);
const item: EbayLegacyItem = {
  variation: null,
  product: null,
  quantity: 1,
  priceUsd: "120.00",
  condition: slab("psa", "mint9"),
  certificate: "12345678",
  graded: "complete",
};
const listing = (
  change: Partial<EbayLegacyListing> = {},
  itemChange: Partial<EbayLegacyItem> = {},
): EbayLegacyListing => ({
  listingId: "110123456789",
  title: "Dragonite PSA 9",
  format: "FIXED_PRICE",
  marketplace: "EBAY_US",
  onHold: false,
  lotSize: null,
  items: [{ ...item, ...itemChange }],
  ...change,
});
const judge = (listings: readonly EbayLegacyListing[], single = listings.map(({ listingId }) => listingId)) =>
  judgeStockListings(scope, listings, new Set(single));

describe("which eBay listings can become inventory", () => {
  it("takes a listing of one slab with what eBay says about it", () => {
    const list = judge([listing()]);
    expect(list.skipped).toEqual([]);
    expect(list.choices).toEqual([
      {
        key: expect.stringMatching(/^[a-f0-9]{64}$/u),
        listingId: "110123456789",
        title: "Dragonite PSA 9",
        priceUsd: "120.00",
        certificate: "12345678",
        companyId: gradingCompany.optionIds.psa,
        company: "PSA",
        grades: [{ optionId: grade.optionIds.mint9, label: "Mint 9" }],
      },
    ]);
  });

  it("asks which 10 it is, because eBay has one word for both", () => {
    const [choice] = judge([listing({}, { condition: slab("bgs", "gemMint10") })]).choices;
    expect(choice).toMatchObject({
      company: "BGS",
      grades: [
        { optionId: grade.optionIds.gemMint10, label: "Gem Mint 10" },
        { optionId: grade.optionIds.pristine10, label: "Pristine 10" },
      ],
    });
  });

  it("knows every grading company and the grades it awards", () => {
    for (const company of Object.keys(gradingCompany.optionIds) as (keyof typeof gradingCompany.optionIds)[]) {
      const awarded = gradesAwardedBy(gradingCompany.optionIds[company])!;
      for (const value of Object.keys(grade.optionIds) as (keyof typeof grade.optionIds)[]) {
        if (!awarded.has(grade.optionIds[value])) continue;
        const title = `Dragonite ${company.toUpperCase()}`;
        const [choice] = judge([listing({ title }, { condition: slab(company, value) })]).choices;
        expect(choice).toMatchObject({ companyId: gradingCompany.optionIds[company] });
        expect(choice!.grades.map(({ optionId }) => optionId)).toContain(grade.optionIds[value]);
        expect(choice!.grades.every(({ optionId }) => awarded.has(optionId))).toBe(true);
      }
    }
  });

  it("keeps BCCG apart from BGS, and gives its grades no words of another scale", () => {
    const [bccg] = judge([listing({}, { condition: slab("bccg", "number9") })]).choices;
    expect(bccg).toMatchObject({
      companyId: gradingCompany.optionIds.bccg,
      company: "BCCG",
      grades: [{ optionId: grade.optionIds.number9, label: "9" }],
    });
    const [bgs] = judge([listing({}, { condition: slab("bgs", "mint9") })]).choices;
    expect(bgs).toMatchObject({ company: "BGS", grades: [{ label: "Mint 9" }] });
  });

  it("asks which of RCG's two 10s it is", () => {
    const [choice] = judge([listing({}, { condition: slab("rcg", "number10") })]).choices;
    expect(choice).toMatchObject({ company: "RCG", grades: [{ label: "10" }, { label: "Crown Jewel 10" }] });
  });

  // eBay files these companies under "Other".
  const other = { condition: slab("ags", "number9") };
  it.each([
    ["Dragonite AGS 9", "AGS"],
    ["Dragonite ags9 holo", "AGS"],
    ["Dragonite Forensic Card Grading 9", "FCG"],
    ["FCG-9 Dragonite", "FCG"],
  ])("takes the company eBay has no name for from the title %s", (title, company) => {
    expect(judge([listing({ title }, other)]).choices).toMatchObject([{ company, grades: [{ label: "9" }] }]);
  });
  it.each([["Dragonite 9"], ["Dragonite bags 9"], ["Dragonite AGS FCG 9"], ["Dragonite AGSX 9"], [null]])(
    "adds nothing when the title %s doesn't say which company it is",
    (title) => {
      expect(judge([listing({ title }, other)])).toMatchObject({ choices: [], skipped: [{ reason: "grading" }] });
    },
  );
  it("tells two companies' slabs with one number apart by their titles", () => {
    const titled = (listingId: string, title: string) => listing({ listingId, title }, other);
    const list = judge([titled("1", "AGS 9"), titled("2", "FCG 9"), titled("3", "FCG 9 again")]);
    expect(list.choices.map(({ listingId }) => listingId)).toEqual(["1"]);
    expect(list.skipped).toMatchObject([{ reason: "duplicate", count: 2 }]);
    // One whose title names no company could be any of them.
    expect(judge([titled("1", "AGS 9"), titled("2", "Dragonite 9")])).toMatchObject({
      choices: [],
      skipped: [{ reason: "duplicate" }, { reason: "grading" }],
    });
  });

  it.each([
    ["an auction", "format", listing({ format: "AUCTION" })],
    ["another eBay site", "marketplace", listing({ marketplace: "EBAY_GB" })],
    ["a listing on hold", "on-hold", listing({ onHold: true })],
    ["several items", "variations", listing({ items: [item, item] })],
    ["a lot", "lot", listing({ lotSize: 3 })],
    ["a raw card", "not-a-slab", listing({}, { graded: "none", certificate: null, condition: "USED_VERY_GOOD" })],
    ["a slab without a certificate", "not-a-slab", listing({}, { graded: "partial", certificate: null })],
    ["a certificate that names nothing", "not-a-slab", listing({}, { certificate: "N/A" })],
    ["a grade the catalog doesn't have", "grading", listing({}, { condition: '["LIKE_NEW",["27501","1"]]' })],
    ["a sold-out listing", "quantity", listing({}, { quantity: 0 })],
    ["an unknown quantity", "quantity", listing({}, { quantity: null })],
    ["two of one certificate", "quantity", listing({}, { quantity: 2 })],
    ["a price that isn't in dollars", "price", listing({}, { priceUsd: null })],
    ["a price of nothing", "price", listing({}, { priceUsd: "0.00" })],
  ])("leaves out %s", (_, reason, left) => {
    expect(judge([left])).toMatchObject({
      choices: [],
      skipped: [{ reason, count: 1, titles: ["Dragonite PSA 9"] }],
    });
  });

  it("leaves out a listing eBay calls a variation, also with one item", () => {
    expect(judge([listing()], [])).toMatchObject({ choices: [], skipped: [{ reason: "variations" }] });
  });

  it("leaves out both listings of one certificate, and keeps the same number from another company", () => {
    const other = { condition: slab("cgc", "mint9") };
    const list = judge([listing({ listingId: "1" }), listing({ listingId: "2" }), listing({ listingId: "3" }, other)]);
    expect(list.choices.map(({ listingId }) => listingId)).toEqual(["3"]);
    expect(list.skipped).toEqual([{ reason: "duplicate", count: 2, titles: ["Dragonite PSA 9", "Dragonite PSA 9"] }]);
  });

  it("counts a listing that can't be added against its certificate too", () => {
    const list = judge([listing({ listingId: "1" }), listing({ listingId: "2", format: "AUCTION" })]);
    expect(list.choices).toEqual([]);
    expect(list.skipped.map(({ reason }) => reason).sort()).toEqual(["duplicate", "format"]);
  });

  it("names another listing as soon as anything about it changes", () => {
    const [before] = judge([listing()]).choices;
    const [after] = judge([listing({}, { priceUsd: "121.00" })]).choices;
    expect(after!.key).not.toBe(before!.key);
  });

  it("compares certificates however each side writes them", () => {
    expect(slabIdentity("psa", "#1234 5678")).toBe(slabIdentity("PSA ", "12345678"));
    expect(slabIdentity("CGC", "12345678")).not.toBe(slabIdentity("PSA", "12345678"));
  });

  it("states the form, company and grade of the item", () => {
    expect(slabOptions("company", "grade")).toEqual([
      { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
      { dimensionId: gradingCompany.dimensionId, optionId: "company" },
      { dimensionId: grade.dimensionId, optionId: "grade" },
    ]);
  });
});

describe("what a seller can ask for", () => {
  const key = "a".repeat(64);
  const pick = { key, catalogItemId: "ci_card", gradeId: "opt_grade" };
  const add = { intent: "add", proof: key, storageLocationId: "storage-1", listings: [pick] };
  const picks = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ ...pick, key: index.toString(16).padStart(64, "0") }));
  it("reads a list, adds up to 25 listings and goes on with the rest", () => {
    expect(parseStockCommand({ intent: "read" })).toEqual({ intent: "read" });
    expect(parseStockCommand({ intent: "finish" })).toEqual({ intent: "finish" });
    expect(parseStockCommand(add)).toEqual({ ...add, photos: false });
    for (const photos of [true, false]) expect(parseStockCommand({ ...add, photos })).toEqual({ ...add, photos });
    expect(parseStockCommand({ ...add, listings: picks(25) })).toMatchObject({ intent: "add" });
  });
  it.each([
    [null],
    [[]],
    [{ intent: "publish" }],
    [{ intent: "read", proof: key }],
    [{ ...add, proof: "short" }],
    [{ ...add, storageLocationId: "" }],
    [{ ...add, listings: [] }],
    [{ ...add, listings: picks(26) }],
    [{ ...add, listings: [pick, pick] }],
    [{ ...add, listings: [{ ...pick, catalogItemId: "" }] }],
    [{ ...add, listings: [{ ...pick, priceUsd: "1.00" }] }],
    [{ ...add, extra: true }],
    [{ ...add, photos: "true" }],
  ])("refuses %j", (value) => {
    expect(() => parseStockCommand(value)).toThrow(expect.objectContaining({ code: "invalid-selection" }));
  });
});
