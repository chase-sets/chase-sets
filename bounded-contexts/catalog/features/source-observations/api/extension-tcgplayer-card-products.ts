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
  matchCardProducts,
  type CardProductMatches,
  type CatalogCardPrinting,
} from "./providers/tcgplayer/card-product-matching";
import { matchPokemonCardProducts, type PendingFinish } from "./providers/tcgplayer/pokemon-card-product-matching";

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
  const references = (
    await input.db.query<{ external_key: string; catalog_item_id: string }>(
      `SELECT external_key, catalog_item_id FROM catalog_external_catalog_item_references
        WHERE provider_key = $1 AND (catalog_item_id = ANY($2::text[]) OR external_key = ANY($3::text[]))`,
      [
        providerKey,
        printings.map(({ catalogItemId }) => catalogItemId),
        input.post.products.flatMap(({ productId }) => [externalKeyOf(productId), ...sharedKeysOf(productId)]),
      ],
    )
  ).rows;
  const pending =
    game === "pokemon"
      ? (
          await input.db.query<PendingFinish>(
            `SELECT DISTINCT candidate.identity_json->>'collectorNumber' AS "number",
                    candidate.identity_json->>'variantKey' AS "variantKey"
               FROM catalog_merge_candidates candidate
              WHERE candidate.scope_record_id = $1 AND candidate.status <> 'rejected'
                AND candidate.identity_json->>'productForm' = 'single'
                AND candidate.identity_json->>'languageCode' = 'en'
                AND candidate.identity_json->>'collectorNumber' IS NOT NULL
                AND (candidate.status <> 'promoted' OR NOT EXISTS (
                  SELECT 1 FROM catalog_items item WHERE item.catalog_item_id = candidate.applied_catalog_item_id))`,
            [input.scopeRecordId],
          )
        ).rows
      : [];
  const { matches, exclusions } =
    game === "pokemon"
      ? matchPokemonCardProducts({
          products: input.post.products,
          printings,
          pending,
          references: references.map((row) => ({ externalKey: row.external_key, catalogItemId: row.catalog_item_id })),
        })
      : matchByVersion(game, input.post.products, printings, references);
  const { commandHandler } = createAggregateCommandHandler({
    eventStore: input.eventStore,
    codec: createPassthroughDomainEventCodec<CatalogItemEvent>(),
    initialState: () => initialCatalogItemState,
    evolve: evolveCatalogItem,
    decide: (state, command) => {
      // The read model these matches come from may not show a product the Item was given since.
      if (command.type === "LinkExternalCatalogItemReference" && hasAnotherProduct(state, command.externalKey))
        throw new CatalogDomainError("The Catalog Item has another TCGplayer product.");
      return decideCatalogItem(state, command);
    },
  });
  let recorded = 0;
  const refused: CardProductMatches["exclusions"][number][] = [];
  for (const { product, catalogItemId, externalKey } of matches) {
    try {
      const { newEvents } = await commandHandler({
        streamId: `catalog.item-${catalogItemId}`,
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
