import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { CatalogRuntimeDeps } from "../../../../support/authoring-support/runtime-support";
import {
  buildCatalogAliasCandidate,
  isCatalogAliasPublishable,
  type CatalogAliasCandidate,
} from "../../../alias-equivalence/domain/alias";
import {
  catalogAliasStreamId,
  decideCatalogAlias,
  evolveCatalogAlias,
  initialCatalogAliasState,
  type CatalogAliasEvent,
  type CatalogAliasState,
} from "../../../alias-equivalence/domain/domain";
import { upsertSourceObservationAliasCandidates } from "../../../alias-equivalence/read-model/projection";
import { listPublishableCatalogItemAliases } from "../../../alias-equivalence/read-model/queries";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemEvent,
  type ItemDisplayIdentityResolvedData,
} from "../../../catalog-items/domain/domain";
import { selectDisplayAlias } from "../../../catalog-items/read-model/display-alias-policy";
import {
  catalogItemOwnDisplayIdentity,
  resolveCatalogItemDisplayIdentity,
} from "../../../catalog-items/read-model/display-identity";
import type { SourceObservationState } from "../../domain/domain";
import {
  CATALOG_ALIAS_SOURCE_GOVERNANCE_POLICY_VERSION,
  decideCatalogAliasAcceptance,
} from "../governance/catalog-integration-data-governance";
import { POKEMON_CARD_ENGLISH_NAME_RULE, pokemonCardEnglishName } from "../providers/tcgdex/pokemon-card-english-name";
import { PROMOTION_ALIAS_SYSTEM_ACTOR } from "./provider-promotion-alias-writer";
import { promotionCurrentItem } from "./source-observation-target-exclusion";

const SOURCE_CATEGORY = "species-card-name";
const MAX_ATTEMPTS = 3;

/** Whether the record can state the facts an English card name is taken from. */
export function statesPokemonSpecies({ providerKey, normalized }: SourceObservationState): boolean {
  return (
    providerKey.trim().toLowerCase() === "tcgdex" &&
    normalized?.kind === "pokemon-card" &&
    normalized.languageCode.trim().toLowerCase() === "ja"
  );
}

/**
 * Gives a promoted Japanese Pokemon card the English name its provider's record settles, and publishes
 * the title that shows it, with the Japanese name beside it. Search, the item page and listings take
 * their title from that fact.
 *
 * The name is an alias a person can revoke, and then it stays revoked. Repeating this writes nothing.
 * An Item somebody retitled keeps their words. `cards` are the current records, with their payloads.
 */
export async function publishPokemonEnglishName(input: {
  deps: CatalogRuntimeDeps;
  catalogItemId: string;
  cards: readonly SourceObservationState[];
  context: EventStoreContext;
}): Promise<boolean> {
  const { deps, catalogItemId, cards, context } = input;
  if (cards.length === 0) return false;
  const itemCodec = createPassthroughDomainEventCodec<CatalogItemEvent>();
  const streamId = `catalog.item-${catalogItemId}`;
  for (let attempt = 1; ; attempt += 1) {
    const history = await readCompleteStream(deps.eventStore, { streamId });
    const events = history.map(itemCodec.decode);
    const state = events.reduce(evolveCatalogItem, initialCatalogItemState);
    const item = promotionCurrentItem(state);
    if (!item || (state.status !== "draft" && state.status !== "active")) return false;
    if (!cards.some(({ normalized }) => statedName(normalized) === item.title)) return false;

    const displayAlias = await settleDisplayAlias(input);
    const shown = events.reduce<ItemDisplayIdentityResolvedData | null>(
      (last, event) => (event.type === "catalog.catalog-item.display-identity-resolved" ? event.data : last),
      null,
    );
    // An Item shown by its template's words keeps them. One shown by the words it was imported with,
    // as its neighbours are, keeps that form.
    const identity = shown?.displayTemplateKey
      ? await resolveCatalogItemDisplayIdentity(deps.db, item, displayAlias)
      : catalogItemOwnDisplayIdentity(item, displayAlias);
    if (shown?.displayTemplateKey && identity.resolutionStatus !== "resolved") return false;
    const before = shown ?? catalogItemOwnDisplayIdentity(item);
    if (before.title === identity.title && before.subtitle === identity.subtitle) return false;

    try {
      await deps.eventStore.appendToStream({
        streamId,
        expectedVersion: history.at(-1)!.streamVersion,
        events: decideCatalogItem(state, {
          type: "RecordCatalogItemDisplayIdentity",
          catalogItemId: state.id!,
          languageCode: identity.languageCode,
          title: identity.title,
          subtitle: identity.subtitle,
          displayTemplateKey: identity.templateKey,
          displayTemplateTargetKind: identity.templateTargetKind,
          displayTemplateTargetId: identity.templateTargetId,
          displayIdentityHash: identity.hash,
          resolverVersion: identity.resolverVersion,
          resolvedAt: new Date().toISOString(),
          resolutionStatus: identity.resolutionStatus,
          missingTokens: identity.missingTokens,
        }).map(itemCodec.encode),
        context,
      });
      return true;
    } catch (error) {
      if (attempt === MAX_ATTEMPTS || !isConcurrencyConflict(error)) throw error;
    }
  }
}

/**
 * Records the settled name, revokes an automatic one the provider's record no longer supports, and
 * chooses the alias to show. The alias projection can be behind what was just written.
 */
async function settleDisplayAlias({
  deps,
  catalogItemId,
  cards,
  context,
}: Parameters<typeof publishPokemonEnglishName>[0]) {
  const { commandHandler } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<CatalogAliasEvent>(),
    initialState: (): CatalogAliasState => initialCatalogAliasState,
    evolve: evolveCatalogAlias,
    decide: decideCatalogAlias,
  });
  const candidate = settledCandidate(catalogItemId, cards);
  const published = await listPublishableCatalogItemAliases(deps.db, catalogItemId);
  const others = [];
  for (const row of published) {
    if (row.alias_hash === candidate?.aliasHash) continue;
    if (row.source_category !== SOURCE_CATEGORY || row.review_status !== "auto-accepted") {
      others.push(row);
      continue;
    }
    if (isCatalogAliasPublishable((await readAlias(deps, row.alias_hash)).reviewStatus ?? "pending"))
      await commandHandler({
        streamId: catalogAliasStreamId(row.alias_hash),
        command: {
          type: "RevokeCatalogAlias",
          actor: PROMOTION_ALIAS_SYSTEM_ACTOR,
          reason: "The provider's record no longer settles this name.",
        },
        context,
      });
  }

  let own = candidate ? await readAlias(deps, candidate.aliasHash) : null;
  if (candidate && own?.reviewStatus === null) {
    // The review page finds an alias by this row, so it is there before the alias is.
    await upsertSourceObservationAliasCandidates(deps.db, [candidate], new Date().toISOString());
    own = (
      await commandHandler({
        streamId: catalogAliasStreamId(candidate.aliasHash),
        command: { type: "ProposeCatalogAlias", candidate, actor: PROMOTION_ALIAS_SYSTEM_ACTOR },
        context,
      })
    ).state;
  }

  return selectDisplayAlias([
    ...(candidate && own?.reviewStatus && isCatalogAliasPublishable(own.reviewStatus) ? [candidate] : []),
    ...others.map((row) => ({
      aliasText: row.alias_text,
      normalizedAliasText: row.normalized_alias_text,
      aliasLanguageCode: row.alias_language_code,
      aliasType: row.alias_type,
      confidence: row.confidence,
    })),
  ]);
}

async function readAlias(deps: CatalogRuntimeDeps, aliasHash: string): Promise<CatalogAliasState> {
  const codec = createPassthroughDomainEventCodec<CatalogAliasEvent>();
  const history = await readCompleteStream(deps.eventStore, { streamId: catalogAliasStreamId(aliasHash) });
  return history.map(codec.decode).reduce(evolveCatalogAlias, initialCatalogAliasState);
}

/** Null unless every record that settles a name settles the same one. */
function settledCandidate(
  catalogItemId: string,
  cards: readonly SourceObservationState[],
): CatalogAliasCandidate | null {
  const settled = cards.map((card) => ({ card, name: pokemonCardEnglishName(card.sourcePayload) }));
  const [first] = settled;
  if (!first?.name || settled.some(({ name }) => name?.text !== first.name!.text)) return null;
  const { card, name } = { card: first.card, name: first.name };
  const languageCode = "en";
  const decision = decideCatalogAliasAcceptance({ category: SOURCE_CATEGORY, languageCode });
  return buildCatalogAliasCandidate({
    target: { kind: "catalog-item", targetKey: "card-name", targetId: catalogItemId },
    aliasText: name.text,
    aliasLanguageCode: languageCode,
    sourceLanguageCode: card.languageCode,
    aliasType: "official-equivalent",
    confidence: "high",
    reviewStatus: decision.reviewState,
    provenance: {
      providerKey: card.providerKey,
      observationId: card.id,
      sourceCategory: SOURCE_CATEGORY,
      sourceProfileKey: card.sourceProfileKey,
      sourceProfileVersion: card.sourceProfileVersion,
      mappingFingerprint: card.sourceMappingFingerprint,
    },
    evidence: {
      evidenceKind: "dex-id-and-card-name",
      rule: POKEMON_CARD_ENGLISH_NAME_RULE,
      dexId: [name.dexId],
      suffix: name.suffix,
      sourceCategory: SOURCE_CATEGORY,
      policyVersion: CATALOG_ALIAS_SOURCE_GOVERNANCE_POLICY_VERSION,
      governedReviewState: decision.reviewState,
      governedOfficial: decision.official,
    },
  });
}

function statedName(normalized: SourceObservationState["normalized"]): string | null {
  return normalized?.kind === "pokemon-card" ? normalized.name.trim() : null;
}

function isConcurrencyConflict(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "concurrency_conflict";
}
