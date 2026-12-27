import { describe, expect, it } from "vitest";
import type { JsonValue } from "@chase-sets/primitives/json";
import { catalogCardVariantPrintingKeys } from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { observationRow } from "../../../tests/magic-provider-role-fixture";
import { buildCatalogMergeCandidatesFromObservations } from "../../promotion/catalog-merge-candidate-matcher";
import {
  requireCatalogProviderSourceObservation,
  type CatalogProviderSourceObservationInput,
} from "../../promotion/provider-source-observation-normalizer";
import {
  createScrydexOnePieceProviderAdapter,
  SCRYDEX_ONE_PIECE_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
} from "./adapter";
import { scrydexOnePieceCardPrintSourceObservationMappingContract } from "./one-piece-executable-mapping-contract";

const unitKey = SCRYDEX_ONE_PIECE_SINGLE_CARD_SOURCE_OBSERVATION_IMPORT_UNIT_KEY;
const picture = (id: string) => `https://images.example/${id}/large`;
const variant = (name: string, id?: string, printings = ["OP01"]) => ({
  name,
  printings,
  ...(id ? { images: [{ type: "front", large: picture(id) }] } : {}),
});

const card = {
  id: "OP01-120",
  name: "Shanks",
  number: "120",
  printed_number: "OP01-120",
  rarity: "Secret Rare",
  type: "Character",
  images: [{ type: "front", large: picture("OP01-120") }],
  language_code: "EN",
  expansion: { id: "OP01", name: "Romance Dawn", code: "op01", total: 121, release_date: "2022/12/02" },
};

/** Imports the card through the adapter and the mapping, checking that both name each record alike. */
async function importCard(
  variants: readonly unknown[] | undefined,
  scope: Readonly<{ scopeKey: string; values: Readonly<Record<string, string>> }> = {
    scopeKey: "expansion",
    values: { expansionId: "OP01" },
  },
): Promise<readonly CatalogProviderSourceObservationInput[]> {
  const printed = variants ? { ...card, variants } : card;
  const adapter = createScrydexOnePieceProviderAdapter({
    credentials: { apiKey: "synthetic-key", teamId: "synthetic-team" },
    baseUrl: "https://scrydex.example/onepiece/v1",
    now: () => new Date("2026-12-27T00:00:00.000Z"),
    fetch: async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("/usage")) return Response.json({ data: {} });
      return Response.json(
        pathname.endsWith("/OP01-120")
          ? printed
          : { data: [printed], page: 1, page_size: 100, count: 1, total_count: 1 },
      );
    },
  });
  const progress: unknown[] = [];
  const observations: CatalogProviderSourceObservationInput[] = [];
  for await (const envelope of adapter.fetchPayloads(await adapter.planImport({ unitKey, ...scope }), {
    onProgress: async ({ completed, total }) => void progress.push([completed, total]),
  })) {
    const observation = requireCatalogProviderSourceObservation({
      contract: scrydexOnePieceCardPrintSourceObservationMappingContract,
      payload: envelope.payload as JsonValue,
      observedAt: "2026-12-27T00:00:00.000Z",
    });
    expect(observation.externalKey).toBe(envelope.externalKey);
    observations.push(observation);
  }
  expect(progress).toEqual([[1, 1]]);
  return observations;
}

const summary = ({ observationId, externalKey, normalized }: CatalogProviderSourceObservationInput) => {
  const { cardVariantKey, cardVariantLabel, imageUrls } = normalized as {
    cardVariantKey?: string;
    cardVariantLabel?: string;
    imageUrls: readonly string[];
  };
  return { observationId, externalKey, variant: [cardVariantKey ?? null, cardVariantLabel ?? null], imageUrls };
};

describe("One Piece card printings", () => {
  const plain = {
    observationId: "scrydex_one_piece_card_EN_OP01-120",
    externalKey: "card:OP01-120",
    imageUrls: [picture("OP01-120")],
  };

  it.each([
    ["set", undefined],
    ["single card", { scopeKey: "single-card", values: { cardId: "OP01-120" } }],
  ])("records each printing in the card's own set in a %s import", async (_scope, scope) => {
    const observations = await importCard(
      [
        variant("mangaAltArt", "OP01-120_p2"),
        variant("foil", "OP01-120_foil"),
        variant("altArt", "OP01-120_p1", ["OP01", "OP05", "P"]),
        variant("specialAltArt", "OP01-120_p4", ["OP05", "OP01", "P"]),
        variant("premiumAltArt", "OP01-120_p3", ["PRB01"]),
        variant("serializedFoil", undefined, ["P"]),
      ],
      scope,
    );
    expect(observations.map(summary)).toEqual([
      { ...plain, variant: [null, "Foil"] },
      {
        observationId: "scrydex_one_piece_card_EN_OP01-120_mangaAltArt",
        externalKey: "card:OP01-120:mangaAltArt",
        variant: ["mangaAltArt", "Manga Alternate Art"],
        imageUrls: [picture("OP01-120_p2")],
      },
      {
        observationId: "scrydex_one_piece_card_EN_OP01-120_altArt",
        externalKey: "card:OP01-120:altArt",
        variant: ["altArt", "Alternate Art"],
        imageUrls: [picture("OP01-120_p1")],
      },
    ]);
    expect(new Set(observations.map(({ sourceRecordHash }) => sourceRecordHash)).size).toBe(3);
  });

  it.each([
    ["is only nonfoil", [variant("normal")], "Nonfoil"],
    ["is only foil", [variant("foil")], "Foil"],
    ["has only an alternate art", [variant("altArt")], "Alternate Art"],
    ["lists its set by code in another case", [variant("normal", undefined, ["Op01"])], "Nonfoil"],
    ["has printings in other sets only", [variant("reprint", undefined, ["PRB01"])], null],
    ["came out in another set first", [variant("specialAltArt", undefined, ["OP05", "OP01"])], null],
    ["has a variant without a set", [variant("foil", undefined, [])], null],
    ["lists no printing", undefined, null],
  ])("keeps the one record of a card that %s", async (_case, variants, label) => {
    expect((await importCard(variants)).map(summary)).toEqual([{ ...plain, variant: [null, label] }]);
  });

  it("makes the nonfoil the ordinary printing and never lends its picture to another", async () => {
    const observations = await importCard([variant("foil"), variant("normal")]);
    expect(observations.map(summary)).toEqual([
      { ...plain, variant: [null, "Nonfoil"] },
      {
        observationId: "scrydex_one_piece_card_EN_OP01-120_foil",
        externalKey: "card:OP01-120:foil",
        variant: ["foil", "Foil"],
        imageUrls: [],
      },
    ]);
  });

  it("names finishes the TCGplayer printing vocabulary knows, and claims none for an alternate art", () => {
    expect(catalogCardVariantPrintingKeys("Nonfoil")).toEqual(["normal"]);
    expect(catalogCardVariantPrintingKeys("Foil")).toEqual(["foil"]);
    expect(catalogCardVariantPrintingKeys("Alternate Art")).toBeNull();
  });

  it("keeps the ordinary printing in the candidate it had and gives the others their own", async () => {
    const candidatesFor = (observations: readonly CatalogProviderSourceObservationInput[]) =>
      buildCatalogMergeCandidatesFromObservations(observations.map(observationRow), {
        addedAt: "2026-12-27T00:00:00.000Z",
        acceptedScopeMappings: [scopeMapping],
        providerUnitKeyByObservationId: Object.fromEntries(
          observations.map(({ observationId }) => [observationId, unitKey]),
        ),
      });
    const before = candidatesFor(await importCard(undefined));
    const after = candidatesFor(
      await importCard([variant("foil"), variant("altArt", "OP01-120_p1"), variant("mangaAltArt", "OP01-120_p2")]),
    );

    expect(before.candidates).toHaveLength(1);
    expect(after.exclusions).toEqual([]);
    expect(
      after.candidates
        .map(({ candidateId, snapshot }) => ({
          kept: candidateId === before.candidates[0]!.candidateId,
          variant: snapshot.identity.variantKey,
          members: snapshot.membership.map(({ externalKey }) => externalKey),
          conflicts: snapshot.conflicts,
        }))
        .sort((left, right) => left.members[0]!.localeCompare(right.members[0]!)),
    ).toEqual([
      { kept: true, variant: null, members: ["card:OP01-120"], conflicts: [] },
      { kept: false, variant: "altArt", members: ["card:OP01-120:altArt"], conflicts: [] },
      { kept: false, variant: "mangaAltArt", members: ["card:OP01-120:mangaAltArt"], conflicts: [] },
    ]);
  });
});

const at = "2026-12-27T00:00:00.000Z";
const scopeMapping = {
  mapping_id: "map_scrydex",
  scope_record_id: "ref_romance_dawn",
  provider_key: "scrydex",
  unit_key: unitKey,
  product_line_id: null,
  series_id: null,
  set_id: "OP01",
  set_name: "Romance Dawn",
  language_coordinates: null,
  confidence: "exact" as const,
  review_status: "accepted" as const,
  provenance: {},
  evidence: {},
  last_actor: null,
  last_reason: null,
  policy_version: "synthetic",
  proposed_at: at,
  reviewed_at: at,
  updated_at: at,
};
