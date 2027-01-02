import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import { ebayCertificate, ebayCondition, ebayConditionKey, identifyingCertificate } from "../domain/condition";

const { form, condition, gradingCompany, grade } = catalogSeedIds.dimensions;
const raw = (optionId: string) => [
  { dimensionId: form.dimensionId, optionId: form.optionIds.raw },
  { dimensionId: condition.dimensionId, optionId },
];
const slab = (company: string, awarded: string) => [
  { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
  { dimensionId: gradingCompany.dimensionId, optionId: company },
  { dimensionId: grade.dimensionId, optionId: awarded },
];

describe("the eBay condition a product is sold in", () => {
  it("does not match a wrapped card as a raw card or a new sealed product", () => {
    expect(ebayCondition([{ dimensionId: form.dimensionId, optionId: form.optionIds.wrapped }], false)).toBeNull();
  });

  it("states raw cards on eBay's four-step card scale", () => {
    const steps = Object.entries(condition.optionIds).map(([name, id]) => [name, ebayCondition(raw(id), false)]);
    const ungraded = (value: string) => ({ condition: "USED_VERY_GOOD", descriptors: [["40001", value]] });
    expect(Object.fromEntries(steps)).toEqual({
      pristine: ungraded("400010"),
      mint: ungraded("400010"),
      nearMint: ungraded("400010"),
      excellent: ungraded("400015"),
      good: ungraded("400016"),
      poor: ungraded("400017"),
      damaged: ungraded("400017"),
    });
  });
  it("states every grader and grade the Catalog offers", () => {
    for (const company of Object.values(gradingCompany.optionIds))
      for (const awarded of Object.values(grade.optionIds))
        expect(ebayCondition(slab(company, awarded), true)).toMatchObject({
          condition: "LIKE_NEW",
          descriptors: [
            ["27501", expect.stringMatching(/^2750\d{2,3}$/u)],
            ["27502", expect.stringMatching(/^2750\d{2,3}$/u)],
          ],
        });
    expect(ebayCondition(slab(gradingCompany.optionIds.psa, grade.optionIds.gemMint10), true)?.descriptors).toEqual([
      ["27501", "275010"],
      ["27502", "275020"],
    ]);
  });
  it("names RCG and BCCG as eBay does, and calls AGS and FCG another company", () => {
    const grader = (company: string) => ebayCondition(slab(company, grade.optionIds.number75), true)?.descriptors;
    expect(grader(gradingCompany.optionIds.rcg)).toEqual([
      ["27501", "2750117"],
      ["27502", "275025"],
    ]);
    expect(grader(gradingCompany.optionIds.bccg)?.[0]).toEqual(["27501", "275011"]);
    for (const company of [gradingCompany.optionIds.ags, gradingCompany.optionIds.fcg])
      expect(grader(company)?.[0]).toEqual(["27501", "2750123"]);
  });
  it("sells a product with nothing to choose as new, and claims nothing it does not know", () => {
    expect(ebayCondition([], false)).toEqual({ condition: "NEW", descriptors: [] });
    expect(ebayCondition(raw("another-scale"), false)).toBeNull();
    expect(ebayCondition(raw(condition.optionIds.nearMint), true)).toBeNull();
    expect(ebayCondition(slab(gradingCompany.optionIds.psa, "another-grade"), true)).toBeNull();
    expect(ebayCondition(slab(gradingCompany.optionIds.psa, grade.optionIds.mint9), false)).toBeNull();
  });
  it("compares the same condition equal whatever order eBay lists its descriptors in", () => {
    const own = ebayCondition(slab(gradingCompany.optionIds.bgs, grade.optionIds.mint95), true)!;
    expect(ebayConditionKey({ ...own, descriptors: [...own.descriptors].reverse() })).toBe(ebayConditionKey(own));
    expect(ebayConditionKey({ condition: "NEW", descriptors: [] })).toBe("NEW");
  });
  it("reads a certificate however it was typed, and never treats a placeholder as one", () => {
    expect(ebayCertificate(" #00 12-ab ")).toBe("0012-AB");
    expect(ebayCertificate("#")).toBeNull();
    expect(ebayCertificate(undefined)).toBeNull();
    expect(identifyingCertificate("0012")).toBe("0012");
    for (const value of [null, "N/A", "000"]) expect(identifyingCertificate(value)).toBeNull();
  });
});
