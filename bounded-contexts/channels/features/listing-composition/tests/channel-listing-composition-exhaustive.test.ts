import { describe, expect, it, vi } from "vitest";
import { MONEY_AMOUNT_MAX } from "@chase-sets/primitives/money";
import {
  assertChannelCompositionProfile,
  buildChannelCategorySourceKeys,
  buildChannelConditionSourceKeys,
  buildChannelGradedAttributeSourceEntries,
  channelCompositionProfileRegistry,
  createChannelCompositionProfileRegistry,
} from "../domain/canonical";
import { composeChannelListingPublication } from "../domain/compose";
import {
  channelCompositionProgrammingErrors,
  channelPublicationBlockingReasons,
  channelPublicationListingBlockingReasons,
  type ChannelCompositionProfile,
  type ChannelListingCompositionInput,
  type ChannelListingCompositionResult,
  type ChannelPublicationBlockingReason,
} from "../domain/contracts";
import { parseChannelListingCompositionInput } from "../domain/parse";
import { tcgplayerCompositionProfiles } from "../../tcgplayer-csv/domain/profile";
import { listingInput, publishedLink, syntheticProfile } from "./test-support";

type Mutable<T> = T extends readonly (infer Item)[]
  ? Mutable<Item>[]
  : T extends object
    ? { -readonly [Key in keyof T]: Mutable<T[Key]> }
    : T;

type BlockedCompositionResult = Extract<ChannelListingCompositionResult, { kind: "blocked" }>;
type DelistCompositionResult = Extract<ChannelListingCompositionResult, { intent: "delist" }>;

// @ts-expect-error A blocked result cannot leak a provider-ready draft.
const blockedWithDraft: BlockedCompositionResult = { kind: "blocked", reasons: [], draft: null };
const delistWithDraft: DelistCompositionResult = {
  kind: "publishable",
  intent: "delist",
  delist: {
    channelListingId: "channel-listing",
    listingRevision: 1,
    lastPublishedPrice: { amountMinor: 1, currency: "USD" },
    lastPublishedQuantity: 1,
    delistReasons: ["listing-not-active"],
  },
  desiredStateHash: "hash",
  // @ts-expect-error A delist directive carries the last pushed values, never a new draft.
  draft: null,
};

void blockedWithDraft;
void delistWithDraft;

describe("channel-listing-composition-input-parse", () => {
  it.each([0, 1_001, 1.5, -1, "1", undefined])(
    "rejects every programming error before the composer can run: low-stock withhold %s",
    (lowStockWithholdUnits) => {
      const candidate = mutateInput((input) => {
        if (input.settings.kind !== "configured") throw new Error("Expected settings.");
        Object.assign(input.settings.settings, { lowStockWithholdUnits });
      });
      expect(parseChannelListingCompositionInput(candidate)).toEqual({
        kind: "invalid",
        programmingError: "bound-violation",
      });
    },
  );

  it.each([0, 101, 1.5, -10, "10", undefined])(
    "rejects every programming error before the composer can run: price increase %s",
    (priceIncreasePercent) => {
      const candidate = mutateInput((input) => {
        if (input.settings.kind !== "configured") throw new Error("Expected settings.");
        Object.assign(input.settings.settings, { priceIncreasePercent });
      });
      expect(parseChannelListingCompositionInput(candidate)).toEqual({
        kind: "invalid",
        programmingError: "bound-violation",
      });
    },
  );

  it("rejects every programming error before the composer can run: closed quantity variants", () => {
    for (const publishableQuantity of [{ kind: "unknown" }, { kind: "low-stock-withheld", value: 0 }]) {
      const candidate = mutateInput((input) => {
        if (input.listing.kind !== "present") throw new Error("Expected listing.");
        Object.assign(input.listing.offer, { publishableQuantity });
      });
      expect(parseChannelListingCompositionInput(candidate).kind).toBe("invalid");
    }
  });

  it("low-stock withhold blocks new publication and delists published links without calling stocked items sold-out", () => {
    const base = listingInput();
    if (base.listing.kind !== "present") throw new Error("Expected listing.");
    const withheld = {
      ...base,
      listing: {
        ...base.listing,
        offer: { ...base.listing.offer, publishableQuantity: { kind: "low-stock-withheld" as const } },
      },
    };
    expect(parseChannelListingCompositionInput(withheld).kind).toBe("valid");
    expect(composeChannelListingPublication(withheld)).toEqual({ kind: "blocked", reasons: ["low-stock-withheld"] });
    expect(
      composeChannelListingPublication({ ...withheld, link: { kind: "existing", state: publishedLink() } }),
    ).toMatchObject({ kind: "publishable", intent: "delist", delist: { delistReasons: ["low-stock-withheld"] } });
    expect(composeChannelListingPublication(base)).toMatchObject({ kind: "publishable", intent: "publish" });
    expect(
      composeChannelListingPublication({
        ...base,
        link: { kind: "existing", state: publishedLink({ publishState: "delisted" }) },
      }),
    ).toMatchObject({ kind: "publishable", intent: "update" });
  });

  it.each([0, 1_001, 1.5, -1, "2", undefined])(
    "rejects every programming error before the composer can run: publish quantity cap %s",
    (publishQuantityCap) => {
      const candidate = mutateInput((input) => {
        if (input.settings.kind !== "configured") throw new Error("expected configured settings");
        Object.assign(input.settings.settings, { publishQuantityCap });
      });
      expect(parseChannelListingCompositionInput(candidate)).toEqual({
        kind: "invalid",
        programmingError: "bound-violation",
      });
    },
  );

  it("rejects every programming error before the composer can run: unknown settings sibling", () => {
    const candidate = mutateInput((input) => {
      if (input.settings.kind !== "configured") throw new Error("expected configured settings");
      Object.assign(input.settings.settings, { unknown: true });
    });
    expect(parseChannelListingCompositionInput(candidate)).toEqual({
      kind: "invalid",
      programmingError: "unknown-key",
    });
  });

  it.each([null, 1, 2, 1_000])(
    "accepts publish quantity cap %s without inventing a sold-out reason",
    (publishQuantityCap) => {
      const candidate = mutateInput((input) => {
        if (input.settings.kind !== "configured") throw new Error("expected configured settings");
        input.settings.settings.publishQuantityCap = publishQuantityCap;
      });
      expect(parseChannelListingCompositionInput(candidate).kind).toBe("valid");
      expect(composeChannelListingPublication(candidate)).toMatchObject({ kind: "publishable", intent: "publish" });
    },
  );

  it("rejects every programming error before the composer can run", () => {
    const candidates: readonly unknown[] = [
      mutateInput((input) => {
        if (input.profile.kind !== "registered") throw new Error("expected registered profile");
        input.profile.profile.identity.providerKey = "other-provider";
      }),
      mutateInput((input) => {
        input.link = { kind: "existing", state: mutable(publishedLink({ connectionId: "other-connection" })) };
      }),
      mutateInput((input) => {
        input.mappings.push(structuredClone(input.mappings[0]!));
      }),
      Object.assign(
        mutateInput(() => undefined),
        { unexpected: true },
      ),
      mutateInput((input) => {
        if (input.listing.kind !== "present") throw new Error("expected listing facts");
        input.listing.listingRevision = Number.MAX_SAFE_INTEGER + 1;
      }),
    ];
    const guardedComposer = vi.fn(composeChannelListingPublication);
    const observed = candidates.map((candidate) => {
      const parsed = parseChannelListingCompositionInput(candidate);
      if (parsed.kind === "valid") guardedComposer(parsed.input);
      return parsed.kind === "invalid" ? parsed.programmingError : null;
    });
    expect(observed).toEqual(channelCompositionProgrammingErrors);
    expect(guardedComposer).not.toHaveBeenCalled();
    expect(channelPublicationBlockingReasons).not.toEqual(
      expect.arrayContaining([...channelCompositionProgrammingErrors]),
    );
  });

  it("rejects family collapse, nested unknown keys, date-only instants and out-of-range numbers", () => {
    const familyCollapse = mutateInput((input) => {
      input.providerProductReference = null as never;
    });
    const nestedUnknown = mutateInput((input) => {
      Object.assign(input.connection.publicationScopeState, { unexpected: true });
    });
    const dateOnly = mutateInput((input) => {
      if (input.profile.kind !== "registered") throw new Error("expected registered profile");
      input.profile.profile.derivation.capturedAt = "2026-09-08";
    });
    const outOfRange = mutateInput((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.offer.publishableQuantity = { kind: "resolved", value: -1 };
    });
    expect(parseChannelListingCompositionInput(familyCollapse)).toEqual({
      kind: "invalid",
      programmingError: "bound-violation",
    });
    expect(parseChannelListingCompositionInput(nestedUnknown)).toEqual({
      kind: "invalid",
      programmingError: "unknown-key",
    });
    expect(parseChannelListingCompositionInput(dateOnly)).toEqual({
      kind: "invalid",
      programmingError: "bound-violation",
    });
    expect(parseChannelListingCompositionInput(outOfRange)).toEqual({
      kind: "invalid",
      programmingError: "bound-violation",
    });
  });
});

describe("channel-composition-profile-registry", () => {
  it("is production-empty in both environments and isolates one synthetic registration", () => {
    expect(channelCompositionProfileRegistry.list()).toEqual([]);
    expect(
      channelCompositionProfileRegistry.get({ providerKey: "synthetic-provider", environment: "sandbox" }),
    ).toBeNull();
    expect(
      channelCompositionProfileRegistry.get({ providerKey: "synthetic-provider", environment: "production" }),
    ).toBeNull();
    const registry = createChannelCompositionProfileRegistry([syntheticProfile]);
    expect(registry.list()).toEqual([syntheticProfile.identity]);
    expect(registry.get(syntheticProfile.identity)).toEqual(syntheticProfile);
    expect(registry.get({ ...syntheticProfile.identity, environment: "production" })).toBeNull();
  });

  it("rejects every ruled invalid profile arm and an enable-all/default-shaped object", () => {
    const invalidProfiles: readonly unknown[] = [
      omitProfileMember("derivation"),
      mutateProfile((profile) => {
        delete (profile.title as Partial<typeof profile.title>).mode;
      }),
      mutateProfile((profile) => {
        profile.description.mode = "invented" as never;
      }),
      mutateProfile((profile) => {
        profile.conditionDimensionId = null;
      }),
      mutateProfile((profile) => {
        profile.category.mode = "snapshot-preserved";
        delete (profile.category as Partial<typeof profile.category>).snapshotField;
      }),
      mutateProfile((profile) => {
        profile.snapshotPreservedPlaceholder = "provider-default";
      }),
      { identity: syntheticProfile.identity, enableAll: true },
    ];
    for (const profile of invalidProfiles) expect(() => assertChannelCompositionProfile(profile)).toThrow();
  });
});

describe("channel-composition-dimension-modes", () => {
  it("never touches mappings when every mapped dimension is snapshot-preserved", () => {
    const input = mutateInput((candidate) => {
      if (candidate.profile.kind !== "registered") throw new Error("expected profile");
      candidate.profile.profile.category = {
        mode: "snapshot-preserved",
        maxKeyLength: 100,
        snapshotField: "category",
      };
      candidate.profile.profile.condition = {
        mode: "snapshot-preserved",
        maxKeyLength: 100,
        snapshotField: "condition",
      };
      candidate.profile.profile.attributes = {
        mode: "snapshot-preserved",
        maxCount: 20,
        maxKeyLength: 100,
        maxValueLength: 500,
        snapshotField: "attributes",
      };
      candidate.mappings = new Proxy([], {
        get() {
          throw new Error("snapshot-preserved mapping access");
        },
      });
    });
    expect(() => composeChannelListingPublication(input)).not.toThrow();
    expectPublishable(composeChannelListingPublication(input), {
      categoryKey: syntheticProfile.snapshotPreservedPlaceholder,
      conditionKey: syntheticProfile.snapshotPreservedPlaceholder,
      attributes: [],
    });
  });

  it.each(["proposed", "rejected", "revoked"] as const)("fails closed for a %s mapping", (reviewStatus) => {
    expectReason(
      composeWith((input) => {
        const mapping = input.mappings.find((candidate) => candidate.dimension === "category");
        if (!mapping) throw new Error("expected category mapping");
        mapping.reviewStatus = reviewStatus;
      }),
      "category-unmapped",
    );
  });

  it.each(["accepted", "auto-accepted"] as const)("publishes through a %s mapping", (reviewStatus) => {
    expectPublishable(
      composeWith((input) => {
        const mapping = input.mappings.find((candidate) => candidate.dimension === "category");
        if (!mapping) throw new Error("expected category mapping");
        mapping.reviewStatus = reviewStatus;
      }),
    );
  });
});

describe("channel-listing-source-key-derivation", () => {
  it("exhausts selected/graded condition arms, category absence, and nullable graded members", () => {
    const graded = {
      gradingCompany: "PSA",
      grade: "10",
      certificationNumber: null,
      population: null,
      conditionDescriptors: [],
    };
    expect(buildChannelConditionSourceKeys([], graded, "condition")).toEqual(["graded-condition:PSA|10"]);
    expect(
      buildChannelConditionSourceKeys([{ dimensionId: "condition", optionId: "near-mint" }], null, "condition"),
    ).toEqual(["selected-option:condition:near-mint"]);
    expect(
      buildChannelConditionSourceKeys([{ dimensionId: "condition", optionId: "near-mint" }], graded, "condition"),
    ).toHaveLength(2);
    expect(buildChannelConditionSourceKeys([], null, "condition")).toEqual([]);
    expect(buildChannelCategorySourceKeys([])).toEqual([]);
    expect(buildChannelGradedAttributeSourceEntries(graded).map((entry) => entry.sourceKey)).toEqual([
      "graded:grading-company",
      "graded:grade",
    ]);
    expect(
      buildChannelGradedAttributeSourceEntries({
        ...graded,
        certificationNumber: "cert",
        population: {
          populationAtGrade: 2,
          populationHigher: 1,
          source: "population-source",
          asOf: "2026-09-08",
        },
        conditionDescriptors: ["first", "second"],
      }).map((entry) => entry.sourceKey),
    ).toEqual([
      "graded:grading-company",
      "graded:grade",
      "graded:certification-number",
      "graded:population-at-grade",
      "graded:population-higher",
      "graded:population-source",
      "graded:population-as-of",
      "graded:condition-descriptor:0",
      "graded:condition-descriptor:1",
    ]);
  });
});

describe("channel-listing-composition-draft-fields", () => {
  it("accepts each scalar field at its declared bound and rejects the next scalar", () => {
    expectPublishable(
      composeWith((input) => {
        const { listing, profile } = presentRegistered(input);
        profile.title.maxLength = 3;
        listing.identity.itemTitle = { kind: "present", value: "😀ab" };
      }),
      { title: "😀ab" },
    );
    expectReason(
      composeWith((input) => {
        const { listing, profile } = presentRegistered(input);
        profile.title.maxLength = 3;
        listing.identity.itemTitle = { kind: "present", value: "😀abc" };
      }),
      "title-too-long",
    );

    expectPublishable(
      composeWith((input) => {
        const { listing, profile } = presentRegistered(input);
        profile.description.maxLength = 3;
        listing.identity.productSummary = { kind: "present", value: "😀ab" };
      }),
      { description: "😀ab" },
    );
    expectReason(
      composeWith((input) => {
        const { listing, profile } = presentRegistered(input);
        profile.description.maxLength = 3;
        listing.identity.productSummary = { kind: "present", value: "😀abc" };
      }),
      "description-too-long",
    );

    for (const [dimension, reason] of [
      ["category", "category-key-out-of-bounds"],
      ["condition", "condition-key-out-of-bounds"],
    ] as const) {
      expectPublishable(
        composeWith((input) => {
          const { profile } = presentRegistered(input);
          profile[dimension].maxKeyLength = dimension === "category" ? 13 : 9;
        }),
      );
      expectReason(
        composeWith((input) => {
          const { profile } = presentRegistered(input);
          profile[dimension].maxKeyLength = dimension === "category" ? 12 : 8;
        }),
        reason,
      );
    }

    expectPublishable(
      composeWith((input) => {
        const { listing, profile } = presentRegistered(input);
        profile.quantity.max = 3;
        listing.offer.publishableQuantity = { kind: "resolved", value: 3 };
      }),
      { quantity: 3 },
    );
    expectReason(
      composeWith((input) => {
        const { listing, profile } = presentRegistered(input);
        profile.quantity.max = 3;
        listing.offer.publishableQuantity = { kind: "resolved", value: 4 };
      }),
      "quantity-out-of-range",
    );
    expectPublishable(
      composeWith((input) => {
        const { listing, profile } = presentRegistered(input);
        listing.offer.price = { kind: "present", amount: MONEY_AMOUNT_MAX, currencyCode: "USD" };
        profile.price.maxAmountMinor = 999_999_999_999;
      }),
      { price: { amountMinor: 999_999_999_999, currency: "USD" } },
    );
    expectReason(
      composeWith((input) => {
        const { profile } = presentRegistered(input);
        profile.price.maxAmountMinor = 1_999;
      }),
      "price-out-of-range",
    );
  });

  it("accepts attribute count/key/value bounds and preserves derived order, case and spelling", () => {
    const exact = composeWith((input) =>
      configureMappedAttributes(input, { maxCount: 2, maxKeyLength: 5, maxValueLength: 3 }),
    );
    expectPublishable(exact, {
      attributes: [
        { key: "Z-Key", value: "PSA" },
        { key: "a-key", value: "10" },
      ],
    });
    for (const [mutate, reason] of [
      [
        (input: Mutable<ChannelListingCompositionInput>) =>
          configureMappedAttributes(input, { maxCount: 1, maxKeyLength: 5, maxValueLength: 3 }),
        "attribute-limit-exceeded",
      ],
      [
        (input: Mutable<ChannelListingCompositionInput>) =>
          configureMappedAttributes(input, { maxCount: 2, maxKeyLength: 4, maxValueLength: 3 }),
        "attribute-limit-exceeded",
      ],
      [
        (input: Mutable<ChannelListingCompositionInput>) =>
          configureMappedAttributes(input, { maxCount: 2, maxKeyLength: 5, maxValueLength: 2 }),
        "attribute-limit-exceeded",
      ],
    ] as const) {
      expectReason(composeWith(mutate), reason);
    }
  });
});

describe("channel-listing-blocking-reason-matrix", () => {
  it("produces every declared reason in isolation from a parsed-valid input", () => {
    const cases = reasonCases();
    expect(Object.keys(cases)).toEqual(channelPublicationBlockingReasons);
    for (const reason of channelPublicationBlockingReasons) {
      const input = cases[reason]();
      expect(parseChannelListingCompositionInput(input), reason).toMatchObject({ kind: "valid" });
      expect(composeChannelListingPublication(input), reason).toEqual({ kind: "blocked", reasons: [reason] });
    }
  });
});

const chaseSetsOnlyPauses = ["channel-inbound-dark", "photos-missing"] as const;
describe.each(chaseSetsOnlyPauses)("clamp-paused-listing-composes-seller-intent: %s", (clampPauseReason) => {
  const retainedPauseReasons = [
    "seller",
    "policy-input-missing",
    null,
    "",
    "channel-inbound-dark ",
    "Channel-Inbound-Dark",
    "photos-missing ",
    "channel-inbound",
    "future-pause-reason",
  ] as const;
  const completePublishedLink = publishedLink();
  const incompletePublishedLinks = [
    publishedLink({ externalListingId: null }),
    publishedLink({ publishState: "delisted" }),
    publishedLink({ lastPushedPriceAmountMinor: null }),
    publishedLink({ lastPushedPriceCurrency: null }),
    publishedLink({ lastPushedQuantity: null }),
  ];

  it("allows every category without a list, and none with an empty one", () => {
    const compose = (categoryAllowlist: string[] | null, categoryIds?: string[]) => {
      const parsed = parseChannelListingCompositionInput(
        mutateInput((input) => {
          if (input.settings.kind !== "configured") throw new Error("expected settings");
          input.settings.settings.categoryAllowlist = categoryAllowlist;
          if (categoryIds && input.listing.kind === "present") input.listing.identity.categoryIds = categoryIds;
        }),
      );
      if (parsed.kind !== "valid") throw new Error(parsed.programmingError);
      return composeChannelListingPublication(parsed.input);
    };
    expect(compose(null)).toMatchObject({ kind: "publishable", intent: "publish" });
    expect(compose([])).toEqual({ kind: "blocked", reasons: ["category-not-allowed"] });
    expect(compose([], [])).toMatchObject({
      kind: "blocked",
      reasons: expect.arrayContaining(["category-not-allowed"]),
    });
  });

  it("accepts any bounded pause reason text and rejects a missing, non-text or unbounded one", () => {
    for (const pauseReason of [null, clampPauseReason, ...retainedPauseReasons, "x".repeat(128)]) {
      expect(parseChannelListingCompositionInput(withListing({ pauseReason })), String(pauseReason)).toMatchObject({
        kind: "valid",
      });
    }
    for (const pauseReason of [1, {}, ["channel-inbound-dark"], "x".repeat(129)]) {
      expect(parseChannelListingCompositionInput(withListing({ pauseReason }))).toEqual({
        kind: "invalid",
        programmingError: "bound-violation",
      });
    }
    const missing = mutable(listingInput()) as unknown as { listing: Record<string, unknown> };
    delete missing.listing.pauseReason;
    expect(parseChannelListingCompositionInput(missing)).toEqual({
      kind: "invalid",
      programmingError: "bound-violation",
    });
    expect(
      parseChannelListingCompositionInput({
        ...listingInput(),
        listing: { kind: "facts-unavailable", listingId: "listing-synthetic", pauseReason: clampPauseReason },
      }),
    ).toEqual({ kind: "invalid", programmingError: "unknown-key" });
  });

  it("composes publish/update from the seller's current price and publishable quantity under the exact clamp pause", () => {
    const sellerIntent = (input: Mutable<ChannelListingCompositionInput>) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.offer.price = { kind: "present", amount: "31.45", currencyCode: "USD" };
      input.listing.offer.publishableQuantity = { kind: "resolved", value: 5 };
    };
    const unlinked = paused(clampPauseReason, sellerIntent);
    expect(parseChannelListingCompositionInput(unlinked)).toMatchObject({ kind: "valid" });
    expect(composeChannelListingPublication(unlinked)).toMatchObject({
      kind: "publishable",
      intent: "publish",
      draft: { listingRevision: 7, price: { amountMinor: 3_145, currency: "USD" }, quantity: 5 },
    });
    expect(composeChannelListingPublication(unlinked)).toEqual(composeChannelListingPublication(asActive(unlinked)));

    const linked = paused(clampPauseReason, (input) => {
      sellerIntent(input);
      input.link = { kind: "existing", state: mutable(completePublishedLink) };
    });
    expect(composeChannelListingPublication(linked)).toMatchObject({
      kind: "publishable",
      intent: "update",
      draft: {
        channelListingId: completePublishedLink.channelListingId,
        listingRevision: 7,
        price: { amountMinor: 3_145, currency: "USD" },
        quantity: 5,
      },
    });
    expect(composeChannelListingPublication(linked)).toEqual(composeChannelListingPublication(asActive(linked)));
  });

  it("retains listing-not-active for every other pause reason: delist only with a complete published link", () => {
    for (const pauseReason of retainedPauseReasons) {
      const label = JSON.stringify(pauseReason);
      expect(composeChannelListingPublication(paused(pauseReason)), label).toEqual({
        kind: "blocked",
        reasons: ["listing-not-active"],
      });
      expect(
        composeChannelListingPublication(
          paused(pauseReason, (input) => {
            input.link = { kind: "existing", state: mutable(completePublishedLink) };
          }),
        ),
        label,
      ).toMatchObject({
        kind: "publishable",
        intent: "delist",
        delist: {
          channelListingId: completePublishedLink.channelListingId,
          listingRevision: 7,
          lastPublishedPrice: { amountMinor: 2_000, currency: "USD" },
          lastPublishedQuantity: 3,
          delistReasons: ["listing-not-active"],
        },
      });
      for (const link of incompletePublishedLinks) {
        expect(
          composeChannelListingPublication(
            paused(pauseReason, (input) => {
              input.link = { kind: "existing", state: mutable(link) };
            }),
          ),
          label,
        ).toEqual({ kind: "blocked", reasons: ["listing-not-active"] });
      }
    }
  });

  it("leaves every other non-active status unchanged even when paired with the clamp reason", () => {
    for (const listingStatus of ["draft", "withdrawn", "auto-unlisted"] as const) {
      const unlinked = withListing({ listingStatus, pauseReason: clampPauseReason });
      expect(composeChannelListingPublication(unlinked), listingStatus).toEqual({
        kind: "blocked",
        reasons: ["listing-not-active"],
      });
      expect(
        composeChannelListingPublication({ ...unlinked, link: { kind: "existing", state: completePublishedLink } }),
        listingStatus,
      ).toMatchObject({ kind: "publishable", intent: "delist", delist: { delistReasons: ["listing-not-active"] } });
    }
    for (const pauseReason of [clampPauseReason, ...retainedPauseReasons]) {
      expect(composeChannelListingPublication(withListing({ listingStatus: "active", pauseReason }))).toEqual(
        composeChannelListingPublication(listingInput()),
      );
    }
  });

  it("wants the same of a listing while its connection is paused, so a pause takes nothing down", () => {
    const whilePaused = (input: ChannelListingCompositionInput): ChannelListingCompositionInput => ({
      ...input,
      connection: { ...input.connection, connectionStatus: "paused" },
    });
    const published = {
      ...listingInput(),
      link: { kind: "existing", state: completePublishedLink },
    } as const;
    expect(composeChannelListingPublication(whilePaused(published))).toMatchObject({
      kind: "publishable",
      intent: "update",
    });
    const cases = reasonCases();
    for (const reason of channelPublicationBlockingReasons) {
      if (reason === "connection-not-active") continue;
      for (const link of [{ kind: "none" }, published.link] as const) {
        const active = { ...cases[reason](), link };
        expect(composeChannelListingPublication(whilePaused(active)), reason).toEqual(
          composeChannelListingPublication(active),
        );
      }
    }
  });

  it("keeps every independent guard's delist/blocked result while the exact clamp pause is held fixed", () => {
    const cases = reasonCases();
    const governing = channelPublicationBlockingReasons.filter(
      (reason) => reason !== "listing-not-active" && reason !== "listing-facts-unavailable",
    );
    expect(governing).toEqual(
      expect.arrayContaining([
        "seller-unavailable",
        "connection-not-active",
        "listing-excluded",
        "sold-out",
        "low-stock-withheld",
        "inventory-facts-unavailable",
        "missing-price",
        "price-out-of-range",
        "invalid-currency",
        "category-unmapped",
        "condition-unmapped",
      ]),
    );
    for (const reason of governing) {
      const isListingReason = channelPublicationListingBlockingReasons.some((candidate) => candidate === reason);
      for (const link of [{ kind: "none" }, { kind: "existing", state: completePublishedLink }] as const) {
        // A listing the channel already has needs no reference to say what it is.
        if (link.kind === "existing" && /^provider-(?:product|catalog-item)-reference-/.test(reason)) continue;
        const active = { ...cases[reason](), link };
        const clampPaused = withStatus(active, "paused", clampPauseReason);
        const sellerPaused = withStatus(active, "paused", "seller");
        const label = `${reason} with ${link.kind} link`;
        expect(parseChannelListingCompositionInput(clampPaused), label).toMatchObject({ kind: "valid" });

        const expected =
          link.kind === "existing" && isListingReason
            ? { kind: "publishable", intent: "delist", delist: { delistReasons: [reason] } }
            : { kind: "blocked", reasons: [reason] };
        expect(composeChannelListingPublication(clampPaused), label).toMatchObject(expected);
        expect(composeChannelListingPublication(clampPaused), label).toEqual(composeChannelListingPublication(active));

        const sellerReasons = isListingReason ? orderedListingReasons(["listing-not-active", reason]) : [reason];
        expect(composeChannelListingPublication(sellerPaused), label).toMatchObject(
          link.kind === "existing" && isListingReason
            ? { kind: "publishable", intent: "delist", delist: { delistReasons: sellerReasons } }
            : { kind: "blocked", reasons: sellerReasons },
        );
      }
    }
  });

  function paused(
    pauseReason: string | null,
    change: (input: Mutable<ChannelListingCompositionInput>) => void = () => undefined,
  ): ChannelListingCompositionInput {
    return mutateInput((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.listingStatus = "paused";
      input.listing.pauseReason = pauseReason;
      change(input);
    });
  }

  function withListing(fields: Record<string, unknown>): ChannelListingCompositionInput {
    return mutateInput((input) => {
      Object.assign(input.listing, fields);
    });
  }

  function withStatus(
    input: ChannelListingCompositionInput,
    listingStatus: "active" | "paused",
    pauseReason: string | null,
  ): ChannelListingCompositionInput {
    if (input.listing.kind !== "present") throw new Error("expected listing facts");
    return { ...input, listing: { ...input.listing, listingStatus, pauseReason } };
  }

  function asActive(input: ChannelListingCompositionInput): ChannelListingCompositionInput {
    return withStatus(input, "active", null);
  }

  function orderedListingReasons(reasons: readonly ChannelPublicationBlockingReason[]) {
    return channelPublicationListingBlockingReasons.filter((reason) => reasons.includes(reason));
  }
});

describe("a listing the seller already had on the channel", () => {
  const unpublished = publishedLink({
    externalOfferId: null,
    providerRevision: null,
    lastDesiredStateSequence: null,
    lastDesiredListingRevision: null,
    lastDesiredStateHash: null,
    lastDesiredIntent: null,
    lastPushedListingRevision: null,
    lastPushedPriceAmountMinor: null,
    lastPushedPriceCurrency: null,
    lastPushedQuantity: null,
    publishState: "blocked",
  });
  const compose = (
    providerKey: string,
    change: (input: Mutable<ChannelListingCompositionInput>) => void = () => undefined,
  ) =>
    composeChannelListingPublication(
      mutateInput((input) => {
        input.connection.providerKey = providerKey;
        input.link = { kind: "existing", state: mutable(unpublished) };
        change(input);
      }),
    );
  const soldOut = (input: Mutable<ChannelListingCompositionInput>) => {
    if (input.listing.kind !== "present") throw new Error("expected listing facts");
    input.listing.offer.publishableQuantity = { kind: "resolved", value: 0 };
  };

  it("needs no provider reference to be kept current, and still needs one without a link", () => {
    for (const reference of [{ kind: "unlinked" as const }, { kind: "ambiguous" as const, candidateCount: 2 }]) {
      const without = (input: Mutable<ChannelListingCompositionInput>) => {
        input.providerProductReference = reference;
        input.providerCatalogItemReference = reference;
      };
      expect(compose("tcgplayer", without)).toMatchObject({ kind: "publishable", intent: "update" });
      const ended = compose("tcgplayer", (input) => {
        without(input);
        input.link = { kind: "existing", state: mutable({ ...unpublished, externalListingId: null }) };
      });
      expect(ended).toEqual({
        kind: "blocked",
        reasons: [`provider-product-reference-${reference.kind}`, `provider-catalog-item-reference-${reference.kind}`],
      });
    }
  });

  it("empties a TCGplayer row once its stock sells elsewhere, at the seller's own price", () => {
    expect(compose("tcgplayer", soldOut)).toMatchObject({
      kind: "publishable",
      intent: "delist",
      delist: {
        lastPublishedPrice: { amountMinor: 2_000, currency: "USD" },
        lastPublishedQuantity: 0,
        delistReasons: ["sold-out"],
      },
    });
  });

  it("leaves a TCGplayer row alone when the seller left it out, has no price, or has no other reason", () => {
    const leftOut = compose("tcgplayer", (input) => {
      soldOut(input);
      if (input.settings.kind !== "configured") throw new Error("expected settings");
      input.settings.settings.excludedListingIds = ["listing-synthetic"];
    });
    expect(leftOut).toMatchObject({ kind: "blocked" });
    const unpriced = compose("tcgplayer", (input) => {
      soldOut(input);
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.offer.price = { kind: "absent" };
    });
    expect(unpriced).toMatchObject({ kind: "blocked" });
    const paused = compose("tcgplayer", (input) => {
      Object.assign(input.listing, { listingStatus: "paused", pauseReason: "seller" });
    });
    expect(paused).toEqual({ kind: "blocked", reasons: ["listing-not-active"] });
    expect(compose("synthetic-provider", soldOut)).toEqual({ kind: "blocked", reasons: ["sold-out"] });
  });
});

describe("channel-listing-catalog-reference-requirement-mutant", () => {
  it("turns the provider-catalog-item-reference-unlinked arm red when a profile drops the requirement", () => {
    const control = reasonCases()["provider-catalog-item-reference-unlinked"]();
    expectReason(composeChannelListingPublication(control), "provider-catalog-item-reference-unlinked");

    const mutant = mutateInput((input) => {
      input.providerCatalogItemReference = { kind: "unlinked" };
      if (input.profile.kind !== "registered") throw new Error("expected registered profile");
      input.profile.profile.requiresProviderCatalogItemReference = false;
    });
    expect(parseChannelListingCompositionInput(mutant)).toMatchObject({ kind: "valid" });
    expect(() =>
      expectReason(composeChannelListingPublication(mutant), "provider-catalog-item-reference-unlinked"),
    ).toThrow();
    expectPublishable(composeChannelListingPublication(mutant));
  });

  it("keeps the requirement on every shipped TCGplayer composition profile", () => {
    expect(
      tcgplayerCompositionProfiles.map((profile) => ({
        identity: `${profile.identity.providerKey}:${profile.identity.environment}`,
        requiresProviderCatalogItemReference: profile.requiresProviderCatalogItemReference,
      })),
    ).toEqual([
      { identity: "tcgplayer:sandbox", requiresProviderCatalogItemReference: true },
      { identity: "tcgplayer:production", requiresProviderCatalogItemReference: true },
    ]);
  });

  it("returns the configuration reason alone when a listing reason is present too", () => {
    expectReason(
      composeWith((input) => {
        input.providerCatalogItemReference = { kind: "unlinked" };
        if (input.listing.kind !== "present") throw new Error("expected listing facts");
        input.listing.listingStatus = "draft";
      }),
      "provider-catalog-item-reference-unlinked",
    );
  });
});

function reasonCases(): Record<ChannelPublicationBlockingReason, () => ChannelListingCompositionInput> {
  const mutate = (change: (input: Mutable<ChannelListingCompositionInput>) => void) => () => mutateInput(change);
  return {
    "publication-settings-missing": mutate((input) => {
      input.settings = { kind: "missing" };
    }),
    "provider-composition-profile-unregistered": mutate((input) => {
      input.profile = { kind: "unregistered" };
    }),
    "listing-facts-unavailable": mutate((input) => {
      input.listing = { kind: "facts-unavailable", listingId: "listing-synthetic" };
    }),
    "inventory-facts-unavailable": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.offer.publishableQuantity = { kind: "unavailable" };
    }),
    "provider-product-reference-unlinked": mutate((input) => {
      input.providerProductReference = { kind: "unlinked" };
    }),
    "provider-product-reference-ambiguous": mutate((input) => {
      input.providerProductReference = { kind: "ambiguous", candidateCount: 2 };
    }),
    "provider-catalog-item-reference-unlinked": mutate((input) => {
      input.providerCatalogItemReference = { kind: "unlinked" };
    }),
    "provider-catalog-item-reference-ambiguous": mutate((input) => {
      input.providerCatalogItemReference = { kind: "ambiguous", candidateCount: 2 };
    }),
    "connection-not-active": mutate((input) => {
      input.connection.connectionStatus = "disconnected";
    }),
    "listing-not-active": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.listingStatus = "draft";
    }),
    "seller-unavailable": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.sellerAvailabilityStatus = "unavailable";
    }),
    "sold-out": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.offer.publishableQuantity = { kind: "resolved", value: 0 };
    }),
    "low-stock-withheld": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.offer.publishableQuantity = { kind: "low-stock-withheld" };
    }),
    "listing-excluded": mutate((input) => {
      if (input.settings.kind !== "configured") throw new Error("expected settings");
      input.settings.settings.excludedListingIds = ["listing-synthetic"];
    }),
    "category-not-allowed": mutate((input) => {
      if (input.settings.kind !== "configured") throw new Error("expected settings");
      input.settings.settings.categoryAllowlist = [];
    }),
    "provider-scope-not-current": mutate((input) => {
      input.connection.publicationScopeState = { kind: "stale" };
    }),
    "category-unmapped": mutate((input) => {
      input.mappings = input.mappings.filter((mapping) => mapping.dimension !== "category");
    }),
    "category-ambiguous": mutate((input) => {
      if (input.listing.kind !== "present" || input.settings.kind !== "configured")
        throw new Error("expected facts and settings");
      input.listing.identity.categoryIds = ["cards", "other"];
      input.settings.settings.categoryAllowlist = ["cards", "other"];
      input.mappings.push({
        dimension: "category",
        sourceKey: "catalog-category:other",
        targetKey: "other-target",
        confidenceTier: "manual",
        reviewStatus: "accepted",
      });
    }),
    "condition-unmapped": mutate((input) => {
      input.mappings = input.mappings.filter((mapping) => mapping.dimension !== "condition");
    }),
    "condition-ambiguous": mutate((input) => {
      if (input.profile.kind !== "registered") throw new Error("expected profile");
      input.profile.profile.conditionDimensionId = "missing-dimension";
    }),
    "attribute-unmapped": mutate((input) => configureMappedAttributes(input, { omitMappings: true })),
    "missing-title": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.identity.itemTitle = { kind: "absent" };
    }),
    "title-too-long": mutate((input) => {
      const { profile } = presentRegistered(input);
      profile.title.maxLength = 1;
    }),
    "description-too-long": mutate((input) => {
      const { profile } = presentRegistered(input);
      profile.description.maxLength = 1;
    }),
    "forbidden-content": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.identity.itemTitle = { kind: "present", value: "forbidden" };
    }),
    "missing-price": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.offer.price = { kind: "absent" };
    }),
    "price-out-of-range": mutate((input) => {
      const { profile } = presentRegistered(input);
      profile.price.maxAmountMinor = 1_999;
    }),
    "invalid-currency": mutate((input) => {
      if (input.listing.kind !== "present") throw new Error("expected listing facts");
      input.listing.offer.price = { kind: "present", amount: "20.00", currencyCode: "GBP" };
    }),
    "quantity-out-of-range": mutate((input) => {
      const { listing, profile } = presentRegistered(input);
      profile.quantity.max = 2;
      listing.offer.publishableQuantity = { kind: "resolved", value: 3 };
    }),
    "category-key-out-of-bounds": mutate((input) => {
      const { profile } = presentRegistered(input);
      profile.category.maxKeyLength = 1;
    }),
    "condition-key-out-of-bounds": mutate((input) => {
      const { profile } = presentRegistered(input);
      profile.condition.maxKeyLength = 1;
    }),
    "attribute-limit-exceeded": mutate((input) =>
      configureMappedAttributes(input, { maxCount: 1, maxKeyLength: 5, maxValueLength: 3 }),
    ),
  };
}

function configureMappedAttributes(
  input: Mutable<ChannelListingCompositionInput>,
  bounds: Readonly<{
    maxCount?: number;
    maxKeyLength?: number;
    maxValueLength?: number;
    omitMappings?: boolean;
  }> = {},
): void {
  const { listing, profile } = presentRegistered(input);
  profile.condition = { mode: "snapshot-preserved", maxKeyLength: 100, snapshotField: "condition" };
  profile.attributes = {
    mode: "mapped",
    maxCount: bounds.maxCount ?? 2,
    maxKeyLength: bounds.maxKeyLength ?? 5,
    maxValueLength: bounds.maxValueLength ?? 3,
    snapshotField: "attributes",
  };
  listing.identity.gradedCard = {
    kind: "present",
    snapshot: {
      gradingCompany: "PSA",
      grade: "10",
      certificationNumber: null,
      population: null,
      conditionDescriptors: [],
    },
  };
  if (!bounds.omitMappings) {
    input.mappings.push(
      {
        dimension: "attribute",
        sourceKey: "graded:grade",
        targetKey: "a-key",
        confidenceTier: "manual",
        reviewStatus: "accepted",
      },
      {
        dimension: "attribute",
        sourceKey: "graded:grading-company",
        targetKey: "Z-Key",
        confidenceTier: "manual",
        reviewStatus: "accepted",
      },
    );
  }
}

function composeWith(
  change: (input: Mutable<ChannelListingCompositionInput>) => void,
): ChannelListingCompositionResult {
  return composeChannelListingPublication(mutateInput(change));
}

function mutateInput(change: (input: Mutable<ChannelListingCompositionInput>) => void): ChannelListingCompositionInput {
  const input = mutable(listingInput());
  change(input);
  return input;
}

function mutateProfile(change: (profile: Mutable<ChannelCompositionProfile>) => void): unknown {
  const profile = mutable(syntheticProfile);
  change(profile);
  return profile;
}

function omitProfileMember(member: keyof ChannelCompositionProfile): unknown {
  const profile = mutable(syntheticProfile) as Mutable<ChannelCompositionProfile> & Record<string, unknown>;
  delete profile[member];
  return profile;
}

function mutable<T>(value: T): Mutable<T> {
  return structuredClone(value) as Mutable<T>;
}

function presentRegistered(input: Mutable<ChannelListingCompositionInput>) {
  if (input.listing.kind !== "present" || input.profile.kind !== "registered") {
    throw new Error("expected present listing and registered profile");
  }
  return { listing: input.listing, profile: input.profile.profile };
}

function expectPublishable(result: ChannelListingCompositionResult, draft: Record<string, unknown> = {}): void {
  expect(result).toMatchObject({ kind: "publishable", intent: "publish", draft });
}

function expectReason(result: ChannelListingCompositionResult, reason: ChannelPublicationBlockingReason): void {
  expect(result).toEqual({ kind: "blocked", reasons: [reason] });
}
