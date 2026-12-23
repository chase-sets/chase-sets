import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { deriveChannelSelectedOptionKey } from "../../listing-composition/domain/canonical";
import { parseTcgplayerExternalListingId, tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { createLiveExportListingLinks } from "../api/listing-links";
import { planListingLinks, type LinkableListing } from "../domain/listing-links";

const rowId = (skuId: string, condition = "Near Mint") => tcgplayerExternalListingId(`product:${skuId}`, condition);
const row = (skuId: string, condition?: string) => ({ skuId, externalListingId: rowId(skuId, condition) });
const listing = (listingId: string, productKey: string, change: Partial<LinkableListing> = {}): LinkableListing => ({
  listingId,
  inventoryItemId: `item-${listingId}`,
  productKey,
  status: "active",
  externalListingId: null,
  publishState: null,
  ...change,
});
const plan = (
  rows: readonly ReturnType<typeof row>[],
  listings: readonly LinkableListing[],
  products: Readonly<Record<string, string | null>>,
) =>
  planListingLinks({
    rows,
    listings,
    products: new Map(Object.entries(products)),
    skuOf: (id) => /^product:(\d+)$/.exec(parseTcgplayerExternalListingId(id)?.externalKey ?? "")?.[1] ?? null,
  }).map(({ listingId, externalListingId }) => [listingId, externalListingId]);

describe("which TCGplayer listing each of the seller's listings manages", () => {
  it("links the one listing and the one SKU that are the same product, once", () => {
    const rows = [row("1"), row("2")];
    const products = { "1": "umbreon", "2": "eevee" };
    expect(plan(rows, [listing("a", "umbreon"), listing("b", "mew")], products)).toEqual([["a", rowId("1")]]);
    expect(plan(rows, [listing("a", "umbreon", { externalListingId: rowId("1") })], products)).toEqual([]);
  });

  it("carries the item each change is for", () => {
    const [change] = planListingLinks({
      rows: [row("1")],
      listings: [listing("a", "umbreon")],
      products: new Map([["1", "umbreon"]]),
      skuOf: () => null,
    });
    expect(change).toEqual({ listingId: "a", inventoryItemId: "item-a", externalListingId: rowId("1") });
  });

  it("guesses nothing when two listings, two SKUs or two conditions could be the one", () => {
    const products = { "1": "umbreon", "2": "umbreon" };
    expect(plan([row("1")], [listing("a", "umbreon"), listing("b", "umbreon")], products)).toEqual([]);
    expect(plan([row("1"), row("2")], [listing("a", "umbreon")], products)).toEqual([]);
    expect(plan([row("1"), row("1", "Lightly Played")], [listing("a", "umbreon")], products)).toEqual([]);
  });

  it("links nothing for a SKU still being matched, one the seller ignored, or a listing not for sale", () => {
    expect(plan([row("1")], [listing("a", "umbreon")], {})).toEqual([]);
    expect(plan([row("1")], [listing("a", "umbreon")], { "1": null })).toEqual([]);
    for (const status of ["draft", "withdrawn", "auto-unlisted"])
      expect(plan([row("1")], [listing("a", "umbreon", { status })], { "1": "umbreon" })).toEqual([]);
    // A paused listing is still the seller's one listing for the product.
    expect(plan([row("1")], [listing("a", "umbreon", { status: "paused" })], { "1": "umbreon" })).toHaveLength(1);
  });

  it("keeps a link while its SKU is undecided or missing from the export", () => {
    const held = [listing("a", "umbreon", { externalListingId: rowId("1") })];
    expect(plan([row("1")], held, {})).toEqual([]);
    expect(plan([], held, { "1": "umbreon" })).toEqual([]);
    // Later doubt about which listing is meant does not undo a link already made.
    expect(plan([row("1"), row("2")], [...held, listing("b", "umbreon")], { "1": "umbreon", "2": "umbreon" })).toEqual(
      [],
    );
  });

  it("stops managing a row the seller ignored or that turned out to be another product", () => {
    const held = [listing("a", "umbreon", { externalListingId: rowId("1") })];
    expect(plan([row("1")], held, { "1": null })).toEqual([["a", null]]);
    expect(plan([row("1")], held, { "1": "eevee" })).toEqual([["a", null]]);
    // Unlinking comes before the listing that takes the row over.
    expect(plan([row("1")], [listing("b", "eevee"), ...held], { "1": "eevee" })).toEqual([
      ["a", null],
      ["b", rowId("1")],
    ]);
    // Its own SKU is linked in the same pass.
    expect(plan([row("1"), row("2")], held, { "1": "eevee", "2": "umbreon" })).toEqual([["a", rowId("2")]]);
  });

  it("follows TCGplayer when it rewords the condition", () => {
    const held = [listing("a", "umbreon", { externalListingId: rowId("1", "Near Mint Holofoil") })];
    expect(plan([row("1", "Near Mint Foil")], held, { "1": "umbreon" })).toEqual([["a", rowId("1", "Near Mint Foil")]]);
  });

  it.each(["withdrawn", "auto-unlisted"])(
    "hands a listing's row to the one that replaced it once its removal is done (%s)",
    (status) => {
      const old = (publishState: string) =>
        listing("a", "umbreon", { externalListingId: rowId("1"), status, publishState });
      const next = listing("b", "umbreon");
      for (const publishState of ["pending", "published"])
        expect(plan([row("1")], [old(publishState), next], { "1": "umbreon" })).toEqual([]);
      for (const publishState of ["delisted", "blocked", "failed"])
        expect(plan([row("1")], [old(publishState), next], { "1": "umbreon" })).toEqual([
          ["a", null],
          ["b", rowId("1")],
        ]);
    },
  );

  it("leaves a link it cannot read alone", () => {
    const held = [listing("a", "umbreon", { externalListingId: "something-else" })];
    expect(plan([row("1")], held, { "1": "umbreon" })).toEqual([]);
  });
});

type Connection = Readonly<{
  id: string;
  skus: readonly string[];
  listings: readonly string[];
  /** Listings no longer for sale that still hold their SKU's row. */
  replaced?: readonly string[];
}>;
/** Each listing `n` is the product whose SKU is `n`. */
function harness(connections: readonly Connection[]) {
  const stamped: string[] = [];
  const steps: unknown[] = [];
  const unfinished: string[] = [];
  const query = async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("FROM channel_connections AS connection"))
      return {
        rows: connections
          .filter(({ id }) => !stamped.includes(id))
          .map(({ id }) => ({ connection_id: id, account_id: `acc_${id}`, snapshot_id: `snapshot_${id}` })),
      };
    if (sql.includes("FROM channel_inventory_snapshot_rows"))
      return {
        rows: connections
          .find(({ id }) => `snapshot_${id}` === values[0])!
          .skus.map((sku) => ({ external_key: `product:${sku}`, condition_text: "Near Mint" })),
      };
    if (sql.includes("FROM channels_listing_publication_facts AS listing")) {
      const connection = connections.find(({ id }) => id === values[0])!;
      const fact = (sku: string, held: boolean) => ({
        listing_id: `${held ? "old" : "listing"}-${sku}`,
        inventory_item_id: `${held ? "old-item" : "item"}-${sku}`,
        catalog_item_id: `cat-${sku}`,
        selected_option_key: deriveChannelSelectedOptionKey([{ dimensionId: "form", optionId: "raw" }]),
        listing_status: held ? "withdrawn" : "active",
        external_listing_id: held ? rowId(sku) : null,
        publish_state: held ? "delisted" : null,
      });
      return {
        rows: [
          ...connection.listings.map((sku) => fact(sku, false)),
          ...(connection.replaced ?? []).map((sku) => fact(sku, true)),
        ],
      };
    }
    if (sql.includes("INSERT INTO channel_tcgplayer_row_handovers")) {
      steps.push(["handed over", ...values]);
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO channel_live_export_consumer")) {
      if (values[1]) stamped.push(String(values[0]));
      else unfinished.push(String(values[0]));
      return { rows: [] };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  const readSkuProducts = vi.fn(async ({ skuIds }: Readonly<{ accountId: string; skuIds: readonly string[] }>) =>
    skuIds.map((skuId) => ({
      skuId,
      product: { catalogItemId: `cat-${skuId}`, selectedOptions: [{ dimensionId: "form", optionId: "raw" }] },
    })),
  );
  const linkListing = vi.fn(async (change: unknown) => {
    steps.push(change);
    return { kind: "applied" as const, value: { channelListingId: "cl" }, streamVersion: 2 };
  });
  const context = (accountId: string) => ({ tenantId: "tnt", audit: { forAccountId: accountId } }) as never;
  const links = (reader?: typeof readSkuProducts) =>
    createLiveExportListingLinks({
      db: { query } as unknown as PgQueryable,
      ...(reader ? { readSkuProducts: reader } : {}),
      linkListing: linkListing as never,
      context,
    });
  return { stamped, steps, unfinished, readSkuProducts, linkListing, links };
}
const skus = (count: number) => Array.from({ length: count }, (_, index) => String(index + 1));

describe("linking the listings a Live export names", () => {
  it("links each connection's own listings and does not look again until they are due", async () => {
    const h = harness([
      { id: "one", skus: ["1", "2"], listings: ["1"] },
      { id: "two", skus: ["3"], listings: ["3"] },
    ]);
    const links = h.links(h.readSkuProducts);
    expect(await links.linkDueListings()).toBe(2);
    expect(h.linkListing.mock.calls).toEqual([
      [
        {
          connectionId: "one",
          listingId: "listing-1",
          inventoryItemId: "item-1",
          externalListingId: rowId("1"),
        },
        { tenantId: "tnt", audit: { forAccountId: "acc_one" } },
      ],
      [
        {
          connectionId: "two",
          listingId: "listing-3",
          inventoryItemId: "item-3",
          externalListingId: rowId("3"),
        },
        { tenantId: "tnt", audit: { forAccountId: "acc_two" } },
      ],
    ]);
    expect(await links.linkDueListings()).toBe(0);
    expect(h.linkListing).toHaveBeenCalledTimes(2);
  });

  it("remembers which listing gave its row up, before the row changes hands", async () => {
    const h = harness([{ id: "one", skus: ["1", "2"], listings: ["1", "2"], replaced: ["1"] }]);
    expect(await h.links(h.readSkuProducts).linkDueListings()).toBe(3);
    const change = (listingId: string, inventoryItemId: string, externalListingId: string | null) => ({
      connectionId: "one",
      listingId,
      inventoryItemId,
      externalListingId,
    });
    expect(h.steps).toEqual([
      ["handed over", "one", ["1"], ["old-1"]],
      change("old-1", "old-item-1", null),
      change("listing-1", "item-1", rowId("1")),
      change("listing-2", "item-2", rowId("2")),
    ]);
  });

  it("reports a failure, still links the others, and tries the failed connection again when it is next due", async () => {
    const h = harness([
      { id: "one", skus: ["1"], listings: ["1"] },
      { id: "two", skus: ["2"], listings: ["2"] },
    ]);
    h.readSkuProducts.mockRejectedValueOnce(new Error("inventory down"));
    const links = h.links(h.readSkuProducts);
    await expect(links.linkDueListings()).rejects.toThrow("inventory down");
    expect(h.linkListing).toHaveBeenCalledTimes(1);
    // Waiting its turn, so connections that keep failing never crowd out the rest.
    expect(await links.linkDueListings()).toBe(0);
    h.stamped.length = 0;
    expect(await links.linkDueListings()).toBe(2);
  });

  it("works through a large store in bounded steps, continuing on the next pass", async () => {
    const h = harness([{ id: "one", skus: skus(1_500), listings: skus(250) }]);
    const links = h.links(h.readSkuProducts);
    expect(await links.linkDueListings()).toBe(200);
    expect(h.readSkuProducts.mock.calls.map(([input]) => input.skuIds.length)).toEqual([1_000, 500]);
    expect(h.stamped).toEqual([]);
    // Recorded as looked at, so a large store takes turns with the others.
    expect(h.unfinished).toEqual(["one"]);
  });

  it("does not count a listing that moved meanwhile, and links nothing without Inventory's matches", async () => {
    const h = harness([{ id: "one", skus: ["1"], listings: ["1"] }]);
    h.linkListing.mockResolvedValueOnce({ kind: "refused", code: "stream-version-conflict" } as never);
    expect(await h.links(h.readSkuProducts).linkDueListings()).toBe(0);
    const without = harness([{ id: "one", skus: ["1"], listings: ["1"] }]);
    expect(await without.links().linkDueListings()).toBe(0);
    expect(without.linkListing).not.toHaveBeenCalled();
  });
});
