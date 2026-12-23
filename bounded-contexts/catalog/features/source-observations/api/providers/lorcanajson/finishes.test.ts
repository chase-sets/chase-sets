import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@chase-sets/primitives/json";
import { catalogCardVariantPrintingKeys } from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { observationRow } from "../../../tests/magic-provider-role-fixture";
import { buildCatalogMergeCandidatesFromObservations } from "../../promotion/catalog-merge-candidate-matcher";
import {
  requireCatalogProviderSourceObservation,
  type CatalogProviderSourceObservationInput,
} from "../../promotion/provider-source-observation-normalizer";
import type { ProviderAdapter } from "../../provider-adapters/provider-adapter";
import { createLorcastProviderAdapter, LORCAST_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY } from "../lorcast/adapter";
import { lorcastLorcanaCardReferenceSourceObservationMappingContract } from "../lorcast/executable-mapping-contract";
import { createLorcanajsonProviderAdapter, LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY } from "./adapter";
import { lorcanajsonLorcanaCardReferenceSourceObservationMappingContract } from "./executable-mapping-contract";

const lorcanajsonUnit = LORCANAJSON_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY;
const lorcastUnit = LORCAST_LORCANA_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY;

const card = {
  id: 1,
  number: 1,
  fullName: "Ariel - On Human Legs",
  rarity: "Uncommon",
  type: "Character",
  color: "Amber",
  images: { full: "https://images.example/ariel.jpg", thumbnail: "https://images.example/ariel-small.jpg" },
  externalLinks: { tcgPlayerId: 494102 },
};
const lorcastCard = {
  id: "crd_ariel",
  name: "Ariel",
  version: "On Human Legs",
  released_at: "2023-08-18",
  collector_number: "1",
  rarity: "Uncommon",
  type: ["Character"],
  ink: "Amber",
  tcgplayer_id: 494102,
  set: { id: "set_1", code: "1", name: "The First Chapter" },
};

/** Imports the card through the provider's adapter and mapping, checking that both name each record alike. */
async function observe(
  adapter: ProviderAdapter<unknown>,
  contract: Parameters<typeof requireCatalogProviderSourceObservation>[0]["contract"],
  unitKey: string,
  values: Readonly<Record<string, string>> = {},
): Promise<readonly CatalogProviderSourceObservationInput[]> {
  const plan = await adapter.planImport({ unitKey, scopeKey: "set", values: { setCode: "1", ...values } });
  const observations: CatalogProviderSourceObservationInput[] = [];
  for await (const envelope of adapter.fetchPayloads(plan)) {
    const payload = envelope.payload as JsonValue & { observationId: string };
    const observation = requireCatalogProviderSourceObservation({
      contract,
      payload,
      observedAt: "2026-12-23T00:00:00.000Z",
    });
    expect(observation.externalKey).toBe(envelope.externalKey);
    expect(observation.observationId).toBe(payload.observationId);
    observations.push(observation);
  }
  return observations;
}

const respond = (body: unknown) => vi.fn(async () => Response.json(body)) as typeof globalThis.fetch;

const lorcanajson = (overrides: Readonly<Record<string, unknown>>, values?: Readonly<Record<string, string>>) =>
  observe(
    createLorcanajsonProviderAdapter({
      fetch: respond({
        metadata: { formatVersion: "2.4.0", generatedOn: "2026-10-16T16:43:42", language: "en" },
        code: "1",
        name: "The First Chapter",
        releaseDate: "2023-08-18",
        cards: [{ ...card, ...overrides }],
      }),
    }),
    lorcanajsonLorcanaCardReferenceSourceObservationMappingContract,
    lorcanajsonUnit,
    values,
  );

const summary = ({ observationId, externalKey, normalized }: CatalogProviderSourceObservationInput) => {
  const facts = normalized as {
    cardVariantKey?: string;
    cardVariantLabel?: string;
    imageUrls: readonly string[];
    externalCatalogItemReferences: readonly { externalKey: string }[];
  };
  return {
    observationId,
    externalKey,
    variant: [facts.cardVariantKey ?? null, facts.cardVariantLabel ?? null],
    references: facts.externalCatalogItemReferences.map((reference) => reference.externalKey),
    picture: facts.imageUrls[0],
  };
};

describe("Lorcana card finishes", () => {
  const plain = { observationId: "lorcanajson_card_en_1", externalKey: "card:1", picture: card.images.full };

  it.each([
    ["set", {}],
    ["single card", { cardId: "1" }],
  ])("records a card printed nonfoil and foil as two records in a %s import", async (_scope, values) => {
    const observations = await lorcanajson({ foilTypes: ["None", "Silver", "RainbowPillars"] }, values);
    expect(observations.map(summary)).toEqual([
      { ...plain, variant: [null, "Nonfoil"], references: ["product:494102"] },
      {
        observationId: "lorcanajson_card_en_1_foil",
        externalKey: "card:1:foil",
        variant: ["foil", "Foil"],
        references: ["product:494102:foil"],
        picture: card.images.full,
      },
    ]);
    expect(new Set(observations.map(({ sourceRecordHash }) => sourceRecordHash)).size).toBe(2);
  });

  it.each([
    ["is only nonfoil", ["None"], "Nonfoil"],
    ["is only foil", ["Silver"], "Foil"],
    ["has several foils and no nonfoil", ["Silver", "Lava"], "Foil"],
    ["has no known finish", undefined, null],
  ])("keeps the one record of a card that %s", async (_case, foilTypes, label) => {
    const observations = await lorcanajson({ foilTypes });
    expect(observations.map(summary)).toEqual([{ ...plain, variant: [null, label], references: ["product:494102"] }]);
  });

  it("gives a foil its own picture when it has one", async () => {
    const images = { ...card.images, fullFoil: "https://images.example/ariel-foil.jpg" };
    const pictures = async (foilTypes: readonly string[]) =>
      (await lorcanajson({ foilTypes, images })).map(({ normalized }) => normalized.imageUrls);
    expect(await pictures(["None", "Silver"])).toEqual([[images.full, images.thumbnail], [images.fullFoil]]);
    expect(await pictures(["None"])).toEqual([[images.full, images.thumbnail]]);
  });

  it("records the card again when an import first learns its finish", async () => {
    const [unnamed] = await lorcanajson({});
    const [named] = await lorcanajson({ foilTypes: ["None", "Silver"] });
    expect(named!.observationId).toBe(unnamed!.observationId);
    expect(named!.sourceRecordHash).not.toBe(unnamed!.sourceRecordHash);
  });

  it("names finishes the TCGplayer printing vocabulary knows", () => {
    expect(catalogCardVariantPrintingKeys("Nonfoil")).toEqual(["normal"]);
    expect(catalogCardVariantPrintingKeys("Foil")).toEqual(["foil"]);
  });

  it("keeps the nonfoil in the candidate it had, joined to Lorcast, and gives the foil its own", async () => {
    const lorcast = await observe(
      createLorcastProviderAdapter({ fetch: respond([lorcastCard]) }),
      lorcastLorcanaCardReferenceSourceObservationMappingContract,
      lorcastUnit,
    );
    const candidatesFor = (observations: readonly CatalogProviderSourceObservationInput[]) =>
      buildCatalogMergeCandidatesFromObservations(observations.map(observationRow), {
        addedAt: "2026-12-23T00:00:00.000Z",
        acceptedScopeMappings: [scopeMapping("lorcanajson", lorcanajsonUnit), scopeMapping("lorcast", lorcastUnit)],
        providerUnitKeyByObservationId: Object.fromEntries(
          observations.map(({ observationId, providerKey }) => [
            observationId,
            providerKey === "lorcast" ? lorcastUnit : lorcanajsonUnit,
          ]),
        ),
      });
    const before = candidatesFor([...(await lorcanajson({})), ...lorcast]);
    const after = candidatesFor([...(await lorcanajson({ foilTypes: ["None", "Silver"] })), ...lorcast]);

    expect(before.candidates).toHaveLength(1);
    expect(after.exclusions).toEqual([]);
    expect(
      after.candidates
        .map(({ candidateId, snapshot }) => ({
          kept: candidateId === before.candidates[0]!.candidateId,
          variant: snapshot.identity.variantKey,
          members: snapshot.membership.map(({ externalKey }) => externalKey).sort(),
          conflicts: snapshot.conflicts,
        }))
        .sort((left, right) => Number(right.kept) - Number(left.kept)),
    ).toEqual([
      { kept: true, variant: null, members: ["card:1", "card:crd_ariel"], conflicts: [] },
      { kept: false, variant: "foil", members: ["card:1:foil"], conflicts: [] },
    ]);
  });
});

function scopeMapping(providerKey: string, unitKey: string) {
  const at = "2026-12-23T00:00:00.000Z";
  return {
    mapping_id: `map_${providerKey}`,
    scope_record_id: "ref_the_first_chapter",
    provider_key: providerKey,
    unit_key: unitKey,
    product_line_id: null,
    series_id: null,
    set_id: providerKey === "lorcast" ? "set_1" : "1",
    set_name: "The First Chapter",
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
}
