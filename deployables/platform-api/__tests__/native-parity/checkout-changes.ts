import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Seen, Subscribed } from "./freshness";
import { commands, noted, offers, paymentId, summaries } from "./checkout-fixtures";
import {
  addresses,
  attempt,
  confirmation,
  guestList,
  list,
  match,
  methods,
  readiness,
  summary,
} from "./checkout-reads";
import * as reads from "./payments-reads";

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "checkout").query(sql, [...values]);
};

/** Stored data nobody writes. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  const ask = at(list, "stranger");
  const keep = (column: string, value: string | null) =>
    everywhere(bench, `UPDATE checkout_sell_list_line_pages SET ${column} = $1 WHERE seller_account_id = $2`, [
      value,
      accounts.stranger,
    ]);
  for (const column of ["offer_stream_version", "listing_stream_version"]) {
    for (const version of ["0", "-1", "9007199254740992"]) {
      await keep(column, version);
      await reads.unread(bench, `a line whose ${column} is ${version}`, ask);
    }
    await keep(column, null);
  }
  for (const time of ["infinity", "-infinity"]) {
    await keep("created_at", time);
    // The TypeScript API tells no time at all.
    const told = await compare.alone(`a line added at ${time}`, "typescript", ask, "front", 200);
    compare.note(`a line added at ${time}`, /"created_at":""/u.test(told.text) ? null : "is told");
    await compare.alone(`a line added at ${time}`, "native", ask, "front", 500);
  }
  await keep("created_at", "1969-12-31T23:59:59.999900Z");
  await compare.same("a line added before 1970", 200, ask);
}

/** What follows each source. */
const follows = {
  marketplace: [
    ["checkout.offer-standing-projection", 1],
    ["checkout.sell-list-projection", 3],
    ["checkout-marketplace-listing-options-projection", 2],
    ["checkout-seller-accounts-projection", 2],
  ],
  settlement: [["checkout.sell-list-projection", 1]],
  checkout: [
    ["checkout.cart-projection", 1],
    ["checkout.sell-list-projection", 1],
    ["checkout.session-projection", 1],
  ],
  catalog: [
    ["checkout-catalog-item-projection", 1],
    ["checkout-marketplace-listing-options-projection", 1],
    ["checkout-catalog-picture-projection", 1],
  ],
  ordering: [["checkout-marketplace-listing-options-projection", 1]],
  inventory: [["checkout-inventory-supply-projection", 1]],
  identity: [["checkout-seller-accounts-projection", 2]],
  payments: [
    ["checkout.payment-summary-projection", 1],
    ["checkout.payment-affordance-projection", 1],
  ],
} as const satisfies Readonly<Record<keyof typeof noted, readonly Subscribed[]>>;

/** The reads that wait for some projections alone. Every other one waits for all of them. */
const some: Readonly<Record<string, readonly string[]>> = {
  [list]: [
    "checkout.sell-list-projection",
    "checkout-marketplace-listing-options-projection",
    "checkout-inventory-supply-projection",
    "checkout-seller-accounts-projection",
  ],
  [guestList]: ["checkout.sell-list-projection"],
};

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  /** Several contexts share the prefix, and the apps name the one they read. */
  const after = (path: string, sources: Readonly<Record<string, Seen>>, caller: CallerName = "owner"): Ask => {
    const ask = fresh.after(bench, path, sources, caller);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: "checkout" } };
  };
  const all = [
    list,
    readiness,
    addresses,
    match(offers.plain),
    summary(summaries.pending),
    confirmation(summaries.pending),
    methods,
    attempt(commands.committed),
    guestList,
  ];
  // The answer names every projection that is behind, in one order.
  for (const path of all) await compare.same(`${path} before anything was applied`, 503, after(path, noted));
  const anonymousAttempt = attempt(commands.anonymousCart, "guest");
  await compare.same("a guest's attempt before anything was applied", 503, after(anonymousAttempt, noted));

  for (const [source, projections] of Object.entries(follows) as [keyof typeof noted, readonly Subscribed[]][]) {
    const named = { [source]: noted[source] };
    const step = async (when: string, behind: readonly Subscribed[]) => {
      for (const path of [list, guestList, readiness]) {
        const waits = behind.some(([projection]) => some[path]?.includes(projection) ?? true);
        await compare.same(`${path} ${when}`, waits ? 503 : 200, after(path, named));
      }
    };
    await step(`before ${source}`, projections);
    for (const [index, one] of projections.entries()) {
      await fresh.applied(bench, "checkout", source, noted[source], [one]);
      await step(`with ${one[0]} of ${source}`, projections.slice(index + 1));
    }
  }
  for (const path of all) await compare.same(`${path} when all is there`, 200, after(path, noted));
  // Checkout follows none of these.
  for (const source of ["fulfillment", "auth"])
    await compare.same(`readiness does not wait for ${source}`, 200, after(readiness, { [source]: 99 }));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["a line that is added", 401, at(list, "nobody", post)],
    ["a list that is confirmed", 401, at(`${list}/confirm`, "nobody", post)],
    ["a session that is opened", 401, at("/account/checkout-sessions", "nobody", post)],
    ["one session", 404, at("/account/checkout-sessions/nothing", "owner")],
    ["a cart", 200, at("/account/cart", "owner")],
    ["a cart without an account", 200, at("/guest/cart", "nobody")],
    ["a path with a slash at its end", 404, at(`${methods}/`, "owner")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 404, at("/account/checkout-payment-summaries/no%2Dpayment", "owner")],
    ["a method the path does not have", 404, at(readiness, "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/sell-list" });
  await compare.same("handed back", 200, at(list, "owner"), relay);
  await compare.same("not handed back", 200, at(readiness, "owner"));
  await bench.restart();
}

/** Nothing has been written, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["checkout_sell_list_line_pages", "line_id"],
    ["checkout_sell_list_confirmation_pages", "confirmation_id"],
    ["checkout_sell_payout_readiness_pages", "account_id"],
    ["checkout_ship_from_addresses", "shipping_address_id"],
    ["checkout_sell_offer_pages", "offer_id"],
    ["checkout_marketplace_seller_options", "listing_id"],
    ["checkout_seller_accounts", "account_id"],
    ["checkout_session_pages", "session_id"],
    ["checkout_payment_summary_pages", "payment_id"],
    ["checkout_payment_affordance_pages", "instrument_id"],
    ["event_store_events", "global_position"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "checkout");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/checkout-payment-summaries/{paymentId}"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, accounts.owner, paymentId(summaries.captured), id("sll", 1)])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
