import { describe, expect, it } from "vitest";
import {
  decideProductMeasureProfile,
  evolveProductMeasureProfile,
  initialProductMeasureProfileState,
  type ProductMeasureProfileCommand,
  type ProductMeasureProfileEvent,
  type ProductMeasureProfileInput,
} from "./profile";

const shirt: ProductMeasureProfileInput = {
  profileId: "pmp_shirt",
  key: "shirt",
  name: "Shirt",
  matchBlueprintId: "bpr_shirt",
  unitLengthInches: 12,
  unitWidthInches: 10,
  unitHeightInches: 1,
  unitWeightOunces: 6,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-height",
  confidence: "measured",
};
const create = (changes: Partial<ProductMeasureProfileInput> = {}): ProductMeasureProfileCommand => ({
  type: "CreateProductMeasureProfile",
  profile: { ...shirt, ...changes },
});
const revise = (changes: Partial<ProductMeasureProfileInput>): ProductMeasureProfileCommand => ({
  type: "ReviseProductMeasureProfile",
  changes,
});
const archive: ProductMeasureProfileCommand = { type: "ArchiveProductMeasureProfile" };

function after(...commands: ProductMeasureProfileCommand[]) {
  return commands.reduce(
    (state, command) => decideProductMeasureProfile(state, command).reduce(evolveProductMeasureProfile, state),
    initialProductMeasureProfileState,
  );
}

/** The same value with the members of every object in the opposite order. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, member]) => [key, reversed(member)]),
  );
}

describe("Product Measure Profile", () => {
  it("counts a revision for each new size or confidence, and none for a new name or match", () => {
    expect(after(create())).toMatchObject({ status: "active", measureRevision: 1, profile: { precedence: 100 } });
    expect(after(create(), revise({ name: "T-shirt", precedence: 5, matchCategoryIds: ["ctg_tops"] }))).toMatchObject({
      measureRevision: 1,
      profile: { name: "T-shirt", precedence: 5, matchCategoryIds: ["ctg_tops"] },
    });
    expect(after(create(), revise({ unitWeightOunces: 7, confidence: "measured" })).measureRevision).toBe(2);
    expect(after(create(), revise({ confidence: "provider" })).measureRevision).toBe(2);
  });

  it("asks how a new size is known", () => {
    expect(() => after(create(), revise({ unitWeightOunces: 7 }))).toThrow("give the confidence with them");
  });

  it("repeats without a second event", () => {
    const created = after(create());
    expect(decideProductMeasureProfile(created, create())).toEqual([]);
    expect(decideProductMeasureProfile(created, revise({ name: " Shirt " }))).toEqual([]);
    expect(decideProductMeasureProfile(after(create(), archive), archive)).toEqual([]);
  });

  it("reads a stored profile by its values, whatever order storage returns its members in", () => {
    const profile = {
      ...shirt,
      matchSelectedOptions: [
        { dimensionId: "dim_size", optionId: "chc_m" },
        { dimensionId: "dim_fit", optionId: "chc_slim" },
      ],
      matchFieldValues: [{ fieldId: "fld_fabric", value: "wool" }],
    };
    const [created] = decideProductMeasureProfile(initialProductMeasureProfileState, create(profile));
    const stored = evolveProductMeasureProfile(
      initialProductMeasureProfileState,
      reversed(created) as ProductMeasureProfileEvent,
    );

    expect(decideProductMeasureProfile(stored, create(profile))).toEqual([]);
    expect(decideProductMeasureProfile(stored, revise({ name: "Shirt" }))).toEqual([]);
    expect(() => decideProductMeasureProfile(stored, create({ ...profile, name: "Other" }))).toThrow("other values");
    expect(
      decideProductMeasureProfile(
        stored,
        revise({ matchSelectedOptions: [...profile.matchSelectedOptions].reverse() }),
      ),
    ).toHaveLength(1);
  });

  it("refuses an id that is taken, and any change to a profile that is archived or missing", () => {
    expect(() => after(create(), create({ name: "Other" }))).toThrow("already exists with other values");
    expect(() => after(create(), archive, create())).toThrow("already exists with other values");
    expect(() => after(create(), archive, revise({ name: "Other" }))).toThrow("cannot be revised");
    expect(() => after(revise({ name: "Other" }))).toThrow("was not found");
    expect(() => after(archive)).toThrow("was not found");
  });

  it.each<[Partial<ProductMeasureProfileInput>, string]>([
    [{ matchBlueprintId: null }, "matches every Product"],
    [{ key: "Shirt Size" }, "lowercase letters"],
    [{ key: "s".repeat(81) }, "at most 80"],
    [{ name: " " }, "requires a name"],
    [{ precedence: 1.5 }, "whole number"],
    [{ unitHeightInches: 0 }, "height must be more than zero"],
    [{ unitWeightOunces: Number.NaN }, "weight must be more than zero"],
    [{ physicalFlags: ["rigid", "rigid"] }, "must be unique"],
    [{ matchCategoryIds: ["ctg_tops", " ctg_tops"] }, "Categories must be unique"],
    [{ matchFieldValues: [{ fieldId: "fld_form", value: "" }] }, "must not be empty"],
    [
      {
        matchSelectedOptions: [
          { dimensionId: "dim_size", optionId: "chc_s" },
          { dimensionId: "dim_size", optionId: "chc_m" },
        ],
      },
      "one Option per Dimension",
    ],
  ])("refuses %o", (changes, message) => {
    expect(() => after(create(changes))).toThrow(message);
  });
});
