import type { Subject } from "./bench";
import { insert } from "./callers";
import { profileGrants, profiles, seedProfiles } from "./agent-commerce-subject";
import { publicKey } from "./agent-signatures";
import { card, lessAt, listing, product, seedCheckoutEntry, seller, wares, type Ware } from "./checkout-entry-fixtures";
import { checkoutEntry } from "./checkout-subject";
import { seller as shop } from "./discovery-fixtures";
import { composeTypeScriptApi } from "./hosts";
import { measure } from "./ordering-checkout-fixtures";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** What Discovery says there is of a card. It may not have heard what Ordering has. */
const offered: readonly (readonly [Ware, Row])[] = [
  ["plain", {}],
  ["other", { account_id: seller.other }],
  ["cheaper", {}],
  ["cheaper", { listing_id: listing(lessAt), account_id: seller.other }],
  ["dearer", {}],
  // Nobody sells it any more, which Discovery has not heard either.
  ["gone", {}],
  ["kept", {}],
  ["draft", { status: "paused" }],
];

/**
 * What agents do with a checkout under `/ucp/v1`. It needs what the routes of a checkout need, the Listing as
 * Discovery has it, and what the platform keeps of agents: their platforms' profiles and the keys they used.
 */
export const agentCheckoutChanges: Subject = {
  ...checkoutEntry,
  mount: "agent-commerce",
  others: [...checkoutEntry.others, "discovery", "collections"],
  grants: {
    ...checkoutEntry.grants,
    discovery: ["SELECT ON discovery_market_listings, discovery_market_accounts"],
    control: profileGrants,
  },
  hasStreams: true,
  keepsCalls: true,
  seed: async (urls) => {
    const fixture = await seedCheckoutEntry(urls);
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      const db = pools.discovery!;
      for (const [n, by] of Object.values(seller).entries())
        await insert(db, "discovery_market_accounts", shop(by, `agents-${n}`));
      for (const [ware, change] of offered)
        await insert(db, "discovery_market_listings", {
          listing_id: listing(wares[ware]),
          listing_slug: `offered-${String(change["listing_id"] ?? ware)}`,
          account_id: seller.usual,
          inventory_item_id: `inv_${ware}`,
          catalog_catalog_item_id: card(ware),
          product_id: product(ware),
          item_title: `Card ${ware}`,
          selected_options: [],
          product_measure_snapshot: { catalogItemId: card(ware), productId: product(ware), ...measure },
          price_amount: "20.00",
          price_currency_code: "USD",
          listing_stream_version: 3,
          quantity_cap: 50,
          supply_total_quantity: 45,
          active_held_quantity: 5,
          status: "active",
          created_at: ago(5 * day),
          updated_at: ago(day),
          ...change,
        });
      await seedProfiles(pools.control!, {
        [profiles.granted]: [
          ...(["p256", "p384", "p521", "ed25519", "rsa"] as const).map(publicKey),
          // Only the first under a name counts.
          { ...publicKey("rsa"), kid: "p256" },
          { ...publicKey("p256"), kid: "of another curve", crv: "P-384" },
          "p256",
        ],
        [profiles.other]: [publicKey("ed25519")],
      });
      return fixture;
    } finally {
      await close();
    }
  },
};
