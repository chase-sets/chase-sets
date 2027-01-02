import { describe, expect, it } from "vitest";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { createListingsKeptForEbayReader, readListingsOnEbay } from "../read-model/listings-on-ebay";

describe("a seller's listings that are on eBay too", () => {
  const f = fixture("listings_on_ebay");
  const ask = (items: readonly (string | null)[]) => ({
    accountId: owner,
    listings: items.map((item) => ({ listingId: `lst_${item}`, inventoryItemId: item })),
  });
  const saleLink = (item: string, variation: string, ended: boolean, account = owner) =>
    f.db().query(
      `INSERT INTO channels_ebay_sale_links(connection_id,external_listing_id,variation,account_id,listing_id,
         inventory_item_id,counted_from,sales_from,ended_at)
       VALUES('chn',$1,$2,$3,'lst_'||$1,$1,now(),now(),CASE WHEN $4 THEN now() END)`,
      [item, variation, account, ended],
    );
  const waiting = (item: string, refused: boolean) =>
    f.db().query(
      `INSERT INTO channels_ebay_new_listings(connection_id,listing_id,account_id,photos,context,due_at,reason)
       VALUES('chn','lst_'||$1,$2,'[]',$3,CASE WHEN $4 THEN NULL ELSE now() END,CASE WHEN $4 THEN 'refused' END)`,
      [item, owner, JSON.stringify(context()), refused],
    );
  const origin = (item: string, column: "missing_at" | "confirmed_at" | null) =>
    f.db().query(
      `INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at${column ? `,${column}` : ""})
       VALUES($1,$2,'binding','listing',now()${column ? ",now()" : ""})`,
      [owner, item],
    );

  it("names managed listings, ones waiting to be created, and added cards eBay may still sell", async () => {
    await saleLink("managed", "sku", false);
    await saleLink("ended", "sku", true);
    await saleLink("other_seller", "sku", false, "acc_other");
    // This link only counts an added card's orders; its origin says whether the eBay listing may still sell it.
    await saleLink("answered", "added", false);
    await waiting("waiting", false);
    await waiting("refused", true);
    await origin("added", null);
    await origin("sold", "missing_at");
    await origin("answered", "confirmed_at");
    const items = ["managed", "ended", "other_seller", "waiting", "refused", "added", "sold", "answered", "none", null];
    const found = await readListingsOnEbay(f.db(), ask(items));
    expect([...found].sort()).toEqual(["lst_added", "lst_managed", "lst_waiting"]);

    expect(await createListingsKeptForEbayReader(f.db())(ask(items))).toEqual(found);
    expect((await createListingsKeptForEbayReader(f.db(), true)(ask(items))).size).toBe(0);
    expect((await readListingsOnEbay(f.db(), ask([]))).size).toBe(0);
  });

  it("counts a listing without an inventory item as on eBay while the seller has eBay connected", async () => {
    await f.connect(f.runtime());
    expect([...(await readListingsOnEbay(f.db(), ask([null, "known"])))]).toEqual(["lst_null"]);
  });
});
