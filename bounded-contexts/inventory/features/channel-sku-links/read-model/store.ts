import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  catalogCardVariantProvesPrinting,
  tcgplayerSharedPrinting,
  tcgplayerSharedProductKey,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import type { TcgplayerSkuFacts } from "@chase-sets/tcgplayer-market-observations/sku-facts";
import type { InventorySelectedOptionEntry } from "../../inventory-items/integrations/catalog/versioning";
import {
  channelSkuPrintingConfirmationDimensionId,
  isSamePrinting,
  provesOnlyEdition,
  sameCardNumber,
  type ChannelSkuFormAssertion,
  type ChannelSkuFormEvidence,
  type ChannelSkuRawCandidate,
} from "../domain/resolution";
import {
  completesChannelSkuReviewLook,
  partitionHeldChannelSkus,
  recordChannelSkuReviewPage,
  type ChannelSkuReviewLook,
  type ChannelSkuReviewLookScope,
  type ChannelSkuReviewPageShown,
} from "../domain/review-look";
import { channelSkuTriesBeforeHeld } from "../domain/seller-copy";
import { cardDigitsSql, cardKeySql, cardWordsSql, setWordsSql } from "./card-key";

export type ChannelSkuLinkState = "matching" | "matched" | "needs-you" | "excluded";
export type ChannelSkuListing = Readonly<{
  productLine: string;
  setName: string;
  productName: string;
  number: string;
  condition: string;
}>;

export type ChannelSkuLinkRow = Readonly<{
  accountId: string;
  providerKey: "tcgplayer";
  skuId: string;
  connectionId: string;
  evidenceDigest: string;
  listing: ChannelSkuListing;
  state: ChannelSkuLinkState;
  reason: string | null;
  facts: TcgplayerSkuFacts | null;
  catalogItemId: string | null;
  dimensionId: string | null;
  /** The only options a seller may answer an open question with. */
  questionOptions: readonly string[];
  selectedOptions: readonly InventorySelectedOptionEntry[];
  productId: string | null;
  sellerSelection: readonly InventorySelectedOptionEntry[];
  formEvidence: ChannelSkuFormEvidence | null;
  rawCandidate: ChannelSkuRawCandidate | null;
  sellerMarkedSlab: boolean;
  ignored: boolean;
  attempts: number;
  claimGeneration: number;
  revision: number;
  /** The product the current claim reads because the listing resembles its card; null when Catalog names the SKU itself. */
  candidateProductId: string | null;
  /** Whether this SKU's facts are known already, or there is a TCGplayer product to read them from. */
  readable: boolean;
}>;

type RawRow = Readonly<{
  account_id: string;
  provider_key: "tcgplayer";
  sku_id: string;
  connection_id: string;
  evidence_digest: string;
  listing: ChannelSkuListing;
  state: ChannelSkuLinkState;
  reason: string | null;
  facts: TcgplayerSkuFacts | null;
  catalog_item_id: string | null;
  dimension_id: string | null;
  question_options: string[] | null;
  selected_options: InventorySelectedOptionEntry[] | null;
  product_id: string | null;
  seller_selection: InventorySelectedOptionEntry[] | null;
  form_evidence: ChannelSkuFormEvidence | null;
  raw_candidate: ChannelSkuRawCandidate | null;
  seller_marked_slab: boolean;
  ignored: boolean;
  attempts: number;
  claim_generation: string | number;
  revision: string | number;
  candidate_product_id: string | null;
  readable?: boolean;
}>;

/** How many resembling products of other sets are read for one SKU before it is held out. */
const maxRefusedProducts = 8;
const productKeyPattern = "^product:[1-9][0-9]{0,15}$";

/** Whether a Catalog card's own words name the set the listing is in; never for a listing without one. */
function sameSetSql(link: string): string {
  const set = `NULLIF(${setWordsSql(`${link}.listing->>'setName'`)}, '')`;
  const card = cardWordsSql("coalesce(card.subtitle, '')");
  return `coalesce(position(' ' || ${set} || ' ' in ' ' || ${card} || ' ') > 0, false)`;
}

/**
 * The one active Japanese card with the code of the listing's set (`SV3: Ruler of the Black Flame`) and its
 * number; no row when there is none or several. Most Japanese cards are titled in Japanese only, so their names
 * can't be compared with TCGplayer's. The code is compared within Japanese, where it names another set than in
 * English, and a set name that Catalog gives two codes says nothing.
 */
function japaneseCardSql(link: string): string {
  const setName = `${link}.listing->>'setName'`;
  return `SELECT min(own.catalog_item_id) AS catalog_item_id, min(own.subtitle) AS subtitle, true AS by_set
      FROM inventory_catalog_items AS own
      WHERE ${link}.listing->>'condition' LIKE '% - Japanese' AND position(': ' in ${setName}) > 1
        AND own.language_code = 'ja' AND own.status = 'active'
        AND ${cardDigitsSql("own.card_number")} = ${cardDigitsSql(`${link}.listing->>'number'`)}
        AND EXISTS (SELECT 1 FROM inventory_catalog_card_sets AS card_set
          WHERE card_set.set_code = upper(btrim(split_part(${setName}, ': ', 1)))
            AND card_set.status = 'active' AND 'ja' = ANY(card_set.language_codes)
            AND starts_with(own.subtitle, card_set.name || ' #')
            AND NOT EXISTS (SELECT 1 FROM inventory_catalog_card_sets AS other
              WHERE other.name = card_set.name AND other.set_code <> card_set.set_code
                AND other.status = 'active' AND 'ja' = ANY(other.language_codes)))
      HAVING count(*) = 1`;
}

/**
 * The active Catalog cards a link resembles and has not been refused by, for a SKU Catalog does not
 * reference itself: `FROM` and `WHERE` clauses naming `card` and its TCGplayer `product`. A card is found by
 * its name and number, or a Japanese one by its set's code and number (`japaneseCardSql`). Cards of
 * the listing's own set are always worth a read, so one Catalog adds later is still found; those of
 * other sets only until `maxRefusedProducts` did not list the SKU.
 */
function candidatesSql(link: string): string {
  return `FROM (
      SELECT named.catalog_item_id, named.subtitle, false AS by_set FROM inventory_catalog_items AS named
      WHERE ${cardKeySql("named.title", "named.card_number")} = ${link}.card_key AND named.status = 'active'
      UNION ALL
      ${japaneseCardSql(link)}
    ) AS card
    JOIN inventory_catalog_external_catalog_item_references AS product
      ON product.catalog_item_id = card.catalog_item_id AND product.provider_key = 'tcgplayer'
        AND product.external_key ~ '${productKeyPattern}'
    WHERE substr(product.external_key, 9) <> ALL(${link}.refused_product_ids)
      AND (card.by_set OR cardinality(${link}.refused_product_ids) < ${maxRefusedProducts} OR ${sameSetSql(link)})
      AND NOT EXISTS (SELECT 1 FROM inventory_catalog_external_product_references AS own
        WHERE own.provider_key = 'tcgplayer' AND own.external_key = 'sku:' || ${link}.sku_id)`;
}

/**
 * Whether there is a TCGplayer product to read for a link's SKU: the one product Catalog's own SKU
 * reference names, as `readTcgplayerProductIdsForSkus` does, or that of a card the listing
 * resembles. Without either, a matching SKU is shown as not in the catalog and never handed out. It
 * is decided on every read: once Catalog adds the card, the SKU is due again by itself.
 */
function readableSql(link: string): string {
  return `(${referencedSql(link)} OR EXISTS (SELECT 1 ${candidatesSql(link)}))`;
}

function referencedSql(link: string): string {
  return `(SELECT count(*) = 1 AND bool_and(named_product.external_key ~ '${productKeyPattern}')
    FROM inventory_catalog_external_product_references AS named_sku
    JOIN inventory_catalog_external_catalog_item_references AS named_product
      ON named_product.provider_key = 'tcgplayer' AND named_product.catalog_item_id = named_sku.catalog_item_id
        AND named_product.external_key LIKE 'product:%'
    WHERE named_sku.provider_key = 'tcgplayer' AND named_sku.external_key = 'sku:' || ${link}.sku_id)`;
}

const columns = `account_id, provider_key, sku_id, connection_id, evidence_digest, listing, state, reason, facts,
  catalog_item_id, dimension_id, question_options, selected_options, product_id, seller_selection, form_evidence, raw_candidate, seller_marked_slab, ignored, attempts, claim_generation, revision, candidate_product_id,
  (state <> 'matching' OR facts IS NOT NULL OR ${readableSql("inventory_channel_sku_links")}) AS readable`;

function toRow(row: RawRow): ChannelSkuLinkRow {
  return {
    accountId: row.account_id,
    providerKey: row.provider_key,
    skuId: row.sku_id,
    connectionId: row.connection_id,
    evidenceDigest: row.evidence_digest,
    listing: row.listing,
    state: row.state,
    reason: row.reason,
    facts: row.facts,
    catalogItemId: row.catalog_item_id,
    dimensionId: row.dimension_id,
    questionOptions: row.question_options ?? [],
    selectedOptions: row.selected_options ?? [],
    productId: row.product_id,
    sellerSelection: row.seller_selection ?? [],
    formEvidence: row.form_evidence,
    rawCandidate: row.raw_candidate,
    sellerMarkedSlab: row.seller_marked_slab === true,
    ignored: row.ignored,
    attempts: Number(row.attempts),
    claimGeneration: Number(row.claim_generation),
    revision: Number(row.revision),
    candidateProductId: row.candidate_product_id ?? null,
    readable: row.readable !== false,
  };
}

/**
 * Locks the SKUs' fences for the rest of the caller's transaction, creating any that do not exist
 * yet, in SKU order. Every path that creates a link or commits stock for a SKU takes this lock
 * first, so a link cannot appear between a stock commit's gate and its stock write.
 */
async function lockChannelSkuFences(db: PgQueryable, accountId: string, skuIds: readonly string[]) {
  await db.query(
    `INSERT INTO inventory_channel_sku_fences (account_id, provider_key, sku_id)
     SELECT $1, 'tcgplayer', fence.sku_id FROM unnest($2::text[]) WITH ORDINALITY AS fence(sku_id, position)
     ORDER BY fence.position
     ON CONFLICT (account_id, provider_key, sku_id) DO NOTHING`,
    [accountId, [...skuIds]],
  );
  await db.query(
    `SELECT sku_id FROM inventory_channel_sku_fences
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
     ORDER BY length(sku_id), sku_id
     FOR UPDATE`,
    [accountId, [...skuIds]],
  );
}

function sortedSkuIds(skuIds: Iterable<string>): string[] {
  return [...new Set(skuIds)].sort(compareSku);
}

/**
 * Opens matching work for SKUs that are new or whose row evidence changed. An unchanged SKU keeps
 * its link, answers and attempt history, so each SKU is enriched once per distinct evidence.
 * A changed SKU drops the seller's earlier answers (they answered a different listing) and every
 * result derived from the earlier evidence, but keeps an explicit ignore and the seller's mark that
 * the SKU is a slab (so it is asked about again, never defaulted to raw), and retires any outstanding claim so an answer about earlier evidence can
 * never land, even if the evidence later changes back. Creation and reopening hold the SKUs'
 * fences, so they wait for a stock commit that has gated on the same SKUs, and it for them.
 */
export async function openChannelSkuLinks(
  pool: PgTransactionalPool,
  input: Readonly<{
    accountId: string;
    connectionId: string;
    skus: readonly Readonly<{ skuId: string; evidenceDigest: string; listing: ChannelSkuListing; inStock: boolean }>[];
    /**
     * The channel's admission order of the export these rows came from. An export older than one
     * already noted for the connection opens nothing (null is returned), so a late delivery can
     * never put earlier evidence back over later evidence.
     */
    exportSequence?: string;
    now: string;
  }>,
): Promise<number | null> {
  if (input.skus.length === 0) return 0;
  const skus = [...input.skus].sort((left, right) => compareSku(left.skuId, right.skuId));
  return withPgTransaction(pool, async (db) => {
    if (input.exportSequence !== undefined) {
      // Held until this transaction ends, so a newer export's links wait for these and never the reverse.
      const marked = await db.query(
        `INSERT INTO inventory_channel_sku_listing_marks AS mark (account_id, provider_key, connection_id, export_sequence, updated_at)
         VALUES ($1, 'tcgplayer', $2, $3::bigint, $4)
         ON CONFLICT (account_id, provider_key, connection_id) DO UPDATE SET
           export_sequence = EXCLUDED.export_sequence, updated_at = EXCLUDED.updated_at
         WHERE mark.export_sequence <= EXCLUDED.export_sequence
         RETURNING export_sequence`,
        [input.accountId, input.connectionId, input.exportSequence, input.now],
      );
      if (marked.rows.length === 0) return null;
    }
    await lockChannelSkuFences(
      db,
      input.accountId,
      skus.map((sku) => sku.skuId),
    );
    // A SKU in stock is due 100 years early. That is longer than any SKU waits, and the claims take the
    // earliest due SKU, so every SKU in stock is read before a sold-out one.
    const result = await db.query<{ sku_id: string }>(
      `INSERT INTO inventory_channel_sku_links AS link
         (account_id, provider_key, sku_id, connection_id, evidence_digest, listing, state, next_attempt_at, updated_at)
       SELECT $1, 'tcgplayer', entry.sku_id, $2, entry.evidence_digest, entry.listing, 'matching',
         $4::timestamptz - CASE WHEN entry.in_stock THEN interval '100 years' ELSE interval '0' END, $4
       FROM jsonb_to_recordset($3::jsonb) AS entry(sku_id text, evidence_digest text, listing jsonb, in_stock boolean)
       ON CONFLICT (account_id, provider_key, sku_id) DO UPDATE SET
         connection_id = EXCLUDED.connection_id,
         evidence_digest = EXCLUDED.evidence_digest,
         listing = EXCLUDED.listing,
         state = 'matching', reason = NULL, facts = NULL, catalog_item_id = NULL, dimension_id = NULL,
         question_options = '[]'::jsonb, selected_options = '[]'::jsonb, product_id = NULL,
         seller_selection = '[]'::jsonb, form_evidence = NULL, raw_candidate = NULL,
         candidate_product_id = NULL, refused_product_ids = '{}',
         attempts = 0, claim_generation = link.claim_generation + 1,
         next_attempt_at = EXCLUDED.next_attempt_at, revision = link.revision + 1, updated_at = EXCLUDED.updated_at
       WHERE link.evidence_digest <> EXCLUDED.evidence_digest
       RETURNING sku_id`,
      [
        input.accountId,
        input.connectionId,
        JSON.stringify(
          skus.map((sku) => ({
            sku_id: sku.skuId,
            evidence_digest: sku.evidenceDigest,
            listing: sku.listing,
            in_stock: sku.inStock,
          })),
        ),
        input.now,
      ],
    );
    // One that waits unread from an earlier export moves ahead too, with its evidence, revision and claim
    // as they were. One whose retry or lease has not run out, or that is answered or ignored, stays. So
    // does one tried so often that it counts as held: moved at every export, it could keep the rest waiting.
    const inStock = skus.filter((sku) => sku.inStock).map((sku) => sku.skuId);
    if (inStock.length > 0)
      await db.query(
        `UPDATE inventory_channel_sku_links SET next_attempt_at = next_attempt_at - interval '100 years'
         WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
           AND state = 'matching' AND facts IS NULL AND NOT ignored AND attempts < $4
           AND next_attempt_at <= $3 AND next_attempt_at > $3::timestamptz - interval '100 years'`,
        [input.accountId, inStock, input.now, channelSkuTriesBeforeHeld],
      );
    return result.rows.length;
  });
}

/**
 * The SKUs' links, locked with their fences until the caller's transaction ends. A stock commit
 * reads its gate through this inside the transaction that writes stock, so no link can be created,
 * reopened, answered or ignored between the gate and the stock write.
 */
export async function lockChannelSkuLinks(
  db: PgQueryable,
  input: Readonly<{ accountId: string; skuIds: readonly string[] }>,
): Promise<readonly ChannelSkuLinkRow[]> {
  const skuIds = sortedSkuIds(input.skuIds);
  if (skuIds.length === 0) return [];
  await lockChannelSkuFences(db, input.accountId, skuIds);
  const result = await db.query<RawRow>(
    `SELECT ${columns} FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
     ORDER BY length(sku_id), sku_id
     FOR UPDATE`,
    [input.accountId, skuIds],
  );
  return result.rows.map(toRow);
}

/** The SKUs' links as they stand, without locking; for validation that writes no stock. */
export async function readChannelSkuLinks(
  db: PgQueryable,
  input: Readonly<{ accountId: string; skuIds: readonly string[] }>,
): Promise<readonly ChannelSkuLinkRow[]> {
  const skuIds = sortedSkuIds(input.skuIds);
  if (skuIds.length === 0) return [];
  const result = await db.query<RawRow>(
    `SELECT ${columns} FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])`,
    [input.accountId, skuIds],
  );
  return result.rows.map(toRow);
}

/**
 * Hands out due matching work and pushes each SKU's next attempt past the lease, so a lost
 * connector response is retried after the lease instead of being dispatched twice at once. Each
 * claim moves the SKU's claim generation, which fences the result: once a lapsed lease is claimed
 * again, the earlier claimant's late answer can no longer be applied. Work is
 * account scoped, not connection scoped: SKU facts are the same through any of the seller's paired
 * connections, so a re-paired extension picks up SKUs a previous connection left unfinished. A SKU
 * whose facts are known needs no read and is never handed out (`claimChannelSkuLinksWithFacts`).
 */
export async function claimDueChannelSkuLinks(
  db: PgQueryable,
  input: Readonly<{ accountId: string; limit: number; leaseUntil: string; now: string }>,
): Promise<readonly ChannelSkuLinkRow[]> {
  const result = await db.query<RawRow>(
    `UPDATE inventory_channel_sku_links AS link
     SET attempts = link.attempts + 1, claim_generation = link.claim_generation + 1,
       candidate_product_id = NULL, next_attempt_at = $3, updated_at = $4
     FROM (
       SELECT account_id, provider_key, sku_id FROM inventory_channel_sku_links
       WHERE account_id = $1 AND provider_key = 'tcgplayer'
         AND state = 'matching' AND facts IS NULL AND NOT ignored AND next_attempt_at <= $4
       ORDER BY next_attempt_at, length(sku_id), sku_id
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     ) AS due
     WHERE link.account_id = due.account_id AND link.provider_key = due.provider_key AND link.sku_id = due.sku_id
     RETURNING link.*`,
    [input.accountId, input.limit, input.leaseUntil, input.now],
  );
  return result.rows.map(toRow).sort((left, right) => compareSku(left.skuId, right.skuId));
}

/**
 * The TCGplayer product each SKU belongs to, as the Catalog mirror records it: the SKU's own
 * reference names its Catalog Item, and that item names exactly one TCGplayer product. A SKU the
 * mirror does not reference, or whose item names no product or several, is left out.
 */
export async function readTcgplayerProductIdsForSkus(
  db: PgQueryable,
  skuIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const keys = sortedSkuIds(skuIds).map((skuId) => `sku:${skuId}`);
  if (keys.length === 0) return new Map();
  const result = await db.query<{ sku_key: string; product_keys: string[] }>(
    `SELECT sku.external_key AS sku_key, array_agg(DISTINCT product.external_key) AS product_keys
     FROM inventory_catalog_external_product_references AS sku
     JOIN inventory_catalog_external_catalog_item_references AS product
       ON product.provider_key = 'tcgplayer' AND product.catalog_item_id = sku.catalog_item_id
         AND product.external_key LIKE 'product:%'
     WHERE sku.provider_key = 'tcgplayer' AND sku.external_key = ANY($1::text[])
     GROUP BY sku.external_key`,
    [keys],
  );
  const products = new Map<string, string>();
  for (const row of result.rows) {
    const productId =
      row.product_keys.length === 1 ? /^product:([1-9]\d{0,15})$/.exec(row.product_keys[0]!)?.[1] : null;
    if (productId) products.set(row.sku_key.slice("sku:".length), productId);
  }
  return products;
}

/**
 * Hands out due matching work for one TCGplayer product at a time, so one product-detail read
 * answers all of it: the first due SKU and the other due SKUs that product may list. The product is
 * the one Catalog's SKU reference names, or else that of a card the listing resembles, a card of
 * the listing's own set first. A SKU with no product to read is not handed out: it would spend the
 * connector's turn. Claiming moves attempts and the claim generation exactly as
 * `claimDueChannelSkuLinks` does, and records a resembling product so its answer can be judged.
 */
export async function claimDueChannelSkuLinksForOneProduct(
  pool: PgTransactionalPool,
  input: Readonly<{ accountId: string; limit: number; leaseUntil: string; now: string }>,
): Promise<readonly ChannelSkuLinkRow[]> {
  return withPgTransaction(pool, async (db) => {
    const first = await db.query<{ sku_id: string; catalog_item_id: string | null }>(
      `SELECT link.sku_id, reference.catalog_item_id
       FROM inventory_channel_sku_links AS link
       LEFT JOIN inventory_catalog_external_product_references AS reference
         ON reference.provider_key = 'tcgplayer' AND reference.external_key = 'sku:' || link.sku_id
       WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer'
         AND link.state = 'matching' AND link.facts IS NULL AND NOT link.ignored AND link.next_attempt_at <= $2
         AND ${readableSql("link")}
       -- The due index alone orders this, so the scan stops at the first SKU that can be read.
       ORDER BY link.next_attempt_at
       LIMIT 1
       FOR UPDATE OF link SKIP LOCKED`,
      [input.accountId, input.now],
    );
    const head = first.rows[0];
    if (!head) return [];
    const skuIds = [head.sku_id];
    let candidate: string | null = null;
    if (head.catalog_item_id === null) {
      const candidates = await db.query<{ product_id: string }>(
        `SELECT best.product_id
         FROM inventory_channel_sku_links AS link
         CROSS JOIN LATERAL (
           SELECT substr(product.external_key, 9) AS product_id
           ${candidatesSql("link")}
           ORDER BY card.by_set DESC, ${sameSetSql("link")} DESC, length(product.external_key), product.external_key
           LIMIT 1
         ) AS best
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = $2`,
        [input.accountId, head.sku_id],
      );
      candidate = candidates.rows[0]?.product_id ?? null;
      // The Catalog mirror changed since the SKU was picked: the next claim sees it as it now is.
      if (candidate === null) return [];
    }
    if (input.limit > 1 && candidate !== null) {
      const siblings = await db.query<{ sku_id: string }>(
        `SELECT link.sku_id
         FROM inventory_channel_sku_links AS link
         JOIN inventory_channel_sku_links AS head
           ON head.account_id = link.account_id AND head.provider_key = link.provider_key AND head.sku_id = $3
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id <> $3
           AND link.state = 'matching' AND link.facts IS NULL AND NOT link.ignored AND link.next_attempt_at <= $2
           AND link.card_key = head.card_key AND link.listing->>'setName' = head.listing->>'setName'
           AND EXISTS (SELECT 1 ${candidatesSql("link")} AND product.external_key = 'product:' || $4::text)
         ORDER BY length(link.sku_id), link.sku_id
         LIMIT $5
         FOR UPDATE OF link SKIP LOCKED`,
        [input.accountId, input.now, head.sku_id, candidate, input.limit - 1],
      );
      skuIds.push(...siblings.rows.map((row) => row.sku_id));
    } else if (input.limit > 1) {
      const siblings = await db.query<{ sku_id: string }>(
        `SELECT link.sku_id
         FROM inventory_channel_sku_links AS link
         JOIN inventory_catalog_external_product_references AS reference
           ON reference.provider_key = 'tcgplayer' AND reference.external_key = 'sku:' || link.sku_id
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id <> $3
           AND link.state = 'matching' AND link.facts IS NULL AND NOT link.ignored AND link.next_attempt_at <= $2
           AND reference.catalog_item_id = $4
         ORDER BY length(link.sku_id), link.sku_id
         LIMIT $5
         FOR UPDATE OF link SKIP LOCKED`,
        [input.accountId, input.now, head.sku_id, head.catalog_item_id, input.limit - 1],
      );
      skuIds.push(...siblings.rows.map((row) => row.sku_id));
    }
    const result = await db.query<RawRow>(
      `UPDATE inventory_channel_sku_links AS link
       SET attempts = link.attempts + 1, claim_generation = link.claim_generation + 1,
         candidate_product_id = $5, next_attempt_at = $3, updated_at = $4
       WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[])
       RETURNING link.*`,
      [input.accountId, skuIds, input.leaseUntil, input.now, candidate],
    );
    return result.rows.map(toRow).sort((left, right) => compareSku(left.skuId, right.skuId));
  });
}

/** Whether the account has any channel SKU link at all. */
export async function hasChannelSkuLinks(db: PgQueryable, accountId: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM inventory_channel_sku_links WHERE account_id = $1 AND provider_key = 'tcgplayer' LIMIT 1`,
    [accountId],
  );
  return result.rows.length > 0;
}

/**
 * Hands out due matching work whose SKU facts are already known: a seller's answer or a Catalog
 * change reopened the link, and only the match has to be worked out again, without another
 * TCGplayer read. It is leased and fenced by claim generation as `claimDueChannelSkuLinks` does.
 */
export async function claimChannelSkuLinksWithFacts(
  db: PgQueryable,
  input: Readonly<{ limit: number; leaseUntil: string; now: string }>,
): Promise<readonly ChannelSkuLinkRow[]> {
  const result = await db.query<RawRow>(
    `UPDATE inventory_channel_sku_links AS link
     SET attempts = link.attempts + 1, claim_generation = link.claim_generation + 1,
       candidate_product_id = NULL, next_attempt_at = $2, updated_at = $3
     FROM (
       SELECT account_id, provider_key, sku_id FROM inventory_channel_sku_links
       WHERE state = 'matching' AND facts IS NOT NULL AND NOT ignored AND next_attempt_at <= $3
       ORDER BY next_attempt_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     ) AS due
     WHERE link.account_id = due.account_id AND link.provider_key = due.provider_key AND link.sku_id = due.sku_id
     RETURNING link.*`,
    [input.limit, input.leaseUntil, input.now],
  );
  return result.rows.map(toRow);
}

/** Forgets stored facts that can no longer be read as facts, so the connector reads the SKU again. */
export async function forgetChannelSkuFacts(
  db: PgQueryable,
  input: Readonly<{ accountId: string; skuId: string; revision: number; claimGeneration: number; now: string }>,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE inventory_channel_sku_links
     SET facts = NULL, attempts = 0, next_attempt_at = $5, claim_generation = claim_generation + 1,
       revision = revision + 1, updated_at = $5
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3 AND state = 'matching'
       AND claim_generation = $4`,
    [input.accountId, input.skuId, input.revision, input.claimGeneration, input.now],
  );
  return (result.rowCount ?? 0) === 1;
}

/** Whether any of the account's SKUs with a product to read is still waiting to be read, due now or later. */
export async function hasMatchingChannelSkuLinks(db: PgQueryable, accountId: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM inventory_channel_sku_links AS link
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'matching' AND link.facts IS NULL
       AND NOT link.ignored AND ${readableSql("link")}
     LIMIT 1`,
    [accountId],
  );
  return result.rows.length > 0;
}

export async function readChannelSkuLink(
  db: PgQueryable,
  input: Readonly<{ accountId: string; skuId: string }>,
): Promise<ChannelSkuLinkRow | null> {
  const result = await db.query<RawRow>(
    `SELECT ${columns} FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2`,
    [input.accountId, input.skuId],
  );
  return result.rows[0] ? toRow(result.rows[0]) : null;
}

export type ChannelSkuLinkWrite =
  | Readonly<{
      state: "matched";
      facts: TcgplayerSkuFacts;
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly InventorySelectedOptionEntry[];
      formEvidence: ChannelSkuFormEvidence | null;
    }>
  | Readonly<{
      state: "needs-you";
      facts: TcgplayerSkuFacts;
      reason: string;
      catalogItemId: string;
      dimensionId: string;
      questionOptions: readonly string[];
      selectedOptions: readonly InventorySelectedOptionEntry[];
      rawCandidate: ChannelSkuRawCandidate | null;
    }>
  | Readonly<{
      state: "excluded";
      facts: TcgplayerSkuFacts | null;
      reason: string;
      /** The Catalog Item the facts were checked against, when there was one. */
      catalogItemId?: string | null;
    }>;

/**
 * Writes a resolution only over the exact revision it was computed from, so a concurrent changed
 * export or seller answer wins and this result is dropped rather than applied to stale evidence.
 * A connector result also names its claim, and lands only while that claim is the newest one.
 */
export async function writeChannelSkuResolution(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    skuId: string;
    revision: number;
    write: ChannelSkuLinkWrite;
    sellerSelection?: readonly InventorySelectedOptionEntry[];
    claimGeneration?: number;
    /** The seller answered this SKU's form with a slab; only starting the SKU over clears the mark. */
    markSlab?: boolean;
    /** The seller started the SKU over: an earlier mark is taken back with their answers. */
    forgetSlab?: boolean;
    now: string;
  }>,
): Promise<boolean> {
  const { write } = input;
  const result = await db.query(
    `UPDATE inventory_channel_sku_links SET
       state = $4, reason = $5, facts = $6::jsonb, catalog_item_id = $7, dimension_id = $8,
       selected_options = $9::jsonb, product_id = $10,
       seller_selection = COALESCE($11::jsonb, seller_selection),
       question_options = $14::jsonb, form_evidence = $15::jsonb, raw_candidate = $16::jsonb,
       seller_marked_slab = (seller_marked_slab AND NOT $18::boolean) OR $17::boolean,
       revision = revision + 1, updated_at = $12
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3
       AND ($13::bigint IS NULL OR (state = 'matching' AND claim_generation = $13::bigint))`,
    [
      input.accountId,
      input.skuId,
      input.revision,
      write.state,
      write.state === "matched" ? null : write.reason,
      write.facts === null ? null : JSON.stringify(write.facts),
      write.state === "excluded" ? (write.catalogItemId ?? null) : write.catalogItemId,
      write.state === "needs-you" ? write.dimensionId : null,
      JSON.stringify(write.state === "excluded" ? [] : write.selectedOptions),
      write.state === "matched" ? write.productId : null,
      input.sellerSelection ? JSON.stringify(input.sellerSelection) : null,
      input.now,
      input.claimGeneration ?? null,
      JSON.stringify(write.state === "needs-you" ? write.questionOptions : []),
      write.state === "matched" && write.formEvidence ? JSON.stringify(write.formEvidence) : null,
      write.state === "needs-you" && write.rawCandidate ? JSON.stringify(write.rawCandidate) : null,
      input.markSlab === true,
      input.forgetSlab === true,
    ],
  );
  return (result.rowCount ?? 0) === 1;
}

export type ChannelSkuFormAssertionRow = Readonly<{
  assertion: ChannelSkuFormAssertion | null;
  assertedAt: string | null;
  revision: number;
}>;

type RawAssertion = Readonly<{
  assertion: ChannelSkuFormAssertion | null;
  asserted_at: Date | string | null;
  revision: string | number;
}>;

function toAssertion(row: RawAssertion | undefined): ChannelSkuFormAssertionRow {
  if (!row) return { assertion: null, assertedAt: null, revision: 0 };
  return {
    assertion: row.assertion,
    assertedAt: row.asserted_at === null ? null : new Date(row.asserted_at).toISOString(),
    revision: Number(row.revision),
  };
}

/** True when the statement is still the one read at `revision` (0 is never answered, before or after its row exists). */
function sameAssertion(current: ChannelSkuFormAssertionRow, revision: number): boolean {
  return current.revision === revision || (revision === 0 && current.assertion === null && current.revision === 1);
}

/** The seller's form statement as it stands; revision 0 means never answered. */
export async function readChannelSkuFormAssertion(
  db: PgQueryable,
  accountId: string,
): Promise<ChannelSkuFormAssertionRow> {
  const result = await db.query<RawAssertion>(
    `SELECT assertion, asserted_at, revision FROM inventory_channel_sku_form_assertions
     WHERE account_id = $1 AND provider_key = 'tcgplayer'`,
    [accountId],
  );
  return toAssertion(result.rows[0]);
}

/**
 * Locks the seller's form statement for the rest of the caller's transaction, creating it
 * unanswered first so a statement made concurrently cannot slip past an absent row.
 */
async function lockChannelSkuFormAssertion(
  db: PgQueryable,
  accountId: string,
  mode: "share" | "update",
  now: string,
): Promise<ChannelSkuFormAssertionRow> {
  await db.query(
    `INSERT INTO inventory_channel_sku_form_assertions (account_id, provider_key, updated_at)
     VALUES ($1, 'tcgplayer', $2) ON CONFLICT (account_id, provider_key) DO NOTHING`,
    [accountId, now],
  );
  const result = await db.query<RawAssertion>(
    `SELECT assertion, asserted_at, revision FROM inventory_channel_sku_form_assertions
     WHERE account_id = $1 AND provider_key = 'tcgplayer' FOR ${mode === "share" ? "SHARE" : "UPDATE"}`,
    [accountId],
  );
  return toAssertion(result.rows[0]);
}

/**
 * The seller stocks a graded unit of the Catalog Item: evidence that a SKU of it may be a slab.
 * `account` and `item` are SQL expressions, so the same check runs per link inside a bulk
 * statement and for one SKU with bound parameters.
 */
function gradedStockSql(account: string, item: string): string {
  return `EXISTS (
    SELECT 1 FROM inventory_items AS graded_item
    WHERE graded_item.account_id = ${account} AND graded_item.catalog_catalog_item_id = ${item}
      AND graded_item.graded_card IS NOT NULL AND graded_item.total_quantity > 0)`;
}

/**
 * The one check for whether a link may resolve to Raw on the seller's account-level statement: not
 * when the seller marked the SKU as a slab, and, unless the statement says every listing is raw,
 * not when they stock a graded unit of its card. Enrichment, the bulk confirm and every change
 * between raw statements apply it, each while holding the statement row, so none of them can stock
 * a possible slab as raw.
 */
const mayBeSlabSql = (assertion: ChannelSkuFormAssertion | null) =>
  assertion === "all-raw"
    ? "link.seller_marked_slab"
    : `(link.seller_marked_slab OR ${gradedStockSql("link.account_id", "link.catalog_item_id")})`;

/** Whether the seller stocks a graded unit of the Catalog Item, read on the caller's client. */
export async function holdsGradedChannelSkuUnit(
  db: PgQueryable,
  input: Readonly<{ accountId: string; catalogItemId: string }>,
): Promise<boolean> {
  const result = await db.query<{ held: boolean }>(`SELECT ${gradedStockSql("$1", "$2")} AS held`, [
    input.accountId,
    input.catalogItemId,
  ]);
  return result.rows[0]?.held === true;
}

/** The Catalog Item evidence a resolution was computed from, beyond its product schema. */
export type ChannelSkuCatalogEvidence = Readonly<{
  catalogItemId: string;
  languageCode: string;
  cardVariant: string | null;
  cardNumber: string | null;
}>;

/**
 * Whether a link's printing is settled on the card it names: it is matched, or will be once the seller
 * says their listings are raw, or the seller confirmed it. One that asks about its printing again
 * confirmed it for another card. `selection` and `dimension` are the bound values of
 * `printingConfirmationValues`.
 */
const settledPrintingSql = (link: string, selection: string, dimension: string) =>
  `(${link}.state = 'matched' OR ${link}.raw_candidate IS NOT NULL
      OR (${link}.seller_selection @> ${selection}::jsonb AND ${link}.dimension_id IS DISTINCT FROM ${dimension}))`;
const printingConfirmationValues = [
  JSON.stringify([{ dimensionId: channelSkuPrintingConfirmationDimensionId }]),
  channelSkuPrintingConfirmationDimensionId,
] as const;

/** Why a card cannot take the printing of the SKU being confirmed. */
export type ChannelSkuPrintingRefusal = "another-printing" | "still-matching" | "other-stock";

/**
 * A card without a printing of its own can stand for one printing only, so the seller's first SKU
 * that is settled on it, by them or by the card itself, settles it for their other SKUs of the card:
 * one of another printing is refused, also once the first is set aside, since its stock can be on the
 * card already. `alone` is asked of
 * an answer given for many SKUs at once. It also refuses a card with an open SKU of another printing
 * or one not read yet, and a card with stock that no matched SKU accounts for, whose printing nobody
 * knows. The caller holds the card's printing lock, so two printings are never confirmed together.
 */
async function printingRefusal(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    catalogItemId: string;
    cardNumber: string | null;
    skuId: string;
    printing: string;
    alone: boolean;
  }>,
): Promise<ChannelSkuPrintingRefusal | null> {
  const sku = [input.accountId, input.catalogItemId, input.skuId] as const;
  const confirmed = settledPrintingSql("link", "$4", "$5");
  const placed = await db.query<{ printing: string | null; confirmed: boolean }>(
    `SELECT link.facts->>'printing' AS printing,
       ${confirmed} AS confirmed
     FROM inventory_channel_sku_links AS link
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.catalog_item_id = $2
       AND link.sku_id <> $3 AND link.state IN ('matched', 'needs-you')
       AND (NOT link.ignored OR ${confirmed})`,
    [...sku, ...printingConfirmationValues],
  );
  const differs = (row: Readonly<{ printing: string | null }>) =>
    row.printing !== null && !isSamePrinting(row.printing, input.printing);
  if (placed.rows.some((row) => differs(row) && (row.confirmed || input.alone))) return "another-printing";
  if (!input.alone) return null;
  // The SKUs still being matched that may be this card: Catalog, their own facts or the product being
  // read for them says so, or their name does and their number could be the card's. What names the card
  // is read once, not for each of what can be thousands of links.
  const open = await db.query<{ printing: string | null; named: boolean; number: string | null }>(
    `WITH product AS MATERIALIZED (
       SELECT split_part(external_key, ':', 2) AS id FROM inventory_catalog_external_catalog_item_references
       WHERE provider_key = 'tcgplayer' AND catalog_item_id = $2 AND external_key LIKE 'product:%'
     ), open AS (
       SELECT link.*, ('sku:' || link.sku_id IN (SELECT external_key FROM inventory_catalog_external_product_references
             WHERE provider_key = 'tcgplayer' AND catalog_item_id = $2)
           OR coalesce(link.facts->>'productId', link.candidate_product_id, '') IN (SELECT id FROM product)) AS named
       FROM inventory_channel_sku_links AS link
       WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'matching'
         AND link.sku_id <> $3 AND NOT link.ignored
     )
     SELECT DISTINCT link.facts->>'printing' AS printing, link.named, link.listing->>'number' AS number
     FROM open AS link
     WHERE link.named OR (link.facts IS NULL
       AND (link.listing->>'condition' LIKE '% - Japanese'
         OR link.card_key = (SELECT ${cardKeySql("item.title", "item.card_number")} FROM inventory_catalog_items AS item
           WHERE item.catalog_item_id = $2))
       AND EXISTS (SELECT 1 ${candidatesSql("link")} AND card.catalog_item_id = $2))`,
    [...sku],
  );
  const matching = open.rows.filter((row) => row.named || sameCardNumber(row.number, input.cardNumber));
  if (matching.some(differs)) return "another-printing";
  if (matching.some((row) => row.printing === null)) return "still-matching";
  const stock = await db.query<{ held: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM inventory_items AS item
       WHERE item.account_id = $1 AND item.catalog_catalog_item_id = $2 AND item.total_quantity > 0
         AND NOT EXISTS (SELECT 1 FROM inventory_channel_sku_links AS link
           WHERE link.account_id = item.account_id AND link.provider_key = 'tcgplayer'
             AND link.catalog_item_id = item.catalog_catalog_item_id AND link.state = 'matched'
             AND link.product_id = item.product_id)) AS held`,
    [input.accountId, input.catalogItemId],
  );
  return stock.rows[0]?.held === true ? "other-stock" : null;
}

/**
 * Writes a resolution that was computed against the given form statement, holding that statement
 * so it cannot change until the write commits. A statement changed since the resolution was
 * computed refuses the write; the caller resolves again. A raw match on the statement is
 * rechecked on the same client while the statement is held: graded stock that arrived after the
 * caller read it refuses the write too, and the caller resolves again with it. The Catalog Item's
 * card evidence is held the same way (statement first, then the item): Catalog changing it since
 * the caller read it refuses the write, and a change that commits after this write reopens the link.
 * A confirmed printing, and one only its card settles, is checked against the card's other SKUs
 * (`printingRefusal`) under the card's printing lock, which is taken between the statement and the item.
 */
export async function writeChannelSkuResolutionUnderAssertion(
  pool: PgTransactionalPool,
  input: Parameters<typeof writeChannelSkuResolution>[1] &
    Readonly<{
      assertionRevision: number;
      catalogEvidence?: ChannelSkuCatalogEvidence | null;
      /**
       * The printing the seller confirms with this write or did before, or that the card settles, and
       * whether the card may have no other at all.
       */
      printingConfirmation?: Readonly<{ printing: string; alone: boolean }>;
    }>,
): Promise<
  "written" | "stale" | "assertion-changed" | "graded-stock-changed" | "catalog-changed" | ChannelSkuPrintingRefusal
> {
  return withPgTransaction(pool, async (db) => {
    const current = await lockChannelSkuFormAssertion(db, input.accountId, "share", input.now);
    if (!sameAssertion(current, input.assertionRevision)) return "assertion-changed";
    const confirmation = input.printingConfirmation;
    if (confirmation && input.catalogEvidence) {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `inventory.channel-sku-printing:${input.accountId}:${input.catalogEvidence.catalogItemId}`,
      ]);
    }
    if (input.catalogEvidence) {
      const evidence = input.catalogEvidence;
      const item = await db.query<{
        language_code: string;
        card_variant: string | null;
        card_number: string | null;
      }>(
        `SELECT language_code, card_variant, card_number FROM inventory_catalog_items
         WHERE catalog_item_id = $1 FOR SHARE`,
        [evidence.catalogItemId],
      );
      const row = item.rows[0];
      if (
        !row ||
        row.language_code !== evidence.languageCode ||
        row.card_variant !== evidence.cardVariant ||
        row.card_number !== evidence.cardNumber
      ) {
        return "catalog-changed";
      }
    }
    const { write } = input;
    if (
      write.state === "matched" &&
      write.formEvidence?.source === "seller-confirmed-raw" &&
      write.formEvidence.assertion !== "all-raw" &&
      (await holdsGradedChannelSkuUnit(db, { accountId: input.accountId, catalogItemId: write.catalogItemId }))
    ) {
      return "graded-stock-changed";
    }
    if (confirmation && write.state !== "excluded") {
      const refusal = await printingRefusal(db, {
        accountId: input.accountId,
        catalogItemId: write.catalogItemId,
        cardNumber: input.catalogEvidence?.cardNumber ?? null,
        skuId: input.skuId,
        ...confirmation,
      });
      if (refusal) return refusal;
    }
    return (await writeChannelSkuResolution(db, input)) ? "written" : "stale";
  });
}

/**
 * A SKU asked whether it is raw or a slab which the seller neither marked as a slab nor set aside:
 * `all-raw` has answered it.
 */
const askedFormSql = "state = 'needs-you' AND reason = 'choose-form' AND NOT seller_marked_slab AND NOT ignored";

/**
 * Puts the SKUs among `skuIds` that `all-raw` has answered back to matching, from the facts already
 * read. What the seller answered besides, such as a confirmed printing, stays and is matched with.
 */
async function reopenAskedForms(
  db: PgQueryable,
  accountId: string,
  skuIds: readonly string[],
  now: string,
): Promise<number> {
  const result = await db.query(
    `UPDATE inventory_channel_sku_links SET
       state = 'matching', reason = NULL, catalog_item_id = NULL, dimension_id = NULL,
       question_options = '[]'::jsonb, selected_options = '[]'::jsonb, form_evidence = NULL, raw_candidate = NULL,
       attempts = 0, claim_generation = claim_generation + 1, next_attempt_at = $3,
       revision = revision + 1, updated_at = GREATEST(updated_at, $3::timestamptz)
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[]) AND ${askedFormSql}`,
    [accountId, [...skuIds], now],
  );
  return result.rowCount ?? 0;
}

/**
 * Takes back the questions `all-raw` has answered that were asked before it did, or by a release that
 * asked about a card the seller also stocks graded. Nothing is taken back under any other statement.
 */
export async function reopenRawChannelSkuForms(
  pool: PgTransactionalPool,
  input: Readonly<{ accountId: string; now: string }>,
): Promise<number> {
  const asked = await pool.query<{ sku_id: string }>(
    `SELECT sku_id FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND ${askedFormSql}
       AND EXISTS (SELECT 1 FROM inventory_channel_sku_form_assertions AS statement
         WHERE statement.account_id = $1 AND statement.provider_key = 'tcgplayer' AND statement.assertion = 'all-raw')`,
    [input.accountId],
  );
  const skuIds = sortedSkuIds(asked.rows.map((row) => row.sku_id));
  if (skuIds.length === 0) return 0;
  return withPgTransaction(pool, async (db) => {
    // The statement can have changed since, and these may be questions asked under the new one.
    const statement = await lockChannelSkuFormAssertion(db, input.accountId, "share", input.now);
    if (statement.assertion !== "all-raw") return 0;
    await lockChannelSkuFences(db, input.accountId, skuIds);
    return reopenAskedForms(db, input.accountId, skuIds, input.now);
  });
}

/**
 * Changes the seller's form statement and moves every link it decides, in one transaction under
 * the SKUs' fences, so a stock commit sees either the old links or the new ones. A raw statement
 * turns every SKU held on it into its raw Product (or reopens it for matching, from the facts it
 * already has, when it had none);
 * a change between raw statements renews the evidence of every link the statement matched.
 * In both, a link that may be a slab (`mayBeSlabSql`) is asked about itself instead
 * (`choose-form`) and loses any raw Product. `all-raw` also takes back every such question but those
 * of SKUs the seller marked (`reopenRawChannelSkuForms`). Leaving a raw statement puts every link it
 * matched back on the account-level question. Each moved link gets a fresh claim generation, so no in-flight enrichment answer can land on it.
 *
 * `raw-except-marked` confirms only what this reviewer was shown: it names their look
 * (`domain/review-look.ts`), refused (`unseen`) unless the look is theirs, under this statement,
 * and reached the list's last page. A held SKU the look did not show, or one that changed since,
 * is asked about by itself in Needs you instead. An ignored SKU is never moved by a raw
 * statement; it is asked about by itself once the seller includes it again.
 */
export async function setChannelSkuFormAssertion(
  pool: PgTransactionalPool,
  input: Readonly<{
    accountId: string;
    assertion: ChannelSkuFormAssertion | null;
    expectedRevision: number;
    actorId: string;
    /** For `raw-except-marked`: the reviewer's look through the SKUs held on the question. */
    lookId?: string | null;
    now: string;
  }>,
): Promise<
  | Readonly<{ kind: "saved"; revision: number; moved: number }>
  | Readonly<{ kind: "refused"; reason: "changed" | "unseen" }>
> {
  return withPgTransaction(pool, async (db) => {
    const current = await lockChannelSkuFormAssertion(db, input.accountId, "update", input.now);
    if (!sameAssertion(current, input.expectedRevision)) return { kind: "refused", reason: "changed" } as const;
    let seen: Readonly<Record<string, number>> | null = null;
    if (input.assertion === "raw-except-marked") {
      const look = input.lookId
        ? await readChannelSkuReviewLook(db, { accountId: input.accountId, lookId: input.lookId, now: input.now })
        : null;
      const scope = { accountId: input.accountId, actorId: input.actorId, assertionRevision: current.revision };
      if (!look || !completesChannelSkuReviewLook(look, scope)) return { kind: "refused", reason: "unseen" } as const;
      seen = look.seen;
    }
    const wasRaw = current.assertion === "all-raw" || current.assertion === "raw-except-marked";
    const nowRaw = input.assertion === "all-raw" || input.assertion === "raw-except-marked";
    const affected = nowRaw === wasRaw ? (nowRaw ? "confirmed-raw" : null) : nowRaw ? "held-on-form" : "confirmed-raw";
    // Leaving a raw statement also takes back what its answer asked about one by one.
    const condition =
      affected === "held-on-form"
        ? "state = 'needs-you' AND reason = 'confirm-raw-listings'"
        : wasRaw && !nowRaw
          ? "((state = 'matched' AND form_evidence->>'source' = 'seller-confirmed-raw') OR (state = 'needs-you' AND reason = 'choose-form'))"
          : "state = 'matched' AND form_evidence->>'source' = 'seller-confirmed-raw'";
    const allRaw = input.assertion === "all-raw";
    const skuIds =
      affected === null
        ? []
        : sortedSkuIds(
            (
              await db.query<{ sku_id: string }>(
                `SELECT sku_id FROM inventory_channel_sku_links
                 WHERE account_id = $1 AND provider_key = 'tcgplayer'
                   AND (${condition}${allRaw ? ` OR (${askedFormSql})` : ""})`,
                [input.accountId],
              )
            ).rows.map((row) => row.sku_id),
          );
    if (skuIds.length > 0) await lockChannelSkuFences(db, input.accountId, skuIds);
    // With the fences and the held rows locked, no SKU can be included again or change between
    // this read and the moves below.
    const parts =
      affected === "held-on-form"
        ? partitionHeldChannelSkus(
            (
              await db.query<{ sku_id: string; revision: string; ignored: boolean }>(
                `SELECT sku_id, revision, ignored FROM inventory_channel_sku_links
                 WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
                   AND state = 'needs-you' AND reason = 'confirm-raw-listings'
                 ORDER BY length(sku_id), sku_id
                 FOR UPDATE`,
                [input.accountId, skuIds],
              )
            ).rows.map((row) => ({ skuId: row.sku_id, revision: Number(row.revision), ignored: row.ignored })),
            seen,
          )
        : { confirm: [], ask: [], unseen: [] };
    // A listing held after the reviewer's look (or anywhere they did not page to) refuses "the rest
    // are raw" until they have seen it; nothing has changed yet, and their look stays theirs.
    if (parts.unseen.length > 0) return { kind: "refused", reason: "unseen" } as const;
    if (input.lookId && seen !== null)
      await db.query("DELETE FROM inventory_channel_sku_review_looks WHERE look_id = $1", [input.lookId]);
    const updated = await db.query<{ revision: string }>(
      `UPDATE inventory_channel_sku_form_assertions
       SET assertion = $2, asserted_at = CASE WHEN $2::text IS NULL THEN NULL ELSE $3::timestamptz END,
         asserted_by = CASE WHEN $2::text IS NULL THEN NULL ELSE $4 END, revision = revision + 1, updated_at = $3
       WHERE account_id = $1 AND provider_key = 'tcgplayer'
       RETURNING revision`,
      [input.accountId, input.assertion, input.now, input.actorId],
    );
    const revision = Number(updated.rows[0]!.revision);
    if (affected === null || skuIds.length === 0) return { kind: "saved", revision, moved: 0 } as const;
    if (affected === "held-on-form") {
      // What changed after the reviewer saw it is asked about by itself.
      const changed = await db.query(
        `UPDATE inventory_channel_sku_links AS link SET
           reason = 'choose-form', raw_candidate = NULL,
           claim_generation = link.claim_generation + 1, revision = link.revision + 1, updated_at = $3
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[])
           AND link.state = 'needs-you' AND link.reason = 'confirm-raw-listings' AND NOT link.ignored`,
        [input.accountId, [...parts.ask], input.now],
      );
      // Stock can change after a SKU was enriched, so a cached raw Product is never promoted
      // without rechecking, under the fences, that nothing suggests this SKU is a slab.
      const asked = await db.query(
        `UPDATE inventory_channel_sku_links AS link SET
           reason = 'choose-form', raw_candidate = NULL,
           claim_generation = link.claim_generation + 1, revision = link.revision + 1, updated_at = $3
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[])
           AND link.state = 'needs-you' AND link.reason = 'confirm-raw-listings' AND NOT link.ignored
           AND ${mayBeSlabSql(input.assertion)}`,
        [input.accountId, [...parts.confirm], input.now],
      );
      const promoted = await db.query(
        `UPDATE inventory_channel_sku_links SET
         state = CASE WHEN raw_candidate IS NULL THEN 'matching' ELSE 'matched' END,
         reason = NULL,
         product_id = raw_candidate->>'productId',
         selected_options = COALESCE(raw_candidate->'selectedOptions', '[]'::jsonb),
         form_evidence = CASE WHEN raw_candidate IS NULL THEN NULL ELSE jsonb_build_object(
           'source', 'seller-confirmed-raw', 'assertion', $3::text, 'assertedAt', $4::text,
           'dimensionId', dimension_id, 'optionIds', question_options) END,
         catalog_item_id = CASE WHEN raw_candidate IS NULL THEN NULL ELSE catalog_item_id END,
         dimension_id = NULL, question_options = '[]'::jsonb, raw_candidate = NULL,
         attempts = CASE WHEN raw_candidate IS NULL THEN 0 ELSE attempts END,
         next_attempt_at = CASE WHEN raw_candidate IS NULL THEN $5::timestamptz ELSE next_attempt_at END,
         claim_generation = claim_generation + 1, revision = revision + 1, updated_at = $5
       WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
         AND state = 'needs-you' AND reason = 'confirm-raw-listings' AND NOT ignored`,
        [input.accountId, [...parts.confirm], input.assertion, input.now, input.now],
      );
      const reopened = allRaw ? await reopenAskedForms(db, input.accountId, skuIds, input.now) : 0;
      const moved = (changed.rowCount ?? 0) + (asked.rowCount ?? 0) + (promoted.rowCount ?? 0) + reopened;
      return { kind: "saved", revision, moved } as const;
    }
    if (nowRaw) {
      // A renewed raw statement is no evidence for a card the seller now stocks graded: those
      // matches leave managed supply and ask about the SKU itself, keeping the evidence history.
      const asked = await db.query(
        `UPDATE inventory_channel_sku_links AS link SET
           state = 'needs-you', reason = 'choose-form',
           dimension_id = link.form_evidence->>'dimensionId', question_options = link.form_evidence->'optionIds',
           product_id = NULL, selected_options = '[]'::jsonb, raw_candidate = NULL,
           claim_generation = link.claim_generation + 1, revision = link.revision + 1, updated_at = $3
         WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[])
           AND link.state = 'matched' AND link.form_evidence->>'source' = 'seller-confirmed-raw'
           AND ${mayBeSlabSql(input.assertion)}`,
        [input.accountId, skuIds, input.now],
      );
      // Raw stays the default for the rest; only the dated statement the evidence names changes.
      const refreshed = await db.query(
        `UPDATE inventory_channel_sku_links SET
           form_evidence = form_evidence || jsonb_build_object('assertion', $3::text, 'assertedAt', $4::text),
           revision = revision + 1, updated_at = $5
         WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
           AND state = 'matched' AND form_evidence->>'source' = 'seller-confirmed-raw'`,
        [input.accountId, skuIds, input.assertion, input.now, input.now],
      );
      const reopened = allRaw ? await reopenAskedForms(db, input.accountId, skuIds, input.now) : 0;
      return {
        kind: "saved",
        revision,
        moved: (asked.rowCount ?? 0) + (refreshed.rowCount ?? 0) + reopened,
      } as const;
    }
    // Leaving a raw statement: every link it matched goes back on the question, keeping its raw Product.
    const reopened = await db.query(
      `UPDATE inventory_channel_sku_links SET
         state = 'needs-you', reason = 'confirm-raw-listings',
         raw_candidate = jsonb_build_object('productId', product_id, 'selectedOptions', selected_options),
         dimension_id = form_evidence->>'dimensionId', question_options = form_evidence->'optionIds',
         product_id = NULL, selected_options = '[]'::jsonb, form_evidence = NULL,
         claim_generation = claim_generation + 1, revision = revision + 1, updated_at = $3
       WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
         AND state = 'matched' AND form_evidence->>'source' = 'seller-confirmed-raw'`,
      [input.accountId, skuIds, input.now],
    );
    // What the raw answer asked about one by one (a listing that changed after the seller saw it,
    // or one included again) goes back on the one question too, unless it may be a slab.
    const returned = await db.query(
      `UPDATE inventory_channel_sku_links AS link SET
         reason = 'confirm-raw-listings',
         claim_generation = link.claim_generation + 1, revision = link.revision + 1, updated_at = $3
       WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = ANY($2::text[])
         AND link.state = 'needs-you' AND link.reason = 'choose-form' AND NOT ${mayBeSlabSql(input.assertion)}`,
      [input.accountId, skuIds, input.now],
    );
    return { kind: "saved", revision, moved: (reopened.rowCount ?? 0) + (returned.rowCount ?? 0) } as const;
  });
}

/**
 * Catalog changed a Catalog Item's card evidence (its Card Variant or card number): every link the
 * item decided, matched, waiting on the seller or held out, goes back to matching under its SKU's fence, with
 * a fresh claim generation and none of the results or answers derived from the earlier evidence, so
 * no stale raw candidate can be promoted and no in-flight answer can land. The SKU's own facts are
 * TCGplayer's, not Catalog's, so they are kept and matched again without another read. The seller's
 * explicit ignore and slab mark are kept. One statement locks the fences in SKU order per account, then the
 * links, the same order every stock commit and statement change takes them.
 */
export async function reopenChannelSkuLinksForCatalogItem(
  db: PgQueryable,
  input: Readonly<{ catalogItemId: string; now: string }>,
): Promise<number> {
  const result = await db.query(
    `WITH fenced AS MATERIALIZED (
       SELECT fence.account_id, fence.provider_key, fence.sku_id
       FROM inventory_channel_sku_fences AS fence
       JOIN inventory_channel_sku_links AS affected
         ON affected.account_id = fence.account_id AND affected.provider_key = fence.provider_key
        AND affected.sku_id = fence.sku_id
       WHERE affected.catalog_item_id = $1 AND affected.state IN ('matched', 'needs-you', 'excluded')
       ORDER BY fence.account_id, length(fence.sku_id), fence.sku_id
       FOR UPDATE OF fence
     )
     UPDATE inventory_channel_sku_links AS link SET
       state = 'matching', reason = NULL, catalog_item_id = NULL, dimension_id = NULL,
       question_options = '[]'::jsonb, selected_options = '[]'::jsonb, product_id = NULL,
       seller_selection = '[]'::jsonb, form_evidence = NULL, raw_candidate = NULL,
       attempts = 0, claim_generation = link.claim_generation + 1,
       next_attempt_at = $2, revision = link.revision + 1, updated_at = GREATEST(link.updated_at, $2::timestamptz)
     FROM fenced
     WHERE link.account_id = fenced.account_id AND link.provider_key = fenced.provider_key
       AND link.sku_id = fenced.sku_id
       AND link.catalog_item_id = $1 AND link.state IN ('matched', 'needs-you', 'excluded')`,
    [input.catalogItemId, input.now],
  );
  return result.rowCount ?? 0;
}

/**
 * Reopens the account's SKUs held out for their printing that Catalog can place now: their TCGplayer
 * product names another active Item than the one they were held out against, or that Item's Card
 * Variant proves their printing. Their known facts then match without another TCGplayer read. An
 * Item that models its printing is not judged by its Card Variant, so such a SKU is not reopened by
 * every export.
 */
export async function reopenHeldOutChannelSkuPrintings(
  pool: PgTransactionalPool,
  input: Readonly<{ accountId: string; now: string }>,
): Promise<number> {
  const held = await pool.query<{
    sku_id: string;
    facts: TcgplayerSkuFacts;
    catalog_item_id: string;
    card_variant: string | null;
  }>(
    `SELECT link.sku_id, link.facts, link.catalog_item_id,
       CASE WHEN NOT EXISTS (
         SELECT 1 FROM jsonb_path_query(card.product_schema, '$.dimensions[*]') AS dimension,
           unnest(ARRAY[dimension->>'dimensionName', dimension->>'dimensionId']) AS name
         WHERE regexp_replace(lower(name), '[^a-z0-9]', '', 'g') IN ('printing', 'finish')
       ) THEN card.card_variant END AS card_variant
     FROM inventory_channel_sku_links AS link
     LEFT JOIN inventory_catalog_items AS card
       ON card.catalog_item_id = link.catalog_item_id AND card.status = 'active'
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'excluded'
       AND link.reason = 'printing-not-in-catalog' AND link.facts IS NOT NULL AND link.catalog_item_id IS NOT NULL`,
    [input.accountId],
  );
  if (held.rows.length === 0) return 0;
  // The keys a SKU's product can have in Catalog, its own printing's first.
  const keysFor = (facts: TcgplayerSkuFacts): readonly string[] => {
    const printing = tcgplayerSharedPrinting(facts.printing);
    const plain = `product:${facts.productId}`;
    return printing === null ? [plain] : [tcgplayerSharedProductKey(facts.productId, printing), plain];
  };
  const added = await pool.query<{ external_key: string; catalog_item_id: string }>(
    `SELECT reference.external_key, reference.catalog_item_id
     FROM inventory_catalog_external_catalog_item_references AS reference
     JOIN inventory_catalog_items AS card ON card.catalog_item_id = reference.catalog_item_id AND card.status = 'active'
     WHERE reference.provider_key = 'tcgplayer' AND reference.external_key = ANY($1::text[])`,
    [[...new Set(held.rows.flatMap((row) => keysFor(row.facts)))]],
  );
  const items = new Map(added.rows.map((row) => [row.external_key, row.catalog_item_id]));
  const skuIds = sortedSkuIds(
    held.rows
      .filter((row) => {
        const key = keysFor(row.facts).find((candidate) => items.has(candidate));
        const moved = key !== undefined && items.get(key) !== row.catalog_item_id;
        return moved || catalogCardVariantProvesPrinting(row.card_variant, row.facts.printing);
      })
      .map((row) => row.sku_id),
  );
  if (skuIds.length === 0) return 0;
  return withPgTransaction(pool, async (db) => {
    await lockChannelSkuFences(db, input.accountId, skuIds);
    const result = await db.query(
      `UPDATE inventory_channel_sku_links SET
         state = 'matching', reason = NULL, catalog_item_id = NULL, seller_selection = '[]'::jsonb,
         attempts = 0, claim_generation = claim_generation + 1, next_attempt_at = $3,
         revision = revision + 1, updated_at = GREATEST(updated_at, $3::timestamptz)
       WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
         AND state = 'excluded' AND reason = 'printing-not-in-catalog' AND facts IS NOT NULL`,
      [input.accountId, skuIds, input.now],
    );
    return result.rowCount ?? 0;
  });
}

/**
 * Reopens the account's SKUs whose printing was asked about and whose card settles the question now
 * (`provesOnlyEdition`), to match from the facts already read. Only an open question is taken back:
 * an ignored SKU, or one the seller answered anything about, stays as it is, and so does one whose card
 * holds another printing of the seller's.
 */
export async function reopenSettledChannelSkuPrintingQuestions(
  pool: PgTransactionalPool,
  input: Readonly<{ accountId: string; now: string }>,
): Promise<number> {
  const asked = await pool.query<{
    sku_id: string;
    printing: string;
    listing_number: string;
    blueprint_id: string | null;
    language_code: string;
    card_number: string | null;
    settled: readonly (string | null)[];
  }>(
    `SELECT link.sku_id, link.facts->>'printing' AS printing, link.listing->>'number' AS listing_number,
       card.blueprint_id, card.language_code, card.card_number,
       ARRAY(SELECT DISTINCT other.facts->>'printing' FROM inventory_channel_sku_links AS other
         WHERE other.account_id = link.account_id AND other.provider_key = link.provider_key
           AND other.catalog_item_id = link.catalog_item_id AND other.sku_id <> link.sku_id
           AND other.state IN ('matched', 'needs-you') AND ${settledPrintingSql("other", "$3", "$2")}) AS settled
     FROM inventory_channel_sku_links AS link
     JOIN inventory_catalog_items AS card
       ON card.catalog_item_id = link.catalog_item_id AND card.status = 'active'
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'needs-you'
       AND link.reason = 'choose-printing' AND link.dimension_id = $2 AND NOT link.ignored
       AND link.seller_selection = '[]'::jsonb AND link.facts IS NOT NULL`,
    [input.accountId, channelSkuPrintingConfirmationDimensionId, printingConfirmationValues[0]],
  );
  const skuIds = sortedSkuIds(
    asked.rows
      .filter(
        (row) =>
          provesOnlyEdition(
            { blueprintId: row.blueprint_id, languageCode: row.language_code, cardNumber: row.card_number },
            row.listing_number,
            row.printing,
          ) && !row.settled.some((printing) => printing !== null && !isSamePrinting(printing, row.printing)),
      )
      .map((row) => row.sku_id),
  );
  if (skuIds.length === 0) return 0;
  return withPgTransaction(pool, async (db) => {
    await lockChannelSkuFences(db, input.accountId, skuIds);
    const result = await db.query(
      `UPDATE inventory_channel_sku_links SET
         state = 'matching', reason = NULL, catalog_item_id = NULL, dimension_id = NULL,
         question_options = '[]'::jsonb, selected_options = '[]'::jsonb,
         attempts = 0, claim_generation = claim_generation + 1, next_attempt_at = $3,
         revision = revision + 1, updated_at = GREATEST(updated_at, $3::timestamptz)
       WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
         AND state = 'needs-you' AND reason = 'choose-printing' AND dimension_id = $4 AND NOT ignored
         AND seller_selection = '[]'::jsonb AND facts IS NOT NULL`,
      [input.accountId, skuIds, input.now, channelSkuPrintingConfirmationDimensionId],
    );
    return result.rowCount ?? 0;
  });
}

/**
 * An incomplete attempt stays matching and becomes due again after `retryAt`. Deferral retires
 * the claim it answers, so replaying the same incomplete result cannot push the retry out again.
 */
export async function deferChannelSkuLink(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    skuId: string;
    revision: number;
    claimGeneration: number;
    retryAt: string;
    now: string;
  }>,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE inventory_channel_sku_links
     SET next_attempt_at = $4, claim_generation = claim_generation + 1, revision = revision + 1, updated_at = $5
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3 AND state = 'matching'
       AND claim_generation = $6`,
    [input.accountId, input.skuId, input.revision, input.retryAt, input.now, input.claimGeneration],
  );
  return (result.rowCount ?? 0) === 1;
}

/**
 * The product read for a SKU because the listing resembles its card does not list the SKU, so it is
 * another card. That product is never read for this SKU again, and the SKU is due at once for the
 * next card it resembles; with none left it reads as not in the catalog.
 */
export async function refuseChannelSkuCandidate(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    skuId: string;
    revision: number;
    claimGeneration: number;
    productId: string;
    now: string;
  }>,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE inventory_channel_sku_links
     SET refused_product_ids = array_append(refused_product_ids, $4::text), candidate_product_id = NULL, attempts = 0,
       next_attempt_at = $5, claim_generation = claim_generation + 1, revision = revision + 1, updated_at = $5
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3 AND state = 'matching'
       AND claim_generation = $6 AND candidate_product_id = $4::text`,
    [input.accountId, input.skuId, input.revision, input.productId, input.now, input.claimGeneration],
  );
  return (result.rowCount ?? 0) === 1;
}

/**
 * Sets a SKU aside or includes it again. A raw statement never moved a SKU set aside on the form
 * question, so including it again while the statement is raw asks about it by itself
 * (`choose-form`) rather than leaving it on an answered question or making it raw unseen; `all-raw`
 * has answered that too, so the SKU is matched again. The statement is held `FOR SHARE` until the
 * change commits, so a statement changing meanwhile either sees the SKU's new state or is seen by it,
 * never neither. Answers the link's new revision, or null when it is not the one named.
 */
export async function setChannelSkuLinkIgnored(
  pool: PgTransactionalPool,
  input: Readonly<{ accountId: string; skuId: string; revision: number; ignored: boolean; now: string }>,
): Promise<number | null> {
  return withPgTransaction(pool, async (db) => {
    const statement = await lockChannelSkuFormAssertion(db, input.accountId, "share", input.now);
    const raw = statement.assertion === "all-raw" || statement.assertion === "raw-except-marked";
    const result = await db.query(
      `UPDATE inventory_channel_sku_links AS link SET
         ignored = $4,
         reason = CASE WHEN NOT $4 AND $6 AND link.reason = 'confirm-raw-listings'
           THEN 'choose-form' ELSE link.reason END,
         raw_candidate = CASE WHEN NOT $4 AND $6 AND link.reason = 'confirm-raw-listings'
           THEN NULL ELSE link.raw_candidate END,
         claim_generation = CASE WHEN NOT $4 AND $6 AND link.reason = 'confirm-raw-listings'
           THEN link.claim_generation + 1 ELSE link.claim_generation END,
         revision = link.revision + 1, updated_at = $5
       WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.sku_id = $2 AND link.revision = $3`,
      [input.accountId, input.skuId, input.revision, input.ignored, input.now, raw],
    );
    if ((result.rowCount ?? 0) !== 1) return null;
    const answered = !input.ignored && statement.assertion === "all-raw";
    const reopened = answered ? await reopenAskedForms(db, input.accountId, [input.skuId], input.now) : 0;
    return input.revision + 1 + reopened;
  });
}

type RawReviewLook = {
  look_id: string;
  account_id: string;
  actor_id: string;
  assertion_revision: string;
  seen: Record<string, number>;
  next_cursor: string | null;
};

const reviewLookColumns = "look_id, account_id, actor_id, assertion_revision, seen, next_cursor";
/** A look lasts a day after the last page it recorded; an older one is never read and is deleted. */
const reviewLookFresh = "updated_at > $2::timestamptz - interval '1 day'";

function toReviewLook(row: RawReviewLook): ChannelSkuReviewLook {
  return {
    lookId: row.look_id,
    accountId: row.account_id,
    actorId: row.actor_id,
    assertionRevision: Number(row.assertion_revision),
    seen: row.seen,
    nextCursor: row.next_cursor,
  };
}

/** A reviewer's look, unless it is gone or expired. */
export async function readChannelSkuReviewLook(
  db: PgQueryable,
  input: Readonly<{ accountId: string; lookId: string; now: string }>,
): Promise<ChannelSkuReviewLook | null> {
  const result = await db.query<RawReviewLook>(
    `SELECT ${reviewLookColumns} FROM inventory_channel_sku_review_looks
     WHERE account_id = $1 AND ${reviewLookFresh} AND look_id = $3 AND provider_key = 'tcgplayer'`,
    [input.accountId, input.now, input.lookId],
  );
  const row = result.rows[0];
  return row ? toReviewLook(row) : null;
}

/**
 * Records a page of the held list shown to a reviewer (`recordChannelSkuReviewPage`), one page at a
 * time per reviewer, and returns their look as it now is: null when the page continues nothing,
 * leaving their look as it was. An expired look counts as none; the account's expired looks are
 * deleted whenever a reviewer's look is written.
 */
export async function recordChannelSkuReviewLookPage(
  pool: PgTransactionalPool,
  input: Readonly<{
    scope: ChannelSkuReviewLookScope;
    page: ChannelSkuReviewPageShown;
    lookId: string;
    now: string;
  }>,
): Promise<ChannelSkuReviewLook | null> {
  const { scope } = input;
  return withPgTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `inventory.channel-sku-review-look:${scope.accountId}:${scope.actorId}`,
    ]);
    const current = await db.query<RawReviewLook>(
      `SELECT ${reviewLookColumns} FROM inventory_channel_sku_review_looks
       WHERE account_id = $1 AND ${reviewLookFresh} AND actor_id = $3 AND provider_key = 'tcgplayer'`,
      [scope.accountId, input.now, scope.actorId],
    );
    const look = recordChannelSkuReviewPage(
      current.rows[0] ? toReviewLook(current.rows[0]) : null,
      scope,
      input.page,
      input.lookId,
    );
    if (!look) return null;
    await db.query(
      `DELETE FROM inventory_channel_sku_review_looks
       WHERE account_id = $1 AND provider_key = 'tcgplayer' AND NOT (${reviewLookFresh})`,
      [scope.accountId, input.now],
    );
    await db.query(
      `INSERT INTO inventory_channel_sku_review_looks
         (look_id, account_id, actor_id, provider_key, assertion_revision, seen, next_cursor, started_at, updated_at)
       VALUES ($1, $2, $3, 'tcgplayer', $4, $5::jsonb, $6, $7, $7)
       ON CONFLICT (account_id, provider_key, actor_id) DO UPDATE SET
         look_id = EXCLUDED.look_id, assertion_revision = EXCLUDED.assertion_revision, seen = EXCLUDED.seen,
         next_cursor = EXCLUDED.next_cursor, updated_at = EXCLUDED.updated_at,
         started_at = CASE WHEN inventory_channel_sku_review_looks.look_id = EXCLUDED.look_id
           THEN inventory_channel_sku_review_looks.started_at ELSE EXCLUDED.started_at END`,
      [
        look.lookId,
        look.accountId,
        look.actorId,
        look.assertionRevision,
        JSON.stringify(look.seen),
        look.nextCursor,
        input.now,
      ],
    );
    return look;
  });
}

/** Whether every listing held on the form question (and not set aside) is one `seen` shows. */
export async function seesEveryHeldChannelSku(
  db: PgQueryable,
  input: Readonly<{ accountId: string; seen: Readonly<Record<string, number>> }>,
): Promise<boolean> {
  const result = await db.query<{ unseen: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM inventory_channel_sku_links
       WHERE account_id = $1 AND provider_key = 'tcgplayer' AND state = 'needs-you'
         AND reason = 'confirm-raw-listings' AND NOT ignored AND NOT ($2::jsonb ? sku_id)
     ) AS unseen`,
    [input.accountId, JSON.stringify(input.seen)],
  );
  return result.rows[0]?.unseen === false;
}

/**
 * `awaitingForm` SKUs wait on the one account-level form question and are not in `needsYou`. A
 * matching SKU with neither facts nor a product to read counts as `excluded`: nothing is being
 * worked out for it.
 */
export type ChannelSkuLinkCounts = Readonly<{
  matched: number;
  needsYou: number;
  awaitingForm: number;
  excluded: number;
  matching: number;
  /** Of the matched ones, those the seller answered anything about. */
  answered: number;
}>;

/** `isUnreadChannelSku` of a row. Such a SKU counts as `excluded` too. */
const unreadSql = `(state = 'matching' AND facts IS NULL AND attempts >= ${channelSkuTriesBeforeHeld})`;

/** A matched SKU the seller answered a question about, which they can start over. */
const answeredSql = "state = 'matched' AND NOT ignored AND seller_selection <> '[]'::jsonb";

export async function countChannelSkuLinks(db: PgQueryable, accountId: string): Promise<ChannelSkuLinkCounts> {
  const result = await db.query<{
    matched: string;
    needs_you: string;
    awaiting_form: string;
    excluded: string;
    matching: string;
    answered: string;
  }>(
    // Materialized, so whether a SKU is readable is worked out once per link.
    `WITH link AS MATERIALIZED (SELECT ${columns}, ${unreadSql} AS unread
       FROM inventory_channel_sku_links WHERE account_id = $1)
     SELECT
       count(*) FILTER (WHERE state = 'matched' AND NOT ignored) AS matched,
       count(*) FILTER (WHERE state = 'needs-you' AND reason <> 'confirm-raw-listings' AND NOT ignored) AS needs_you,
       count(*) FILTER (WHERE state = 'needs-you' AND reason = 'confirm-raw-listings' AND NOT ignored) AS awaiting_form,
       count(*) FILTER (WHERE state = 'excluded' OR ignored OR NOT readable OR unread) AS excluded,
       count(*) FILTER (WHERE state = 'matching' AND NOT ignored AND readable AND NOT unread) AS matching,
       count(*) FILTER (WHERE ${answeredSql}) AS answered
     FROM link`,
    [accountId],
  );
  const row = result.rows[0];
  return {
    matched: Number(row?.matched ?? 0),
    needsYou: Number(row?.needs_you ?? 0),
    awaitingForm: Number(row?.awaiting_form ?? 0),
    excluded: Number(row?.excluded ?? 0),
    matching: Number(row?.matching ?? 0),
    answered: Number(row?.answered ?? 0),
  };
}

export async function listChannelSkuLinks(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    group: "needs-you" | "awaiting-form" | "excluded" | "answered";
    after: string | null;
    limit: number;
  }>,
): Promise<readonly ChannelSkuLinkRow[]> {
  const result = await db.query<RawRow>(
    `SELECT ${columns} FROM inventory_channel_sku_links
     WHERE account_id = $1
       AND (CASE $2::text
         WHEN 'needs-you' THEN state = 'needs-you' AND reason <> 'confirm-raw-listings' AND NOT ignored
         WHEN 'awaiting-form' THEN state = 'needs-you' AND reason = 'confirm-raw-listings' AND NOT ignored
         WHEN 'answered' THEN ${answeredSql}
         ELSE state = 'excluded' OR ignored
           OR ${unreadSql}
           OR (state = 'matching' AND facts IS NULL AND NOT ${readableSql("inventory_channel_sku_links")}) END)
       AND ($3::text IS NULL OR (length(sku_id), sku_id) > (length($3::text), $3::text))
     ORDER BY length(sku_id), sku_id
     LIMIT $4`,
    [input.accountId, input.group, input.after, input.limit],
  );
  return result.rows.map(toRow);
}

/**
 * The product each settled SKU is matched to, or null for one the seller ignored. A SKU that is open
 * or that Catalog cannot place yet is left out, because either may still settle.
 */
export async function readDecidedChannelSkuProducts(
  db: PgQueryable,
  input: Readonly<{ accountId: string; skuIds: readonly string[] }>,
) {
  if (input.skuIds.length === 0) return [];
  const result = await db.query<{
    sku_id: string;
    ignored: boolean;
    catalog_item_id: string;
    selected_options: InventorySelectedOptionEntry[];
  }>(
    `SELECT sku_id, ignored, catalog_item_id, selected_options FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
       AND (ignored OR state = 'matched')`,
    [input.accountId, [...input.skuIds]],
  );
  return result.rows.map((row) => ({
    skuId: row.sku_id,
    product: row.ignored ? null : { catalogItemId: row.catalog_item_id, selectedOptions: row.selected_options },
  }));
}

/** Only matched, un-ignored links count as managed supply; every other state is held out. */
export async function readMatchedChannelSkuLinks(
  db: PgQueryable,
  input: Readonly<{ accountId: string; skuIds: readonly string[] }>,
): Promise<readonly ChannelSkuLinkRow[]> {
  if (input.skuIds.length === 0) return [];
  const result = await db.query<RawRow>(
    `SELECT ${columns} FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
       AND state = 'matched' AND NOT ignored`,
    [input.accountId, [...input.skuIds]],
  );
  return result.rows.map(toRow);
}

/**
 * What TCGplayer calls each product, from the seller's own matched SKUs: one row per distinct
 * condition, printing and language, so a product matched by differing SKUs has more than one.
 */
export async function readMatchedChannelSkuNames(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    products: readonly Readonly<{ catalogItemId: string; productId: string }>[];
  }>,
) {
  if (input.products.length === 0) return [];
  const result = await db.query<{
    catalog_item_id: string;
    product_id: string;
    condition: string;
    printing: string;
    language: string;
  }>(
    `SELECT DISTINCT link.catalog_item_id, link.product_id, link.facts->>'condition' AS condition,
       link.facts->>'printing' AS printing, link.facts->>'language' AS language
     FROM unnest($2::text[], $3::text[]) AS wanted(catalog_item_id, product_id)
     JOIN inventory_channel_sku_links AS link USING (catalog_item_id, product_id)
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'matched'
       AND NOT link.ignored AND link.facts IS NOT NULL`,
    [input.accountId, input.products.map((row) => row.catalogItemId), input.products.map((row) => row.productId)],
  );
  return result.rows.map((row) => ({
    catalogItemId: row.catalog_item_id,
    productId: row.product_id,
    condition: row.condition,
    printing: row.printing,
    language: row.language,
  }));
}

/**
 * The Product each matched SKU is, with the printing and language TCGplayer gives it. An ignored SKU
 * is still named, because ignoring it only stops managing its listing: a sold card must be picked.
 */
export async function readChannelSkuLabels(
  db: PgQueryable,
  input: Readonly<{ accountId: string; skuIds: readonly string[] }>,
) {
  if (input.skuIds.length === 0) return [];
  const result = await db.query<{ sku: string; productId: string; printing: string; language: string }>(
    `SELECT sku_id AS sku, product_id AS "productId", facts->>'printing' AS printing, facts->>'language' AS language
     FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
       AND state = 'matched' AND facts IS NOT NULL`,
    [input.accountId, [...input.skuIds]],
  );
  return result.rows;
}

function compareSku(left: string, right: string): number {
  return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);
}
