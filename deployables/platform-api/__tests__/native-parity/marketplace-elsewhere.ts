import type { Bench } from "./bench";
import { insert } from "./callers";
import { sides } from "./databases";
import { account } from "./marketplace-listing-changes";
import type { Row } from "./marketplace-words";
import { ago, day } from "./times";

const channels = "channels";
const [origins, links] = ["channels_ebay_card_origins", "channels_ebay_sale_links"] as const;
let listings = 110_000_000_000;

async function onBoth({ databases }: Bench, table: string, row: Row) {
  for (const side of sides) await insert(databases.on(side, channels), table, row);
}

/** An item that was added from a seller's eBay listing, which may still sell it. */
export const added = (bench: Bench, item: string, change: Row = {}) =>
  onBoth(bench, origins, {
    account_id: account,
    item_id: item,
    binding_id: "bnd_1",
    external_listing_id: String((listings += 1)),
    added_at: ago(day),
    hold_ids: [],
    retry_at: ago(day),
    attempts: 0,
    ...change,
  });

/** An eBay listing of the item whose sales are counted here, or one whose orders alone are, which is `added`. */
export const linked = (bench: Bench, item: string, variation: "" | "added" = "", change: Row = {}) =>
  onBoth(bench, links, {
    connection_id: "con_elsewhere",
    external_listing_id: String((listings += 1)),
    variation,
    account_id: account,
    listing_id: item.replace("inv_", "lst_"),
    inventory_item_id: item,
    counted_from: ago(day),
    sales_from: ago(day),
    sold_base: 0,
    ...change,
  });

/** The seller says that the item may be sold here again. */
export async function confirmed({ databases }: Bench, item: string) {
  const sql = `UPDATE ${origins} SET confirmed_at = now() WHERE item_id = $1`;
  for (const side of sides) await databases.on(side, channels).query(sql, [item]);
}

/** Channels says nothing of an item while this runs. */
export async function silent<Result>({ databases }: Bench, run: () => Promise<Result>): Promise<Result> {
  const named = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, channels).query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await named(origins, `${origins}_gone`);
  try {
    return await run();
  } finally {
    await named(`${origins}_gone`, origins);
  }
}
