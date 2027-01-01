import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Answer } from "./compare";
import { sides } from "./databases";
import {
  append,
  carts,
  cheaper,
  claimed,
  inOrder,
  lineId,
  listingId,
  noted,
  type Fact,
} from "./checkout-cart-fixtures";
import { sessionId, sessions, summaries } from "./checkout-fixtures";
import { judged, session, supported } from "./checkout-reads";
import { guest } from "./ordering-fixtures";
import { expected, unread } from "./payments-reads";

type Row = Readonly<Record<string, unknown>>;
type Group = Row & Readonly<{ groupId: string; lineIds: readonly string[] }>;
type Snapshot = Row & Readonly<{ snapshotId: string; includedLineIds: string[]; fulfillmentGroups: readonly Group[] }>;

const at = "2026-12-01T10:00:00.000Z";
const later = "2026-12-01T10:05:00.000Z";
const words = "Rúnir 🐉 <b>";
const preview = (revision: string) => ({
  revision,
  optimizationGoal: "lowest-total",
  readyLineKeys: ["line_1"],
  unavailableLineKeys: [],
  sellerGroups: [{ sellerAccountId: accounts.owner, amount: "1.50", rank: 1.5 }],
  unavailableLines: [],
  totals: { itemSubtotalAmount: "1.50", currencyCode: "USD" },
  materialChangeReasons: [],
});
const lines = [
  { cartLineId: lineId(40), listingId: listingId(170), itemTitle: words, quantity: 2 },
  { cartLineId: lineId(41), listingId: listingId(101), itemTitle: "Card", quantity: 4 },
];
const address = { shippingAddressId: id("adr", 1), name: words, line1: "1 Main St", line2: null, country: "US" };
const reservation = (n: number) => ({ holdId: id("hld", n), lineKey: `line_${n}`, quantity: 1, status: "active" });
const position = (n: number) => ({
  sourceContextName: "ordering",
  maxGlobalPosition: String(n),
  eventIds: [id("evt", n)],
});

export const fact = (kind: string, data: Row): Fact => [`checkout.session.${kind}`, data];
export const started = (n: number, change: Row = {}) =>
  fact("started", {
    sessionId: sessionId(n),
    buyerAccountId: guest,
    sourceType: "buy-now",
    optimizationGoal: "lowest-total",
    fulfillmentPreviewRevision: null,
    fulfillmentPreviewSnapshot: null,
    cartReadinessSnapshot: null,
    presentedAnonymousCartId: null,
    splitGroupHandoff: null,
    shippingOption: "standard",
    lines,
    handoffExpiresAt: null,
    createdAt: at,
    ...change,
  });
export const ordered = (change: Row = {}) =>
  fact("orders-created", {
    orderIds: [id("ord", 1), id("ord", 2)],
    orderWriteCommitPositions: [position(1), position(2)],
    recordedAt: later,
    ...change,
  });
export const cancelled = (change: Row = {}) =>
  fact("cancelled", { cancelledAt: later, releasedReservationIds: [], ...change });
const paid = fact("payment-started", { paymentId: id("pay", 101), recordedAt: later });
const page = (n: number, change: Row = {}): Row => ({
  session_id: sessionId(n),
  buyer_account_id: guest,
  source_type: "buy-now",
  shipping_option: "standard",
  lines,
  created_at: at,
  updated_at: at,
  ...change,
});

type Shown = Row & Readonly<{ error?: Readonly<{ code: string }> }>;

/** The session with an event nobody knows. */
const unheard = 99;

/** Stores a session, its page or both, and asks for it. */
const asks = (bench: Bench) => {
  let next = 100;
  return async (
    name: string,
    make: (n: number) => Readonly<{ history?: readonly Fact[]; row?: Row }>,
    status: number,
    right: Row | string | null,
    caller: CallerName = "checkout guest",
  ) => {
    const n = (next += 1);
    const { history, row } = make(n);
    for (const side of sides) {
      const db = bench.databases.on(side, "checkout");
      if (history) await append(db, `checkout.session-${sessionId(n)}`, history);
      if (row) await insert(db, "checkout_session_pages", row);
    }
    const title = `a checkout: ${name}`;
    const { native } = await bench.compare.same(title, status, bench.at(session(n), caller));
    if (typeof right === "string") refused(bench, title, native, right);
    else if (right)
      expected(
        bench,
        title,
        native,
        () => {
          const told = native.json<Shown>();
          return inOrder(Object.fromEntries(Object.keys(right).map((column) => [column, told[column]])));
        },
        inOrder(right),
      );
    return n;
  };
};

function refused({ compare }: Bench, name: string, answer: Answer, right: string) {
  const code = answer.json<Shown>().error?.code;
  compare.note(name, code === right ? null : `is refused as ${code}, not ${right}`);
}

/** What the TypeScript API makes of a cart, which a checkout then begins with. */
async function snapshot({ compare, at }: Bench, caller: CallerName, body: unknown = {}, presented?: string) {
  const headers: Record<string, string> = presented ? { "x-checkout-anonymous-cart-id": presented } : {};
  const ask = at(judged, caller, { method: "POST", body, headers });
  const { typescript } = await compare.ask(ask, "back");
  return typescript.json<Readonly<{ readiness: Snapshot }>>().readiness;
}

export async function read(bench: Bench) {
  const { compare, databases } = bench;
  const ask = asks(bench);
  const both = async (change: (side: (typeof sides)[number]) => Promise<unknown>) => {
    for (const side of sides) await change(side);
  };

  // Of a cart that nobody has ordered.
  const now = await snapshot(bench, "checkout guest");
  const handoff = (snapshot: Snapshot, groups: unknown = snapshot.fulfillmentGroups) => ({
    status: "ready",
    groups,
    supportReference: `CS-${snapshot.snapshotId.toUpperCase()}`,
  });
  const ofCart = (snapshot: Snapshot, change: Row = {}) => ({
    sourceType: "cart",
    cartReadinessSnapshot: snapshot,
    splitGroupHandoff: handoff(snapshot),
    ...change,
  });
  const pageOf = (n: number, snapshot: Snapshot, change: Row = {}) =>
    page(n, {
      source_type: "cart",
      cart_readiness_snapshot: snapshot,
      split_group_handoff: handoff(snapshot),
      ...change,
    });
  const begun =
    (snapshot: Snapshot, change: Row = {}) =>
    (n: number) => ({
      history: [started(n, ofCart(snapshot, change))],
    });
  await ask("a cart, by its events", begun(now), 200, { source_type: "cart", payment_id: null });
  await ask("a cart, by its page", (n) => ({ row: pageOf(n, now) }), 200, { source_type: "cart", payment_id: null });
  await ask(
    "a cart, by both",
    (n) => ({ history: [started(n, ofCart(now))], row: pageOf(n, now, { shipping_option: "expedited" }) }),
    200,
    { shipping_option: "expedited" },
  );
  const stale = "readiness_snapshot_stale";
  const regrouped = "split_group_handoff_stale";
  for (const [name, body] of [
    [
      "with the cheaper Listing",
      {
        optimization: {
          decision: "accepted",
          lineId: lineId(cheaper.line),
          listingId: listingId(cheaper.proposed),
        },
      },
    ],
    [
      "with its own Listing",
      {
        optimization: {
          decision: "declined",
          lineId: lineId(cheaper.line),
          listingId: listingId(cheaper.proposed),
        },
      },
    ],
    ["without one of its lines", { lineOutcomes: [{ lineId: lineId(41), outcome: "removed" }] }],
    ["with a line left for later", { lineOutcomes: [{ lineId: lineId(40), outcome: "save-for-later" }] }],
  ] as const)
    await ask(`a cart ${name}`, begun(await snapshot(bench, "checkout guest", body)), 200, { source_type: "cart" });
  for (const [name, change, code] of [
    ["that was judged otherwise", { cartReadinessSnapshot: { ...now, snapshotId: "crs_other" } }, stale],
    ["from another revision", { cartReadinessSnapshot: { ...now, sourceRevision: "other" } }, stale],
    ["that was not judged", { cartReadinessSnapshot: null }, stale],
    ["of a cart that is not its buyer's", { presentedAnonymousCartId: carts.ofAnother }, stale],
    ["of a cart that is there no more", { presentedAnonymousCartId: carts.odd }, stale],
    ["without packages", { splitGroupHandoff: null }, regrouped],
    ["with packages that are not ready", { splitGroupHandoff: { ...handoff(now), status: "pending" } }, regrouped],
    ["with a package less", { splitGroupHandoff: handoff(now, []) }, regrouped],
    [
      "with a package of another seller",
      {
        splitGroupHandoff: handoff(
          now,
          now.fulfillmentGroups.map((group) => ({ ...group, sellerAccountId: "acc" })),
        ),
      },
      regrouped,
    ],
  ] as const) {
    await ask(`a cart ${name}`, begun(now, change), 400, code);
    // A cart claimed by another is known from the events alone.
    if (!("presentedAnonymousCartId" in change))
      await ask(
        `the page of a cart ${name}`,
        (n) => ({
          row: pageOf(n, now, {
            ...("cartReadinessSnapshot" in change ? { cart_readiness_snapshot: change.cartReadinessSnapshot } : {}),
            ...("splitGroupHandoff" in change ? { split_group_handoff: change.splitGroupHandoff } : {}),
          }),
        }),
        400,
        code,
      );
  }
  const turned = now.fulfillmentGroups.map((group) => ({
    note: words,
    ...group,
    lineIds: [...group.lineIds].reverse(),
  }));
  await ask(
    "a cart with its packages in another order",
    begun(now, { splitGroupHandoff: handoff(now, turned.reverse()) }),
    200,
    null,
  );
  await ask("a cart with packages nobody can read", begun(now, { splitGroupHandoff: handoff(now, null) }), 500, null);

  const several = await snapshot(bench, "stranger");
  compare.note("the packages of the stranger", several.fulfillmentGroups.length > 1 ? null : "are not several");
  const ofStranger = (change: Row = {}) => begun(several, { buyerAccountId: accounts.stranger, ...change });
  await ask("a cart of several packages", ofStranger(), 200, { source_type: "cart" }, "stranger");
  const backwards = handoff(several, [...several.fulfillmentGroups].reverse());
  await ask("several packages in another order", ofStranger({ splitGroupHandoff: backwards }), 200, null, "stranger");
  const unready = await snapshot(bench, "owner");
  await ask(
    "a cart with a line nobody can send",
    begun(unready, { buyerAccountId: accounts.owner }),
    400,
    "unresolved_fulfillment",
    "owner",
  );

  // A cart from before its buyer signed in, until another account has it.
  const beside = await snapshot(bench, "checkout guest", {}, carts.ready);
  const presented = await ask(
    "a cart beside the one its buyer had",
    begun(beside, { presentedAnonymousCartId: carts.ready }),
    200,
    { source_type: "cart" },
  );
  await both((side) => noted(databases.on(side, "checkout"), carts.ready, [claimed(carts.ready, accounts.stranger)]));
  const since = "a checkout: its other cart is another's now";
  const { native } = await compare.same(since, 400, bench.at(session(presented), "checkout guest"));
  refused(bench, since, native, stale);

  // Of what came of one.
  await ask("one cancelled, by its events", (n) => ({ history: [started(n), cancelled()] }), 200, {
    cancelled_at: later,
    updated_at: later,
  });
  await ask("one cancelled, by its page", (n) => ({ row: page(n, { cancelled_at: later }) }), 200, {
    cancelled_at: later,
  });
  await ask("a cart cancelled", begun(now), 200, null);
  await ask(
    "a cart cancelled, by both",
    (n) => ({ history: [started(n, ofCart(now)), cancelled()], row: pageOf(n, now, { cancelled_at: later }) }),
    200,
    { cancelled_at: later, updated_at: later },
  );
  const judgedOtherwise = { ...now, snapshotId: "crs_other" };
  await ask(
    "a cart cancelled that has changed",
    (n) => ({ history: [started(n, ofCart(judgedOtherwise)), cancelled()] }),
    400,
    stale,
  );
  const held = fact("reservations-recorded", { reservations: [reservation(1), reservation(2)], recordedAt: later });
  await ask(
    "one cancelled with what was held for it",
    (n) => ({ history: [started(n), held, cancelled({ releasedReservationIds: [id("hld", 2)] })] }),
    200,
    { checkout_reservations: [reservation(1), { ...reservation(2), status: "released" }] },
  );
  await ask("one that is paid, by its events", (n) => ({ history: [started(n), ordered(), paid], row: page(n) }), 200, {
    payment_id: id("pay", 101),
    order_ids: [id("ord", 1), id("ord", 2)],
  });
  await ask(
    "one from an Offer",
    (n) => ({
      history: [
        started(n, { sourceType: "offer-intent" }),
        fact("offer-submitted", { offerId: id("ofr", 101), recordedAt: later }),
      ],
      row: page(n, { source_type: "offer-intent" }),
    }),
    200,
    { submitted_offer_id: id("ofr", 101) },
  );

  // Until it is paid, an order is told with the quote it was made from.
  const quoted = [
    fact("fulfillment-preview-recorded", {
      fulfillmentPreviewRevision: "rev_2",
      fulfillmentPreviewSnapshot: preview("rev_2"),
      recordedAt: at,
    }),
    fact("shipping-address-set", { shippingAddress: address, selectedAt: at }),
  ] as const;
  const quotedAs = (n: number, ...rest: readonly Fact[]) => [
    started(n, { fulfillmentPreviewRevision: "rev_1", fulfillmentPreviewSnapshot: preview("rev_1") }),
    ...quoted,
    ...rest,
  ];
  const acknowledged = { acknowledgedMaterialChanges: { revision: "rev_2", reasons: ["price"] } };
  const quote = { last_recorded_quote: preview("rev_2") };
  await ask("one that is ordered, by its events", (n) => ({ history: quotedAs(n, held, ordered(acknowledged)) }), 200, {
    ...quote,
    order_acknowledged_material_changes: acknowledged.acknowledgedMaterialChanges,
    shipping_address_id: id("adr", 1),
  });
  const known = { order_ids: [id("ord", 1), id("ord", 2)], order_write_commit_positions: [position(1), position(2)] };
  await ask("one that is ordered, by both", (n) => ({ history: quotedAs(n, ordered()), row: page(n, known) }), 200, {
    ...quote,
    order_acknowledged_material_changes: null,
    shipping_address_id: null,
  });
  await ask("one that is ordered, by its page", (n) => ({ row: page(n, known) }), 200, {
    last_recorded_quote: null,
    order_acknowledged_material_changes: null,
  });
  await ask(
    "one that was not quoted since",
    (n) => ({
      history: [
        started(n),
        fact("fulfillment-preview-recorded", {
          fulfillmentPreviewRevision: null,
          fulfillmentPreviewSnapshot: null,
          recordedAt: at,
        }),
        ordered({ fulfillmentPreviewRevision: "rev_3" }),
      ],
    }),
    200,
    { last_recorded_quote: null, fulfillment_preview_revision: "rev_3" },
  );
  await ask(
    "everything its buyer can choose",
    (n) => ({
      history: [
        ...quotedAs(n),
        fact("optimization-goal-selected", { optimizationGoal: "fewest-shipments", selectedAt: at }),
        fact("shipping-option-selected", { shippingOption: "priority", selectedAt: at }),
        fact("authenticity-check-opt-in-selected", { selected: true, quoteFingerprint: null, selectedAt: later }),
      ],
    }),
    200,
    { optimization_goal: "fewest-shipments", shipping_option: "priority", fulfillment_preview_revision: null },
  );

  // What is to be taken out of the carts of a session that is ordered.
  const plan = { buyerAccountId: guest, sourceOwnerKeys: [guest, carts.open], lineIds: [lineId(40)] };
  const planned =
    (change: Row = {}, ...rest: readonly ((n: number) => Fact)[]) =>
    (n: number) => ({
      history: [
        started(n, ofCart(now, { presentedAnonymousCartId: carts.open })),
        ordered({ orderCartCleanupPlan: { ...plan, ...change } }),
        ...rest.map((next) => next(n)),
      ],
    });
  const done = (n: number) => fact("cart-cleanup-completed", { sessionId: sessionId(n) });
  const stays = { cart_line_ids_left_out: [lineId(41)] };
  const partly = (quantity: unknown, line = lineId(41), change: Row = {}) =>
    planned({ partlyOrderedLines: [{ lineId: line, quantity }], ...change });
  await ask("one with a plan for its carts", planned(), 200, stays);
  await ask("one whose carts are done", planned({}, done), 200, stays);
  await ask("one that is ordered in part", partly(3), 200, { ...stays, last_recorded_quote: null });
  const nothing = { cart_line_ids_left_out: [lineId(40), lineId(41)] };
  await ask("one of which nothing was ordered", planned({ lineIds: [] }), 200, nothing);
  const all = { lineIds: [lineId(41), lineId(40)] };
  await ask("one that is ordered whole", planned(all), 200, { cart_line_ids_left_out: undefined });
  const isPaid = { ...known, payment_id: id("pay", 101) };
  for (const [name, change, right] of [
    ["ordered in part", {}, stays],
    ["ordered whole", all, { cart_line_ids_left_out: undefined }],
  ] as const) {
    const make = planned(change, () => paid);
    await ask(`one that is paid and ${name}, by its events`, make, 200, right);
    await ask(`one that is paid and ${name}`, (n) => ({ ...make(n), row: pageOf(n, now, isPaid) }), 200, right);
  }
  await ask("one that is paid, by its page", (n) => ({ row: pageOf(n, now, isPaid) }), 200, {
    cart_line_ids_left_out: undefined,
  });
  for (const [name, make] of [
    ["a plan for another's cart", planned({ buyerAccountId: accounts.owner })],
    ["a plan without one of its carts", planned({ sourceOwnerKeys: [guest] })],
    ["a plan for a line twice", planned({ lineIds: [lineId(40), lineId(40)] })],
    ["a plan for a line it has not", planned({ lineIds: [lineId(999)] })],
    ["a plan without lines", planned({ lineIds: undefined })],
    ["a plan for all copies as a part", partly(4)],
    ["a plan for none as a part", partly(0)],
    ["a plan for half a copy", partly(1.5)],
    ["a plan for a text of copies", partly("1")],
    ["a plan for a part of a line it has not", partly(1, lineId(999))],
    ["a plan for a line whole and in part", partly(1, lineId(40))],
    [
      "a plan for a part twice",
      planned({
        partlyOrderedLines: [
          { lineId: lineId(41), quantity: 1 },
          { lineId: lineId(41), quantity: 1 },
        ],
      }),
    ],
    ["a plan for parts that are nothing", planned({ partlyOrderedLines: null })],
    ["carts that another's session has done", planned({}, () => done(999))],
    ["carts done without a plan", (n: number) => ({ history: [started(n), ordered(), done(n)] })],
  ] as const)
    await ask(`one with ${name}`, make, 400, "validation_failed");
  for (const side of sides)
    await append(databases.on(side, "checkout"), `checkout.session-${sessionId(unheard)}`, [
      started(unheard),
      fact("noted", {}),
    ]);
  await unread(bench, "a checkout: one with an event nobody knows", bench.at(session(unheard), "checkout guest"));
  await ask(
    "one of which only the end is there",
    (n) => ({ history: [cancelled({ sessionId: sessionId(n) })] }),
    404,
    null,
  );
  await ask("one with another's events", () => ({ history: [started(999)] }), 404, null);

  await ask(
    "one with a page that says what it cannot mean",
    (n) => ({
      row: page(n, {
        optimization_goal: "cheapest",
        shipping_option: "drone",
        fulfillment_preview_snapshot: { revision: "rev_1" },
        shipping_address: '"Bend"',
        lines: "{}",
        order_ids: ["ord_1", 2, null],
        order_write_commit_positions: [null, { ...position(1), eventIds: ["", 1] }, { ...position(2), more: 1 }],
        checkout_reservations: "null",
        payment_id: id("pay", 102),
        handoff_expires_at: later,
      }),
    }),
    200,
    { shipping_option: "standard", order_ids: ["ord_1"], order_write_commit_positions: [position(2)] },
  );
  await ask(
    "one with a page that says all it can",
    (n) => ({
      row: page(n, {
        ...known,
        optimization_goal: "fewest-shipments",
        shipping_option: "expedited",
        fulfillment_preview_revision: "rev_1",
        fulfillment_preview_snapshot: preview("rev_1"),
        shipping_address_id: id("adr", 1),
        shipping_address: address,
        authenticity_check_opt_in: { selected: true, quoteFingerprint: null, selectedAt: at },
        checkout_reservations: [reservation(1)],
        payment_id: id("pay", 103),
      }),
    }),
    200,
    { shipping_option: "expedited", fulfillment_preview_revision: "rev_1" },
  );

  await compare.same("a checkout from before its events were kept", 200, bench.at(session(summaries.pending), "owner"));
  await compare.same("a cart from before it was judged", 400, bench.at(session(sessions.withoutPayment), "owner"));
  for (const [name, path, caller] of [
    ["another's", session(sessions.ofAnother), "owner"],
    ["a guest's", session(presented), "owner"],
    ["one of the owner", session(summaries.pending), "checkout guest"],
    ["none", session(999), "owner"],
    ["an odd name", "/account/checkout-sessions/%F0%9F%90%89", "owner"],
  ] as const)
    await compare.same(`a checkout: ${name}, asked by ${caller}`, 404, bench.at(path, caller));
}

/** What support finds under what a buyer or a seller reads out. */
export async function support(bench: Bench) {
  const { compare, databases } = bench;
  const group = (name: string, change: Row = {}) => ({
    groupId: `cfg_${name}`,
    lineIds: [lineId(1)],
    sellerDisplayName: words,
    itemCount: 2,
    packageCount: 1,
    deliveryPromise: ` ${words} `,
    supportReference: `CSG-${name}`,
    downstreamReferenceStatus: "not-started",
    ...change,
  });
  const found = (n: number, reference: string, groups: unknown, change: Row = {}) =>
    page(n, { split_group_handoff: { status: "ready", groups, supportReference: reference }, ...change });
  const rows = [
    found(201, "CS-PARITY-1", [
      group("A"),
      group("B", { downstreamReferenceStatus: "linked", itemCount: 1.5 }),
      group("C", { deliveryPromise: 1, itemCount: -1, packageCount: "2" }),
      null,
      "x",
    ]),
    found(202, "CS-PARITY-2", [group("D")], {
      source_type: "cart",
      optimization_goal: "fewest-shipments",
      order_ids: [id("ord", 1), id("ord", 2)],
    }),
    found(203, "CS-PARITY-3", "{}", { payment_id: id("pay", 101), lines: "{}" }),
    found(204, "CS-PARITY-4", [], { submitted_offer_id: id("ofr", 101), source_type: "offer-intent" }),
    // Of the two that say it, the one that was changed later.
    found(205, "CS-PARITY-5", [group("E")]),
    found(206, "CS-PARITY-5", [group("F"), group("G")], { updated_at: later, source_type: "other" }),
  ];
  const done = (confirmation: string, summary: unknown) => ({
    seller_account_id: accounts.owner,
    confirmation_id: confirmation,
    confirmed_at: at,
    readiness_evidence: {},
    seller_evidence: {},
    handoff_summary: summary,
  });
  const outcome = { itemTitle: ` ${words} `, status: "completed", action: "accepted-offer", quantity: 2, detail: "" };
  const confirmed = [
    done("slc_parity-1", {
      acceptedOfferCount: 1,
      publishedListingCount: 2,
      skippedLineCount: 1,
      lineOutcomes: [
        outcome,
        { ...outcome, status: "lost", action: "lost", quantity: -1, remainingQuantity: 1.5, detail: 7 },
        null,
        ["x"],
      ],
      sideEffects: { sale: "handoff-recorded", label: "pending-downstream", payout: "lost" },
    }),
    done("slc_parity-2", { skippedLineCount: 3 }),
    done("slc_parity-3", { sideEffects: { payout: "failed", notification: "failed" } }),
    done("slc_parity-4", "null"),
    // As the seller's pages name one, and all in small letters.
    done("slc_chk_01ARZ3NDEKTSV4RRFFQ69G5FAV", { acceptedOfferCount: 1 }),
    done("slc_chk_01arz3ndektsv4rrffq69g5faw", { publishedListingCount: 1 }),
  ];
  for (const side of sides) {
    const db = databases.on(side, "checkout");
    for (const row of rows) await insert(db, "checkout_session_pages", row);
    for (const row of confirmed) await insert(db, "checkout_sell_list_confirmation_pages", row);
  }

  type Found = Readonly<{ result: Readonly<{ type: string; state: string; supportReference: string }> }>;
  const buys = "buy-checkout-session";
  const sells = "sell-list-confirmation";
  const types = new Set<string>();
  for (const [reference, right] of [
    ["CS-PARITY-1", 200],
    ["%20CS-PARITY-1%20", 200],
    ["CSG-A", 200],
    ["CSG-B", 200],
    ["CSG-C", 200],
    ["CS-PARITY-2", 200],
    ["CSG-D", 200],
    ["CS-PARITY-3", 200],
    ["CS-PARITY-4", 200],
    ["CS-PARITY-5", 200],
    ["CSG-E", 200],
    ["CSG-G", 200],
    ["CS-SL-PARITY-1", 200],
    ["cs-sl-parity-2", 200],
    ["CS-SL-%20PARITY-3", 200],
    ["CS-SL-PARITY-4", 200],
    ["CS-SL-CHK_01ARZ3NDEKTSV4RRFFQ69G5FAV", 200],
    ["cs-sl-chk_01arz3ndektsv4rrffq69g5fav", 200],
    ["CS-SL-CHK_01ARZ3NDEKTSV4RRFFQ69G5FAW", 200],
    ["CS-SL-CHK_01ARZ3NDEKTSV4RRFFQ69G5FAX", 404],
    ["cs-parity-1", 404],
    ["CS-SL-PARITY-9", 404],
    ["CS-SL-", 404],
    ["CS-SL-PARITY.1", 404],
    ["slc_parity-1", 404],
    [`CS-SL-${"A".repeat(81)}`, 404],
    ["%F0%9F%90%89", 404],
    ["'%7B%7D%5C%22", 404],
    ["%20", 400],
  ] as const) {
    const title = `what support finds under ${reference}`;
    const { native } = await compare.same(title, right, bench.at(supported(reference), "platform admin"));
    if (native.status !== 200) continue;
    const { result } = native.json<Found>();
    types.add(result.type);
    compare.note(title, native.text.includes(accounts.owner) || native.text.includes(guest) ? "says who it was" : null);
  }
  compare.note(
    "what support finds",
    types.size === 2 && types.has(sells) && types.has(buys) ? null : `is ${[...types].join()}`,
  );
}
