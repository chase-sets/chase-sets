import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { describe, expect, it } from "vitest";
import {
  evaluateListingEvidencePolicy,
  LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
  type ResolvedListingEvidenceRequirements,
} from "../../listing-evidence-policy/domain/policy";
import type {
  MarketplaceListingPhoto,
  MarketplaceListingPhotoAssetRole,
  MarketplaceListingPhotoStatus,
} from "./domain";
import { evidenceCoverageCodeLocaleKey, evaluateEvidenceCoverage } from "./evidence-coverage";

function photo(
  overrides: Partial<MarketplaceListingPhoto> & { photoId: string } & {
    sourceHash?: string;
    width?: number;
    height?: number;
  },
): MarketplaceListingPhoto {
  const sourceHash = overrides.sourceHash ?? `hash_${overrides.photoId}`;
  const width = overrides.width ?? 1200;
  const height = overrides.height ?? 1600;
  const asset = (role: MarketplaceListingPhotoAssetRole) => ({
    role,
    width,
    height,
    density: null as 1 | 2 | null,
    mediaType: "image/webp" as const,
    storageKey: `key/${overrides.photoId}/${role}`,
    publicUrl: `https://assets.test/${overrides.photoId}/${role}.webp`,
    byteSize: 1000,
    generatedAt: "2026-07-10T00:00:00.000Z",
  });
  return {
    photoId: overrides.photoId,
    originalFilename: null,
    altText: null,
    slotId: overrides.slotId ?? null,
    viewKind: overrides.viewKind ?? null,
    status: (overrides.status ?? "active") as MarketplaceListingPhotoStatus,
    sortOrder: overrides.sortOrder ?? 0,
    capturedAt: overrides.capturedAt ?? null,
    uploadedAt: overrides.uploadedAt ?? "2026-07-10T00:00:00.000Z",
    assetRevision: overrides.assetRevision ?? `rev-${sourceHash}`,
    replacesPhotoId: overrides.replacesPhotoId ?? null,
    assetSet: {
      kind: "listing-photo",
      sourceHash,
      source: asset("source"),
      variants: [asset("catalog-detail")],
    },
  };
}

function requirements(
  overrides: Partial<ResolvedListingEvidenceRequirements> = {},
): ResolvedListingEvidenceRequirements {
  return {
    minimumPhotoCount: 0,
    requiredSlots: [],
    sellerTrustRequirements: [],
    buyerAcknowledgment: "none",
    ...overrides,
  };
}

function slot(
  overrides: Partial<ResolvedListingEvidenceRequirements["requiredSlots"][number]> & {
    slotId: string;
    viewKind: string;
  },
) {
  return {
    minimumWidthPixels: null,
    minimumHeightPixels: null,
    maximumAgeHours: null,
    ...overrides,
  };
}

describe("evaluateEvidenceCoverage", () => {
  it("passes when no requirements are configured", () => {
    const result = evaluateEvidenceCoverage(requirements(), []);
    expect(result.complete).toBe(true);
    expect(result.unmetCodes).toEqual([]);
  });

  it("front+back cannot be satisfied by two front photos", () => {
    const result = evaluateEvidenceCoverage(
      requirements({
        requiredSlots: [slot({ slotId: "front", viewKind: "front" }), slot({ slotId: "back", viewKind: "back" })],
      }),
      [
        photo({ photoId: "a", slotId: "front", viewKind: "front" }),
        photo({ photoId: "b", slotId: "front", viewKind: "front" }),
      ],
    );
    expect(result.complete).toBe(false);
    expect(result.unmetCodes).toContain("slot-missing");
    expect(result.slots.find((entry) => entry.slotId === "back")?.satisfied).toBe(false);
    expect(result.slots.find((entry) => entry.slotId === "front")?.satisfied).toBe(true);
  });

  it("front+back is satisfied by one distinct photo per slot", () => {
    const result = evaluateEvidenceCoverage(
      requirements({
        requiredSlots: [slot({ slotId: "front", viewKind: "front" }), slot({ slotId: "back", viewKind: "back" })],
      }),
      [
        photo({ photoId: "a", slotId: "front", viewKind: "front" }),
        photo({ photoId: "b", slotId: "back", viewKind: "back" }),
      ],
    );
    expect(result.complete).toBe(true);
    expect(result.unmetCodes).toEqual([]);
  });

  it("enforces a configured slab slot generically", () => {
    const result = evaluateEvidenceCoverage(
      requirements({ requiredSlots: [slot({ slotId: "slab", viewKind: "slab" })] }),
      [photo({ photoId: "a", slotId: "front", viewKind: "front" })],
    );
    expect(result.complete).toBe(false);
    expect(result.slots[0]?.unmetCode).toBe("slot-missing");
  });

  it("flags an unmet minimum photo count", () => {
    const result = evaluateEvidenceCoverage(requirements({ minimumPhotoCount: 2 }), [photo({ photoId: "a" })]);
    expect(result.unmetCodes).toContain("min-photo-count-unmet");
    expect(result.activePhotoCount).toBe(1);
  });

  it("ignores replaced and removed evidence when counting", () => {
    const result = evaluateEvidenceCoverage(requirements({ minimumPhotoCount: 1 }), [
      photo({ photoId: "a", status: "removed" }),
      photo({ photoId: "b", status: "replaced" }),
    ]);
    expect(result.complete).toBe(false);
    expect(result.activePhotoCount).toBe(0);
  });

  it("only active photos satisfy required slots while preserving their identity", () => {
    const active = photo({ photoId: "active", slotId: "front", viewKind: "front" });
    const result = evaluateEvidenceCoverage(
      requirements({
        minimumPhotoCount: 2,
        requiredSlots: [slot({ slotId: "front", viewKind: "front" }), slot({ slotId: "back", viewKind: "back" })],
      }),
      [
        photo({ photoId: "removed", status: "removed", slotId: "back", viewKind: "back" }),
        photo({ photoId: "replaced", status: "replaced", slotId: "front", viewKind: "front" }),
        active,
      ],
    );
    expect(result.activePhotoCount).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.unmetCodes).toEqual(["min-photo-count-unmet", "slot-missing"]);
    expect(result.slots).toEqual([
      { slotId: "back", viewKind: "back", satisfied: false, matchedPhotoId: null, unmetCode: "slot-missing" },
      { slotId: "front", viewKind: "front", satisfied: true, matchedPhotoId: active.photoId, unmetCode: null },
    ]);
  });

  it("flags a view-kind mismatch", () => {
    const result = evaluateEvidenceCoverage(
      requirements({ requiredSlots: [slot({ slotId: "front", viewKind: "front" })] }),
      [photo({ photoId: "a", slotId: "front", viewKind: "back" })],
    );
    expect(result.unmetCodes).toContain("slot-view-mismatch");
  });

  it("flags dimensions below the configured minimum", () => {
    const result = evaluateEvidenceCoverage(
      requirements({
        requiredSlots: [slot({ slotId: "front", viewKind: "front", minimumWidthPixels: 2000 })],
      }),
      [photo({ photoId: "a", slotId: "front", viewKind: "front", width: 1200 })],
    );
    expect(result.unmetCodes).toContain("slot-dimensions-too-small");
  });

  it("flags evidence older than the configured maximum age", () => {
    const result = evaluateEvidenceCoverage(
      requirements({
        requiredSlots: [slot({ slotId: "front", viewKind: "front", maximumAgeHours: 24 })],
      }),
      [photo({ photoId: "a", slotId: "front", viewKind: "front", capturedAt: "2026-07-01T00:00:00.000Z" })],
      { now: "2026-07-10T00:00:00.000Z" },
    );
    expect(result.unmetCodes).toContain("slot-expired");
  });

  it("accepts evidence within the configured maximum age", () => {
    const result = evaluateEvidenceCoverage(
      requirements({
        requiredSlots: [slot({ slotId: "front", viewKind: "front", maximumAgeHours: 72 })],
      }),
      [photo({ photoId: "a", slotId: "front", viewKind: "front", capturedAt: "2026-07-09T00:00:00.000Z" })],
      { now: "2026-07-10T00:00:00.000Z" },
    );
    expect(result.complete).toBe(true);
  });

  it("rejects the same source image proving two distinct slots (duplicate-source)", () => {
    const result = evaluateEvidenceCoverage(
      requirements({
        requiredSlots: [slot({ slotId: "front", viewKind: "front" }), slot({ slotId: "back", viewKind: "back" })],
      }),
      [
        photo({ photoId: "a", slotId: "front", viewKind: "front", sourceHash: "same" }),
        photo({ photoId: "b", slotId: "back", viewKind: "back", sourceHash: "same" }),
      ],
    );
    expect(result.complete).toBe(false);
    expect(result.unmetCodes).toContain("duplicate-source");
  });
});

describe("evidenceCoverageCodeLocaleKey", () => {
  it.each([
    "min-photo-count-unmet",
    "slot-missing",
    "slot-view-mismatch",
    "slot-dimensions-too-small",
    "slot-expired",
    "duplicate-source",
  ] as const)("retains the locale mapping for %s", (code) => {
    expect(evidenceCoverageCodeLocaleKey(code)).toBe(`marketplace.features.listings.evidenceCoverage.${code}`);
  });
});

describe("the photos of a Damaged card", () => {
  const condition = catalogSeedIds.dimensions.condition;
  const { requirements: damaged } = evaluateListingEvidencePolicy(
    LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
    {
      catalogItemId: "cat_1",
      productId: "prd_1",
      blueprintId: null,
      categoryIds: [],
      selectedOptions: [{ dimensionId: condition.dimensionId, optionId: condition.optionIds.damaged }],
      gradedItem: false,
      priceAmount: "10.00",
      seller: { reviewCount: 0, badgeKeys: [], riskLevel: null },
    },
    { policyId: null, policyVersion: null, effectiveFrom: null, effectiveUntil: null },
  );
  const side = (photoId: string, view: string, sourceHash?: string) =>
    photo({ photoId, slotId: view, viewKind: view, sourceHash });

  it("are complete with its front and its back", () => {
    expect(evaluateEvidenceCoverage(damaged, [side("ph_1", "front"), side("ph_2", "back")]).complete).toBe(true);
  });

  it("count a photo by the slot the seller put it in when it names no view", () => {
    const placed = (photoId: string, slotId: string) => photo({ photoId, slotId });
    expect(evaluateEvidenceCoverage(damaged, [placed("ph_1", "front"), placed("ph_2", "back")]).complete).toBe(true);
    expect(evaluateEvidenceCoverage(damaged, [placed("ph_1", "front"), placed("ph_2", "front")]).complete).toBe(false);
  });

  it.each([
    ["no photo", []],
    ["the front alone", [side("ph_1", "front")]],
    ["the back alone", [side("ph_1", "back")]],
    ["two of the front", [side("ph_1", "front"), side("ph_2", "front")]],
    ["two of the back", [side("ph_1", "back"), side("ph_2", "back")]],
    ["one picture used for both sides", [side("ph_1", "front", "same"), side("ph_2", "back", "same")]],
    ["two condition photos", [side("ph_1", "condition"), side("ph_2", "condition")]],
  ])("are not complete with %s", (_name, photos) => {
    expect(evaluateEvidenceCoverage(damaged, photos).complete).toBe(false);
  });
});
