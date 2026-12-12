import { expect, it } from "vitest";
import { compareSemanticRescue, incumbentSemanticRescue } from "./search-semantic-rescue-parity.test-support";

const binary = process.env.DISCOVERY_SEARCH_SEMANTIC_RESCUE_PARITY_BINARY;

it("observes bounded rescue, cursor admission, filtered read, and lexical fallback", async () => {
  const [
    added,
    identical,
    sqlFailed,
    badVector,
    threshold,
    explicit,
    marked,
    restarted,
    continuing,
    failed,
    literal,
    allZero,
    summaryFailed,
    noHits,
    bounded,
  ] = await incumbentSemanticRescue();
  expect(added?.items.length).toBe(25);
  expect(added?.items[1]).toMatchObject({
    catalog_item_id: "related",
    semantic_similarity: "0.90",
    market_summary: { lowest_price_amount: "7.50", lowest_price_currency_code: "USD" },
  });
  expect(added?.items.at(-1)?.catalog_item_id).toBe("extra_22");
  expect(added?.vectorRead?.bindings.slice(-2)).toEqual([0.52, 25]);
  expect(added?.vectorRead?.sql.includes("item.category_names ?|")).toBe(true);
  expect(added?.vectorRead?.sql.includes("selected_market.total_visible_quantity > 0")).toBe(true);
  expect(added).toMatchObject({ retrievalMode: "rescue", nextCursor: null, lexicalCount: 4, total: 4 });
  expect(added?.facets).toEqual(identical?.facets);
  expect(added?.category_counts).toEqual(identical?.category_counts);
  for (const page of [
    identical,
    sqlFailed,
    badVector,
    threshold,
    explicit,
    marked,
    continuing,
    failed,
    literal,
    allZero,
    summaryFailed,
    noHits,
  ]) {
    expect(page).toMatchObject({ retrievalMode: "lexical", nextCursor: "preserve-unless-rescued", lexicalCount: 4 });
  }
  expect(badVector).toMatchObject({ embeddingAttempted: true, vectorRead: null, summaryRead: null });
  expect(sqlFailed?.summaryRead).toBeNull();
  expect(allZero).toMatchObject({ embeddingAttempted: true, vectorRead: null, summaryRead: null });
  expect(summaryFailed?.summaryRead?.sql.startsWith("WITH startable_listing AS (")).toBe(true);
  expect(summaryFailed?.items).toEqual(sqlFailed?.items);
  expect(noHits?.summaryRead).toBeNull();
  expect(bounded?.embeddingQuery).toBe("dragon " + "界".repeat(247));
  expect(continuing?.cursorState).toBe("cursor");
  expect(restarted).toMatchObject({ cursorState: "restarted", retrievalMode: "rescue", total: null });
  for (const page of [threshold, explicit, marked, continuing, literal]) {
    expect(page).toMatchObject({ embeddingAttempted: false, vectorRead: null, summaryRead: null });
  }
});

it.skipIf(!binary)("matches the incumbent vector, summary and rescue outcomes in Rust", async () => {
  if (!binary) throw new Error("Expected the locked Rust semantic rescue example.");
  expect(await compareSemanticRescue(binary)).toBe(15);
});
