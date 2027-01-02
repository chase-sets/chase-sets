import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  tcgplayerSharedPrintings,
  tcgplayerSharedProductKey,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemEvent,
} from "../../catalog-items/domain/domain";
import type { TcgplayerSealedProductObservationResult } from "../../operator-session/api/sealed-product-observations";
import type { TcgplayerCardProductObservationPost } from "../../operator-session/domain/extension/card-products/contract";
import {
  promotionReferenceExpressions,
  promotionReferenceItemEventTypes,
  promotionReferencePredicates,
} from "./promotion/promotion-target-indexes";
import {
  groupBy,
  matchCardProducts,
  type CardProductMatches,
  type CatalogCardPrinting,
} from "./providers/tcgplayer/card-product-matching";
import { matchPokemonCardProducts, type KnownFinish } from "./providers/tcgplayer/pokemon-card-product-matching";

const providerKey = "tcgplayer";
const externalKeyOf = (productId: number) => `product:${productId}`;
const sharedKeysOf = (productId: number) =>
  tcgplayerSharedPrintings.map(({ sharedPrinting }) => tcgplayerSharedProductKey(String(productId), sharedPrinting));
const productIdOf = (externalKey: string) => Number(/^product:([1-9]\d*)$/.exec(externalKey)?.[1] ?? 0);

function hasAnotherProduct(state: typeof initialCatalogItemState, externalKey: string): boolean {
  return state.externalCatalogItemReferences.some(
    (held) => held.providerKey === providerKey && held.externalKey.split(":")[1] !== externalKey.split(":")[1],
  );
}

/** The read model a match comes from may not show a product the Item was given since. */
const decideProductLink: typeof decideCatalogItem = (state, command) => {
  if (command.type === "LinkExternalCatalogItemReference" && hasAnotherProduct(state, command.externalKey))
    throw new CatalogDomainError("The Catalog Item has another TCGplayer product.");
  return decideCatalogItem(state, command);
};

/**
 * The Item streams each key is linked on now. The read model moves a key to whichever Item is linked last.
 * Each key is looked up by itself: with one condition over all keys PostgreSQL may read every link there is.
 * Issue: https://github.com/chase-sets/chase-sets/issues/15404
 */
async function linkedStreams(db: PgQueryable, externalKeys: readonly string[]) {
  const { providerKey: provider, externalKey: key } = promotionReferenceExpressions;
  const { rows } = await db.query<{ external_key: string; stream_id: string; event_type: string }>(
    `SELECT asked.external_key, held.stream_id, held.event_type
       FROM unnest($2::text[]) AS asked (external_key)
      CROSS JOIN LATERAL (
        SELECT DISTINCT ON (stream_id) stream_id, event_type
          FROM event_store_events
         WHERE ${promotionReferencePredicates.item} AND ${provider} = $1 AND ${key} = asked.external_key
         ORDER BY stream_id, stream_version DESC
      ) held`,
    [providerKey, externalKeys],
  );
  const [linked] = promotionReferenceItemEventTypes.item;
  return groupBy(
    rows.filter((row) => row.event_type === linked),
    (row) => row.external_key,
  );
}

/** What the read model shows and what it has not reached yet, each link once. */
function withStreamHolders(
  references: readonly Readonly<{ external_key: string; catalog_item_id: string }>[],
  holders: Awaited<ReturnType<typeof linkedStreams>>,
) {
  const all = [
    ...references.map((row) => ({ externalKey: row.external_key, catalogItemId: row.catalog_item_id })),
    ...[...holders.values()].flat().map((row) => ({
      externalKey: row.external_key,
      catalogItemId: row.stream_id.slice("catalog.item-".length),
    })),
  ];
  return [...new Map(all.map((link) => [`${link.externalKey}|${link.catalogItemId}`, link])).values()];
}

/**
 * Gives the Items of one scope the TCGplayer product id of their exact printing. Their own card source has
 * no such id, and the marketplace card adds nothing else, so it becomes a reference on the Item that exists
 * and never an observation or a second Item. The caller owns the transaction and serializes these writes.
 * Issue: https://github.com/chase-sets/chase-sets/issues/14212
 */
export async function linkTcgplayerCardProducts(
  input: Readonly<{
    post: TcgplayerCardProductObservationPost;
    unitKey: string;
    scopeRecordId: string;
    context: EventStoreContext;
    db: PgQueryable;
    eventStore: EventStore;
  }>,
): Promise<TcgplayerSealedProductObservationResult> {
  const game = input.unitKey.split(":")[1]!;
  const printings = (
    await input.db.query<CatalogCardPrinting>(
      `SELECT DISTINCT item.catalog_item_id AS "catalogItemId",
              candidate.proposed_catalog_item_facts_json->>'name' AS "name",
              candidate.identity_json->>'collectorNumber' AS "number",
              candidate.identity_json->>'variantKey' AS "variantKey"
         FROM catalog_merge_candidates candidate
         JOIN catalog_items item ON item.catalog_item_id = candidate.applied_catalog_item_id
        WHERE candidate.scope_record_id = $1 AND candidate.status = 'promoted'
          AND candidate.identity_json->>'productForm' = $2
          AND candidate.identity_json->>'languageCode' = 'en'
          AND candidate.identity_json->>'collectorNumber' IS NOT NULL
          AND candidate.proposed_catalog_item_facts_json->>'name' IS NOT NULL
          AND item.status <> 'archived'`,
      [input.scopeRecordId, game === "pokemon" ? "single" : `${game}-card-print`],
    )
  ).rows;
  const productKeys = input.post.products.flatMap(({ productId }) => [
    externalKeyOf(productId),
    ...sharedKeysOf(productId),
  ]);
  const references = (
    await input.db.query<{ external_key: string; catalog_item_id: string }>(
      `SELECT external_key, catalog_item_id FROM catalog_external_catalog_item_references
        WHERE provider_key = $1 AND (catalog_item_id = ANY($2::text[]) OR external_key = ANY($3::text[]))`,
      [providerKey, printings.map(({ catalogItemId }) => catalogItemId), productKeys],
    )
  ).rows;
  const holders = await linkedStreams(input.db, productKeys);
  // Every finish, promoted or not: one promoted after the read above must still keep its place.
  const knownFinishes =
    game === "pokemon"
      ? (
          await input.db.query<KnownFinish>(
            `SELECT DISTINCT candidate.identity_json->>'collectorNumber' AS "number",
                    candidate.identity_json->>'variantKey' AS "variantKey"
               FROM catalog_merge_candidates candidate
              WHERE candidate.scope_record_id = $1 AND candidate.status <> 'rejected'
                AND candidate.identity_json->>'productForm' = 'single'
                AND candidate.identity_json->>'languageCode' = 'en'
                AND candidate.identity_json->>'collectorNumber' IS NOT NULL`,
            [input.scopeRecordId],
          )
        ).rows
      : [];
  const { matches, exclusions } =
    game === "pokemon"
      ? matchPokemonCardProducts({
          products: input.post.products,
          printings,
          knownFinishes,
          references: withStreamHolders(references, holders),
        })
      : matchByVersion(game, input.post.products, printings, references);
  const { commandHandler } = createAggregateCommandHandler({
    eventStore: input.eventStore,
    codec: createPassthroughDomainEventCodec<CatalogItemEvent>(),
    initialState: () => initialCatalogItemState,
    evolve: evolveCatalogItem,
    decide: decideProductLink,
  });
  const itemsWithAnotherProduct = new Set(
    matches
      .filter(({ product, catalogItemId }) =>
        references.some(
          (held) =>
            held.catalog_item_id === catalogItemId && held.external_key.split(":")[1] !== String(product.productId),
        ),
      )
      .map(({ product, catalogItemId }) => `${catalogItemId}|${product.productId}`),
  );
  let recorded = 0;
  const refused: CardProductMatches["exclusions"][number][] = [];
  for (const { product, catalogItemId, externalKey } of matches) {
    const streamId = `catalog.item-${catalogItemId}`;
    if (holders.get(externalKey)?.some((held) => held.stream_id !== streamId)) {
      refused.push({ product, code: "marketplace-product-on-another-item" });
      continue;
    }
    // Its stream has the key, so there is nothing to decide, unless it has another product too.
    if (holders.has(externalKey) && !itemsWithAnotherProduct.has(`${catalogItemId}|${product.productId}`)) continue;
    try {
      const { newEvents } = await commandHandler({
        streamId,
        command: {
          type: "LinkExternalCatalogItemReference",
          providerKey,
          externalKey,
        },
        context: input.context,
      });
      if (newEvents.length > 0) recorded++;
    } catch (error) {
      // An Item archived since the read model was written takes no link. The set's other cards still do.
      if (!(error instanceof CatalogDomainError)) throw error;
      refused.push({ product, code: "catalog-item-refused" });
    }
  }
  return {
    recorded,
    changed: 0,
    unchanged: matches.length - refused.length - recorded,
    candidateCount: 0,
    exclusions: [...exclusions, ...refused].map(({ product, code }) => ({
      productId: product.productId,
      code,
      label: [product.number, product.productName, product.rarityName].filter(Boolean).join(" / "),
    })),
  };
}

function matchByVersion(
  game: string,
  products: TcgplayerCardProductObservationPost["products"],
  printings: readonly CatalogCardPrinting[],
  references: readonly Readonly<{ external_key: string; catalog_item_id: string }>[],
) {
  const linkedProducts = new Map<string, Set<number>>();
  for (const { external_key: key, catalog_item_id: itemId } of references)
    linkedProducts.set(itemId, (linkedProducts.get(itemId) ?? new Set()).add(productIdOf(key)));
  const { matches, exclusions } = matchCardProducts({
    game,
    products,
    printings,
    linkedProducts,
    linkedItems: new Map(references.map((row) => [productIdOf(row.external_key), row.catalog_item_id])),
  });
  return {
    exclusions,
    matches: matches.map(({ product, printing }) => ({
      product,
      catalogItemId: printing.catalogItemId,
      externalKey: externalKeyOf(product.productId),
    })),
  };
}
