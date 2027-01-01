import {
  catalogProviderIntegrationProfileVersions,
  normalizeCatalogProviderSourceObservation,
  scrydexOnePieceCardFixture,
  type CatalogProviderIntegrationProfileVersionRecord,
  type CatalogProviderSourceObservationMappingContract,
} from "@chase-sets/catalog/server";
import type { Fixture } from "./bench";
import { seedCallers } from "./callers";
import { context } from "./catalog-decisions";
import { words } from "./catalog-fixtures";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";

/** Observations of cards, by what stands in the way of their promotion. */
export const observation = {
  /** Its provider says something else of it since it became an item. */
  changed: "obs_promote_changed",
  /** It is an item, and nothing is left to promote. */
  promoted: "obs_promote_promoted",
  /** Nothing stands in its way. */
  fresh: "obs_promote_fresh",
  /** It is the same card as an item that Catalog has. */
  same: "obs_promote_same",
  /** Two items have what its provider calls it. */
  torn: "obs_promote_torn",
  /** Catalog has no record of its set yet. */
  newSet: "obs_promote_new_set",
  /** A card of another game, whose set Catalog does not know either. */
  other: "obs_promote_other",
} as const;

export const set = "synthetic-promoted";

type Services = Readonly<{
  sourceObservations: Readonly<{
    commandHandler: (input: unknown) => Promise<unknown>;
    promoteObservation: (input: unknown) => Promise<unknown>;
  }>;
}>;

const versions = catalogProviderIntegrationProfileVersions as readonly CatalogProviderIntegrationProfileVersionRecord[];

/** What the profile of a provider that is in use makes of a card. */
function mapped(providerKey: string, kind: string, payload: unknown) {
  const version = versions.find(
    (one) =>
      one.providerKey === providerKey && one.active && one.profileKey.includes(kind) && one.executableMappingContract,
  );
  if (!version) throw new Error(`no version of ${providerKey} is in use for ${kind}`);
  const { observation: found, diagnostics } = normalizeCatalogProviderSourceObservation({
    contract: version.executableMappingContract as CatalogProviderSourceObservationMappingContract,
    payload: payload as never,
    observedAt: "2026-10-11T00:00:00.000Z",
  });
  if (!found || diagnostics.length > 0) throw new Error(`a card of ${providerKey} was not mapped`);
  return found;
}

const product = (name: string) => ({ providerKey: "tcgplayer", externalKey: `product:synthetic-${name}` });

/** A Pokemon card without a picture, by its number in its set. */
const pokemon = (
  observationId: string,
  number: string,
  { references = [observationId], illustrator = "Nobody", setId = set, setName = "Synthetic Promoted" } = {},
) =>
  mapped("tcgdex", "pokemon", {
    observationId,
    externalKey: observationId,
    sourceUrl: `https://fixture.invalid/${observationId}`,
    sourceUpdatedAt: "2026-06-01T00:00:00.000Z",
    languageCode: "en",
    card: { name: `Synthetic ${number}`, localId: number, rarity: "Common", illustrator, category: "Pokemon" },
    set: { id: setId, name: setName },
    seriesId: "synthetic",
    seriesName: "Synthetic Series",
    releaseDate: "2023-03-31",
    releaseYear: 2023,
    sourceImageUrls: [],
    variant: {
      key: "standard",
      displayName: "Standard",
      sourceKey: "standard",
      parallelSet: false,
      isPrimaryImage: true,
    },
    variants: ["standard"],
    mergeIdentity: { tcg: "pokemon", setId, cardNumber: number, variant: "standard" },
    externalCatalogItemReferences: references.map(product),
    catalogHashMaterial: { id: `${setId}-${number}`, setId, variant: "standard", illustrator },
    sourcePayload: { provider: "tcgdex", payloadKind: "card-detail", fixtureFlow: "normal" },
    expansionAbbreviation: null,
    expansionCardCount: null,
    expansionParallelSetCardCount: null,
    imageBaseUrl: null,
    imageDisclaimer: null,
  });

/** The same, as it is stored before anything is made of it. */
export const card = (observationId: string, number: string) => {
  const found = pokemon(observationId, number);
  return {
    observation_id: observationId,
    provider_key: found.providerKey,
    external_key: found.externalKey,
    source_url: found.sourceUrl,
    language_code: found.languageCode,
    source_record_hash: found.sourceRecordHash,
    source_updated_at: found.sourceUpdatedAt,
    observed_at: found.observedAt,
    source_profile_key: found.sourceProfileKey,
    source_profile_version: found.sourceProfileVersion,
    source_mapping_fingerprint: found.sourceMappingFingerprint,
    normalized: found.normalized,
    source_payload: found.sourcePayload,
    updated_at: found.observedAt,
  };
};

/** What Catalog starts with, and observations that are ready to be promoted or not. */
export async function seedPromotions(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    const { module } = await import("@chase-sets/catalog");
    if (!module.seed) throw new Error("Catalog has no seed");
    await module.seed(api.pools.catalog, undefined, { enabledDataProfiles: ["catalog-integration-bootstrap"] });
    await api.sync("catalog");
    const { sourceObservations } = api.runtime.services.catalog as unknown as Services;
    const keep = async (...observations: readonly ReturnType<typeof mapped>[]) => {
      for (const { observationId, ...found } of observations)
        await sourceObservations.commandHandler({
          streamId: `catalog.source-observation-${observationId}`,
          command: { type: "RecordSourceObservation", observationId, ...found },
          context,
        });
      await api.sync("catalog");
    };
    const { changed, promoted, fresh, same, torn, newSet, other } = observation;
    await keep(pokemon(changed, "1"), pokemon(promoted, "2"));
    for (const observationId of [changed, promoted]) {
      await sourceObservations.promoteObservation({ observationId, context });
      await api.sync("catalog");
    }
    // An import looks up what Catalog calls the options of a product before it maps the record.
    const { externalProductReferences = [], ...card } = scrydexOnePieceCardFixture as unknown as Readonly<{
      externalProductReferences?: readonly Readonly<{
        selectedOptions?: readonly Readonly<{ dimensionKey: string; optionKey: string }>[];
      }>[];
    }>;
    const optioned = externalProductReferences.map(({ selectedOptions = [], ...reference }) => ({
      ...reference,
      selectedOptions: selectedOptions.map(({ dimensionKey, optionKey }) => ({
        dimensionId: `dim_${dimensionKey}`,
        optionId: `opt_${optionKey}`,
      })),
    }));
    await keep(
      pokemon(changed, "1", { illustrator: "Somebody" }),
      pokemon(fresh, "3"),
      pokemon(same, "1", { references: [changed] }),
      pokemon(torn, "4", { references: [changed, promoted] }),
      pokemon(newSet, "1", { setId: "synthetic-unheard", setName: "Synthetic Unheard" }),
      {
        ...mapped("scrydex", "one-piece-card-print", { ...card, externalProductReferences: optioned }),
        observationId: other,
      },
    );
    return { callers, secrets: [...tokens, words] };
  } finally {
    await api.close();
  }
}
