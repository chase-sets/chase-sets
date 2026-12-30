import type { DomainEvent } from "@chase-sets/event-core/domain";
import type {
  ProductMeasureConfidence,
  ProductMeasureStackBehavior,
  ProductPhysicalFlag,
} from "@chase-sets/product-measures";
import { assert, assertNever, ensureUniqueBy } from "../../../support/runtime-support/common";

export const productPhysicalFlags = [
  "rigid",
  "bendable",
  "metal",
  "jumbo",
  "irregular",
] as const satisfies readonly ProductPhysicalFlag[];
export const productStackBehaviors = [
  "stackable-thickness",
  "stackable-height",
  "non-stackable",
] as const satisfies readonly ProductMeasureStackBehavior[];

/** A size, and which Products have it: those that match everything the profile names. The lowest precedence wins. */
export type ProductMeasureProfile = Readonly<{
  profileId: string;
  key: string;
  name: string;
  matchBlueprintId: string | null;
  matchCategoryIds: readonly string[];
  matchSelectedOptions: readonly Readonly<{ dimensionId: string; optionId: string }>[];
  matchFieldValues: readonly Readonly<{ fieldId: string; value: string }>[];
  precedence: number;
  unitLengthInches: number;
  unitWidthInches: number;
  unitHeightInches: number;
  unitWeightOunces: number;
  physicalFlags: readonly ProductPhysicalFlag[];
  stackBehavior: ProductMeasureStackBehavior;
  confidence: ProductMeasureConfidence;
}>;

type Defaulted = "matchBlueprintId" | "matchCategoryIds" | "matchSelectedOptions" | "matchFieldValues" | "precedence";
export type ProductMeasureProfileInput = Omit<ProductMeasureProfile, Defaulted> &
  Partial<Pick<ProductMeasureProfile, Defaulted>>;
export type ProductMeasureProfileChanges = Partial<Omit<ProductMeasureProfile, "profileId" | "key">>;

export type ProductMeasureProfileCommand =
  | Readonly<{ type: "CreateProductMeasureProfile"; profile: ProductMeasureProfileInput }>
  | Readonly<{ type: "ReviseProductMeasureProfile"; changes: ProductMeasureProfileChanges }>
  | Readonly<{ type: "ArchiveProductMeasureProfile" }>;

type ProfileFact = Readonly<{ profile: ProductMeasureProfile; measureRevision: number }>;
export type ProductMeasureProfileEvent =
  | DomainEvent<"catalog.product-measure-profile.created", ProfileFact>
  | DomainEvent<"catalog.product-measure-profile.revised", ProfileFact>
  | DomainEvent<"catalog.product-measure-profile.archived", Readonly<{ profileId: string }>>;

export type ProductMeasureProfileState = Readonly<{
  status: "none" | "active" | "archived";
  profile: ProductMeasureProfile | null;
  /** Counts the sizes this profile has had. Orders and Listings name the one they recorded. */
  measureRevision: number;
}>;

export const initialProductMeasureProfileState: ProductMeasureProfileState = {
  status: "none",
  profile: null,
  measureRevision: 0,
};

const measureOf = (profile: ProductMeasureProfile) =>
  JSON.stringify([
    profile.unitLengthInches,
    profile.unitWidthInches,
    profile.unitHeightInches,
    profile.unitWeightOunces,
    profile.physicalFlags,
    profile.stackBehavior,
  ]);

export function decideProductMeasureProfile(
  state: ProductMeasureProfileState,
  command: ProductMeasureProfileCommand,
): readonly ProductMeasureProfileEvent[] {
  switch (command.type) {
    case "CreateProductMeasureProfile": {
      const profile = normalizeProfile(command.profile);
      if (state.profile) {
        assert(
          state.status === "active" && JSON.stringify(state.profile) === JSON.stringify(profile),
          `Product Measure Profile ${profile.profileId} already exists with other values. Revise it, or use a new id.`,
        );
        return [];
      }
      return [{ type: "catalog.product-measure-profile.created", data: { profile, measureRevision: 1 } }];
    }
    case "ReviseProductMeasureProfile": {
      const current = state.profile;
      assert(current !== null, "Product Measure Profile was not found.");
      assert(state.status === "active", "An archived Product Measure Profile cannot be revised.");
      const profile = normalizeProfile({ ...current, ...command.changes });
      if (JSON.stringify(profile) === JSON.stringify(current)) return [];
      const resized = measureOf(profile) !== measureOf(current);
      assert(
        !resized || command.changes.confidence !== undefined,
        "Say how the new size and weight are known: give the confidence with them.",
      );
      const remeasured = resized || profile.confidence !== current.confidence;
      return [
        {
          type: "catalog.product-measure-profile.revised",
          data: { profile, measureRevision: state.measureRevision + (remeasured ? 1 : 0) },
        },
      ];
    }
    case "ArchiveProductMeasureProfile":
      assert(state.profile !== null, "Product Measure Profile was not found.");
      return state.status === "archived"
        ? []
        : [{ type: "catalog.product-measure-profile.archived", data: { profileId: state.profile.profileId } }];
    default:
      return assertNever(command);
  }
}

export function evolveProductMeasureProfile(
  state: ProductMeasureProfileState,
  event: ProductMeasureProfileEvent,
): ProductMeasureProfileState {
  switch (event.type) {
    case "catalog.product-measure-profile.created":
    case "catalog.product-measure-profile.revised":
      return { status: "active", profile: shapeOf(event.data.profile), measureRevision: event.data.measureRevision };
    case "catalog.product-measure-profile.archived":
      return { ...state, status: "archived" };
    default:
      return assertNever(event);
  }
}

/**
 * Always builds the same members in the same order, so that two profiles can be compared as text. Storage returns the
 * members of an event in an order of its own. It checks nothing, so that every stored profile can still be read.
 */
function shapeOf(input: ProductMeasureProfileInput): ProductMeasureProfile {
  return {
    profileId: input.profileId.trim(),
    key: input.key.trim(),
    name: input.name.trim(),
    matchBlueprintId: input.matchBlueprintId?.trim() || null,
    matchCategoryIds: (input.matchCategoryIds ?? []).map((id) => id.trim()),
    matchSelectedOptions: (input.matchSelectedOptions ?? []).map(({ dimensionId, optionId }) => ({
      dimensionId: dimensionId.trim(),
      optionId: optionId.trim(),
    })),
    matchFieldValues: (input.matchFieldValues ?? []).map(({ fieldId, value }) => ({ fieldId: fieldId.trim(), value })),
    precedence: input.precedence ?? 100,
    unitLengthInches: input.unitLengthInches,
    unitWidthInches: input.unitWidthInches,
    unitHeightInches: input.unitHeightInches,
    unitWeightOunces: input.unitWeightOunces,
    physicalFlags: [...input.physicalFlags],
    stackBehavior: input.stackBehavior,
    confidence: input.confidence,
  };
}

export function normalizeProfile(input: ProductMeasureProfileInput): ProductMeasureProfile {
  const profile = shapeOf(input);

  assert(profile.profileId.length > 0, "Product Measure Profile requires an id.");
  // Every measure names the key, so it cannot change and stays short.
  assert(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(profile.key) && profile.key.length <= 80,
    "Product Measure Profile key must be at most 80 lowercase letters, digits and single hyphens.",
  );
  assert(profile.name.length > 0, "Product Measure Profile requires a name.");
  assert(
    Number.isInteger(profile.precedence) && Math.abs(profile.precedence) <= 1_000_000,
    "Product Measure Profile precedence must be a whole number between -1000000 and 1000000.",
  );
  for (const [label, value] of [
    ["length", profile.unitLengthInches],
    ["width", profile.unitWidthInches],
    ["height", profile.unitHeightInches],
    ["weight", profile.unitWeightOunces],
  ] as const) {
    assert(Number.isFinite(value) && value > 0, `Product Measure Profile ${label} must be more than zero.`);
  }
  assert(
    profile.physicalFlags.every((flag) => productPhysicalFlags.includes(flag)),
    `Product Measure Profile physical flags must be among: ${productPhysicalFlags.join(", ")}.`,
  );
  ensureUniqueBy(profile.physicalFlags, (flag) => flag, "Product Measure Profile physical flags must be unique.");
  assert(
    productStackBehaviors.includes(profile.stackBehavior),
    `Product Measure Profile stack behavior must be one of: ${productStackBehaviors.join(", ")}.`,
  );

  const { matchBlueprintId, matchCategoryIds, matchSelectedOptions, matchFieldValues } = profile;
  assert(
    matchBlueprintId !== null || matchCategoryIds.length + matchSelectedOptions.length + matchFieldValues.length > 0,
    "Product Measure Profile must name a Blueprint, Category, Field value or Option. Otherwise it matches every Product.",
  );
  assert(
    matchCategoryIds.every(Boolean) &&
      matchSelectedOptions.every(({ dimensionId, optionId }) => dimensionId && optionId) &&
      matchFieldValues.every(({ fieldId, value }) => fieldId && value),
    "Product Measure Profile matches must not be empty.",
  );
  ensureUniqueBy(matchCategoryIds, (id) => id, "Product Measure Profile Categories must be unique.");
  ensureUniqueBy(
    matchSelectedOptions,
    ({ dimensionId }) => dimensionId,
    "Product Measure Profile can name one Option per Dimension.",
  );
  ensureUniqueBy(matchFieldValues, ({ fieldId }) => fieldId, "Product Measure Profile can name one value per Field.");
  return profile;
}
