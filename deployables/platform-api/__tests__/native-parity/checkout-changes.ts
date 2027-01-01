import { expect, vi } from "vitest";
import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import { CRITICAL_READ_CONSISTENCY_ROUTE_TUNING } from "../../src/config";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Seen, Subscribed } from "./freshness";
import { patience } from "./hosts";
import { commands, noted, offers, paymentId, summaries } from "./checkout-fixtures";
import {
  addresses,
  attempt,
  cart as cartPath,
  confirmation,
  confirmedList,
  guestCart,
  guestList,
  guestReview,
  list,
  match,
  methods,
  readiness,
  review,
  session,
  summary,
  supported,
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
  ...Object.fromEntries(
    [cartPath, guestCart].map((path) => [
      path,
      [
        "checkout.cart-projection",
        "checkout-marketplace-listing-options-projection",
        "checkout-inventory-supply-projection",
        "checkout-seller-accounts-projection",
      ],
    ]),
  ),
  [list]: [
    "checkout.sell-list-projection",
    "checkout-marketplace-listing-options-projection",
    "checkout-inventory-supply-projection",
    "checkout-seller-accounts-projection",
  ],
  [guestList]: ["checkout.sell-list-projection"],
  [review]: [
    "checkout.sell-list-projection",
    "checkout.offer-standing-projection",
    "checkout-marketplace-listing-options-projection",
    "checkout-seller-accounts-projection",
    "checkout-inventory-supply-projection",
    "checkout-catalog-item-projection",
  ],
  [guestReview]: ["checkout.sell-list-projection"],
  [session(summaries.pending)]: ["checkout.session-projection"],
};

/** Several contexts share the prefix, and the apps name the one they read. */
const afterIn =
  (bench: Bench) =>
  (path: string, sources: Readonly<Record<string, Seen>>, caller: CallerName = "owner"): Ask => {
    const ask = fresh.after(bench, path, sources, caller);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: "checkout" } };
  };

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const after = afterIn(bench);
  const all = [
    list,
    review,
    readiness,
    addresses,
    match(offers.plain),
    summary(summaries.pending),
    confirmation(summaries.pending),
    session(summaries.pending),
    methods,
    attempt(commands.committed),
    guestList,
    guestReview,
    cartPath,
    guestCart,
  ];
  // The answer names every projection that is behind, in one order.
  for (const path of all) await compare.same(`${path} before anything was applied`, 503, after(path, noted));
  const anonymousAttempt = attempt(commands.anonymousCart, "guest");
  await compare.same("a guest's attempt before anything was applied", 503, after(anonymousAttempt, noted));
  const reference = after(supported("CS-NONE"), noted, "platform admin");
  await compare.same("a reference before anything was applied", 503, reference);

  for (const [source, projections] of Object.entries(follows) as [keyof typeof noted, readonly Subscribed[]][]) {
    const named = { [source]: noted[source] };
    const step = async (when: string, behind: readonly Subscribed[]) => {
      for (const path of [
        list,
        guestList,
        review,
        guestReview,
        cartPath,
        guestCart,
        readiness,
        session(summaries.pending),
      ]) {
        const waits = behind.some(([projection]) => some[path]?.includes(projection) ?? true);
        await compare.same(`${path} ${when}`, waits ? 503 : 200, after(path, named));
      }
      const waits = behind.some(([projection]) => projection === "checkout.sell-list-projection");
      await compare.same(`a confirmation ${when}`, waits ? 503 : 404, after(confirmedList("slc_none"), named));
    };
    await step(`before ${source}`, projections);
    for (const [index, one] of projections.entries()) {
      await fresh.applied(bench, "checkout", source, noted[source], [one]);
      await step(`with ${one[0]} of ${source}`, projections.slice(index + 1));
    }
  }
  for (const path of all) await compare.same(`${path} when all is there`, 200, after(path, noted));
  await compare.same("a reference when all is there", 404, reference);
  // Checkout follows none of these.
  for (const source of ["fulfillment", "auth"])
    await compare.same(`readiness does not wait for ${source}`, 200, after(readiness, { [source]: 99 }));
}

/** Some reads have limits of their own, whatever the hosts are told for the others. */
export async function ownLimits(bench: Bench) {
  const { compare } = bench;
  for (const path of [list, guestList, cartPath, guestCart]) {
    const limit = CRITICAL_READ_CONSISTENCY_ROUTE_TUNING.find(({ routePath }) => routePath === path)?.timeoutMs;
    expect(limit, path).toBeGreaterThan(patience.timeoutMs);
    for (const side of sides) {
      const ask = afterIn(bench)(path, { checkout: noted.checkout + 1_000 });
      const start = performance.now();
      const { status } = await compare.alone(`${path} gives up`, side, ask, "front", 503);
      const took = performance.now() - start;
      // A timer may end a little before its time.
      const isTooEarly = status === 503 && took < limit! - 5;
      compare.note(`how long ${path} waits`, isTooEarly ? `${Math.round(took)} ms at ${side}` : null);
    }
  }
}

/** With the setting on, a read waits for the events a projection selects and for no others. */
export async function handledEvents(bench: Bench) {
  const { compare, databases } = bench;
  const after = afterIn(bench);
  const own = follows.checkout;
  const [cart, sellList, session] = own;
  const lineAdded = "checkout.sell-list.line-added";
  const cancelled = "checkout.session.cancelled";
  const unhandled = "checkout.parity.noted";
  const groups = "event_projection_group_generations";

  // This starts with the setting off and no group run yet, also where the whole suite has it on.
  await bench.waitForHandledEvents(false);
  for (const table of ["event_projection_group_revisions", groups]) await everywhere(bench, `DELETE FROM ${table}`);

  const start = await fresh.append(bench, "checkout", "checkout.parity-start", [unhandled]);
  await fresh.applied(bench, "checkout", "checkout", start, own);
  const noted = await fresh.append(bench, "checkout", "checkout.parity-noted", [unhandled]);
  await compare.same("an event nobody handles, by the checkpoint", 503, after(readiness, { checkout: noted }));

  await bench.waitForHandledEvents(true);
  await compare.same("a projection of no known revision", 503, after(readiness, { checkout: noted }));
  // What the worker writes when a group first runs.
  for (const [projection, revision] of [
    [cart[0], 1],
    [sellList[0], 1],
    [session[0], 1],
    ["checkout.offer-standing-projection", 1],
    ["checkout-marketplace-listing-options-projection", 3],
    ["checkout-seller-accounts-projection", 2],
  ] as const) {
    await everywhere(bench, "INSERT INTO event_projection_group_revisions VALUES ('checkout', $1, $2, now())", [
      projection,
      revision,
    ]);
    await everywhere(
      bench,
      `INSERT INTO ${groups} (target_context_name, projection_name, state, updated_at)
        VALUES ('checkout', $1, 'active', now())`,
      [projection],
    );
  }
  for (const path of [list, guestList, readiness])
    await compare.same(`${path} after an event nobody handles`, 200, after(path, { checkout: noted }));

  // One transaction, of which only the first event is a projection's.
  const added = await fresh.append(bench, "checkout", "checkout.sell-list-parity", [lineAdded, unhandled, unhandled]);
  const told = await compare.same("one event of three is handled", 503, after(readiness, { checkout: added }));
  for (const [projection] of own)
    compare.note(
      `what is waited for: ${projection}`,
      told.typescript.text.includes(projection) === (projection === sellList[0]) ? null : told.typescript.text,
    );
  await compare.same("a list of that one projection", 503, after(guestList, { checkout: added }));
  await fresh.applied(bench, "checkout", "checkout", added - 2, [sellList]);
  for (const path of [list, guestList, readiness])
    await compare.same(`${path} once the handled event is applied`, 200, after(path, { checkout: added }));

  // The session projection selects streams too.
  const elsewhere = await fresh.append(bench, "checkout", "checkout.parity-session", [cancelled]);
  await compare.same("a handled type on another stream", 200, after(readiness, { checkout: elsewhere }));
  const ended = await fresh.append(bench, "checkout", "checkout.session-parity", [cancelled]);
  await compare.same("a handled type on its own stream", 503, after(readiness, { checkout: ended }));
  await compare.same("a receipt from before it", 200, after(readiness, { checkout: elsewhere }));
  await fresh.applied(bench, "checkout", "checkout", ended, [session]);
  await compare.same("that event applied", 200, after(readiness, { checkout: ended }));
  // With or without the setting, the hosts call a projection at the end of the source by two names here.
  for (const side of sides)
    await compare.alone("a receipt ahead of the source", side, after(readiness, { checkout: ended + 1 }), "front", 503);

  // The cart projection has nothing to apply, and its checkpoint is behind.
  const key = `${cart[0]}:checkout:v1`;
  const ofCart = "WHERE target_context_name = 'checkout' AND projection_name = $1";
  for (const [name, spoil, mend, value] of [
    [
      "another revision",
      `UPDATE event_projection_group_revisions SET projection_revision = 2 ${ofCart}`,
      `UPDATE event_projection_group_revisions SET projection_revision = 1 ${ofCart}`,
      cart[0],
    ],
    [
      "a rebuild",
      `UPDATE ${groups} SET rebuilding_generation = 2, state = 'rebuilding' ${ofCart}`,
      `UPDATE ${groups} SET rebuilding_generation = NULL, state = 'active' ${ofCart}`,
      cart[0],
    ],
    [
      "a blocked stream",
      `INSERT INTO event_projection_blocked_streams (projection_key, stream_id, first_blocked_global_position,
          first_blocked_stream_version, last_seen_global_position, state, updated_at)
        VALUES ($1, 'checkout.parity-start', 1, 1, 1, 'blocked', now())`,
      "DELETE FROM event_projection_blocked_streams WHERE projection_key = $1",
      key,
    ],
    [
      "rows lost in a crash",
      "UPDATE event_projection_recovery_markers SET last_global_position = 0 WHERE projection_key = $1",
      `UPDATE event_projection_recovery_markers SET last_global_position = ${start} WHERE projection_key = $1`,
      key,
    ],
  ] as const) {
    await everywhere(bench, spoil, [value]);
    await compare.same(`a cart with ${name}`, 503, after(readiness, { checkout: ended }));
    await compare.same(`a list beside a cart with ${name}`, 200, after(guestList, { checkout: ended }));
    await everywhere(bench, mend, [value]);
    await compare.same(`a cart without ${name}`, 200, after(readiness, { checkout: ended }));
  }

  const abroad = await fresh.append(bench, "marketplace", "marketplace.parity-noted", ["marketplace.parity.noted"]);
  await compare.same("an event of another context", 200, after(readiness, { marketplace: abroad }));
  // The native host has no address of Settlement's database for Checkout, so it cannot look there.
  const paid = await fresh.append(bench, "settlement", "settlement.parity-noted", ["settlement.parity.noted"]);
  const there = after(readiness, { settlement: paid });
  await compare.alone("an event of a context only one can ask", "typescript", there, "front", 200);
  await compare.alone("an event of a context it cannot ask", "native", there, "front", 503);

  // More events than one look takes in.
  const many = await fresh.append(bench, "checkout", "checkout.parity-many", new Array<string>(1_000).fill(unhandled));
  await compare.same("a checkpoint too far behind", 503, after(readiness, { checkout: many }));
  await fresh.applied(bench, "checkout", "checkout", many - 1_000, own);
  await compare.same("a checkpoint just near enough", 200, after(readiness, { checkout: many }));

  // PostgreSQL 18 says null both for a sequence nobody used and for one the login may not read. Only
  // the second is a failure, and both keep to the checkpoint.
  const sequence = "event_store_events_global_position_seq";
  const native = databases.on("native", "checkout");
  const kept = async (name: string, hasFailed: boolean) => {
    const ask = after(readiness, { checkout: many });
    const said = await waitLogged(bench, () => compare.alone(name, "native", ask, "front", 503));
    compare.note(`${name}, in the log`, said.endsWith(`queryFailed=${hasFailed}`) ? null : said);
  };
  await native.query("SELECT setval($1, $2, false)", [sequence, many]);
  await kept("a source nobody has written to", false);
  await native.query("SELECT setval($1, $2, true)", [sequence, many]);
  await native.query(`REVOKE USAGE ON SEQUENCE ${sequence} FROM platform_api_native`);
  await kept("a login without the sequence", true);
  await native.query(`GRANT USAGE ON SEQUENCE ${sequence} TO platform_api_native`);
  await compare.same("a login with the sequence again", 200, after(readiness, { checkout: many }));

  await bench.waitForHandledEvents(false);
  await compare.same("the setting off again", 503, after(readiness, { checkout: many }));
  await fresh.applied(bench, "checkout", "checkout", many, own);
  await fresh.applied(bench, "checkout", "marketplace", abroad, follows.marketplace);
  await fresh.applied(bench, "checkout", "settlement", paid, follows.settlement);
}

/** What the native host logs about the wait of the one read `ask` sends. */
export async function waitLogged({ native }: Bench, ask: () => Promise<unknown>): Promise<string> {
  const said = () =>
    native()
      .log()
      .match(/Read-after-write freshness evaluated\..*queryFailed=(?:true|false)/gu) ?? [];
  const before = said().length;
  await ask();
  // The log comes through a pipe of its own, perhaps after the answer.
  await vi.waitFor(() => expect(said()).toHaveLength(before + 1), 5_000);
  return said().at(-1)!;
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  await compare.same("a list that is confirmed by nobody", 401, at(`${list}/confirm`, "nobody", post));
  const address = "/account/checkout-sessions/chk_1/shipping-address";
  await compare.same("where a session of nobody is sent", 401, at(address, "nobody", post));
  for (const [name, status, ask] of [
    ["a session that is confirmed", 401, at("/account/checkout-sessions/chk_1/confirm", "nobody", post)],
    ["a path with a slash at its end", 404, at(`${methods}/`, "owner")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 404, at("/account/checkout-payment-summaries/no%2Dpayment", "owner")],
    ["a method the path does not have", 404, at(readiness, "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  // Whatever has a body is one of the writes here, also a question.
  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "checkout:writes" });
  await compare.same("a cart judged, handed back", 200, at(`${cartPath}/readiness`, "owner", post), relay);
  await compare.same("a change of a cart, handed back", 400, at(cartPath, "owner", post), relay);
  await compare.same("a change of a list, handed back", 400, at(list, "owner", post), relay);
  await compare.same("a cart, not handed back", 200, at(cartPath, "owner"));
  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/sell-list" });
  await compare.same("handed back", 200, at(list, "owner"), relay);
  await compare.same("not handed back", 200, at(readiness, "owner"));
  await bench.restart();
}

/** Nothing has been written, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["checkout_cart_line_pages", "buyer_account_id, line_id"],
    ["checkout_cart_claims", "source_owner_key"],
    ["checkout_catalog_item_pictures", "catalog_item_id"],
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
    ["what was counted", hosts.exported(), "chase_sets_checkout_observability_events_total"],
    ["what was counted of a decision", hosts.exported(), "optimization-accepted"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, accounts.owner, paymentId(summaries.captured), id("sll", 1)])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
