import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { expected, odd, post, times } from "./checkout-cart-changes";
import { append, type Fact } from "./checkout-cart-fixtures";
import { begin, bought, judge, level, mixed, quote, sessions, told, type Begun } from "./checkout-entry";
import {
  card,
  fill,
  holdOf,
  item,
  listing,
  placed,
  product,
  reservation,
  seller,
  wares,
  type Ware,
} from "./checkout-entry-fixtures";
import { attemptId, sessionId } from "./checkout-fixtures";
import { session } from "./checkout-reads";
import { cancelled, fact, ordered, started } from "./checkout-sessions";
import { holding, strike, trap, until, type Caught } from "./collections-failures";
import { Comparison, type Answers } from "./compare";
import { sides, type Side } from "./databases";
import { startTypeScriptApi } from "./hosts";
import { blocking, committing, inserted, waiting } from "./identity-attempts";
import { contextOf, event } from "./inventory-stock";
import { buyer } from "./ordering-checkout-fixtures";
import { guest } from "./ordering-fixtures";

type Row = Readonly<Record<string, unknown>>;

export const later = "2099-01-01T00:00:00.000Z";
const lapsedAt = "2026-12-20T10:15:00.000Z";
export const streamOf = (n: number) => `checkout.session-${sessionId(n)}`;
export const holdStream = (n: number, nth = 1) => `inventory.hold-${holdOf(n, nth)}`;
export const released = "inventory.hold.released";
export const over = "checkout.session.cancelled";

/** Stores a session on both sides, and what else happened to it. */
export async function stored({ databases }: Bench, n: number, change: Row = {}, more: readonly Fact[] = []) {
  for (const side of sides)
    await append(databases.on(side, "checkout"), streamOf(n), [
      started(n, { buyerAccountId: accounts.stranger, ...change }),
      ...more,
    ]);
  return n;
}
const paid = fact("payment-started", { paymentId: id("pay", 601), recordedAt: later });
const submitted = fact("offer-submitted", { offerId: id("ofr", 601), recordedAt: later });
export const lineOf = (ware: Ware, quantity = 1): Row => ({
  listingId: listing(wares[ware]),
  cartLineId: null,
  catalogItemId: card(ware),
  productId: product(ware),
  itemTitle: `Card ${ware}`,
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  offerPriceAmount: null,
  offerPriceCurrencyCode: null,
  quantity,
  fulfillmentMode: "locked-listing",
  lockedListingId: listing(wares[ware]),
  sellerPreferenceId: null,
  availabilityState: "available",
});
const home = { ...buyer, shippingAddressId: id("adr", 6) };

/** What a checkout would come to, asked again. */
export async function previews(bench: Bench) {
  const { compare, sync } = bench;
  await level(bench);
  const preview = (n: number, body: unknown, caller: CallerName = "stranger") =>
    post(bench, `${session(n)}/fulfillment-preview`, body, caller);
  const n = await stored(bench, 601, { lines: [lineOf("plain", 2), lineOf("other")] });
  const own = { fulfillmentPreviewRevision: " mine ", fulfillmentPreviewSnapshot: { revision: "mine" } };
  for (const [name, status, body] of [
    ["for nothing", 400, {}],
    ["in no JSON", 400, "{"],
    ["in no body", 400, ""],
    ["in null", 400, "null"],
    ["that the caller made", 200, own],
    ["for an address", 200, { shippingAddress: home }],
    ["for an address and in a hurry", 200, { shippingAddress: home, shippingOption: "priority" }],
    ["in a hurry, without an address", 200, { shippingOption: "expedited" }],
    ["for an option nobody offers", 200, { shippingOption: "drone" }],
    ["for no option", 200, { shippingOption: null }],
    ["for no address", 200, { shippingAddress: null }],
    ["for an address that is empty", 200, { shippingAddress: {} }],
    ["for an address that is a text", 200, { shippingAddress: "home" }],
    ["for an address with a number", 200, { shippingAddress: { ...home, line2: 7, shippingAddressId: "" } }],
    ["for an address of another name", 400, { shippingAddress: { ...home, shippingAddressId: "home" } }],
    ["for an address without text", 400, { shippingAddress: { ...home, line1: odd } }],
    ["of a revision that is another", 400, { shippingAddress: home, fulfillmentPreviewRevision: "another" }],
  ] as const)
    await compare.same(`a preview ${name}`, status, preview(n, body));
  await compare.same("the checkout after its previews", 200, bench.at(session(n), "stranger"));
  await sync();
  await compare.same("the checkout after its previews are seen", 200, bench.at(session(n), "stranger"));
  await compare.same("a preview by another", 404, preview(n, { shippingOption: "priority" }, "owner"));
  const others: readonly (readonly [name: string, status: number, change: Row, more: readonly Fact[]])[] = [
    ["that was ordered", 400, {}, [ordered()]],
    ["that was cancelled", 400, {}, [cancelled()]],
    ["that is an Offer", 400, { sourceType: "offer-intent" }, []],
    ["whose Offer is made", 400, { sourceType: "offer-intent" }, [submitted]],
    ["of what is gone", 200, { lines: [lineOf("gone")] }, []],
    ["of what costs more", 200, { lines: [lineOf("dearer")] }, []],
    ["of a quantity that is none", 400, { lines: [lineOf("plain", 0)] }, []],
  ];
  for (const [index, [name, status, change, more]] of others.entries()) {
    const n = await stored(bench, 602 + index, change, more);
    await compare.same(`a preview of a checkout ${name}`, status, preview(n, { shippingAddress: home }));
    const said = preview(n, { fulfillmentPreviewRevision: "said" });
    await compare.same(`a preview somebody made of a checkout ${name}`, more.length === 0 ? 200 : 400, said);
  }
  await level(bench);
}

type Hold = Readonly<{ until?: string; isOver?: boolean; quantity?: number }>;
type Held = Readonly<{ isSeen?: boolean; caller?: string; change?: Row; more?: readonly Fact[] }>;
const ended = (n: number, nth = 1) => event("inventory.hold.expired", { holdId: holdOf(n, nth), expiredAt: lapsedAt });

/** A session with holds, each of which Inventory has as it is told. */
export async function held(
  bench: Bench,
  n: number,
  holds: readonly Hold[],
  { isSeen = true, caller = accounts.stranger, change: own = {}, more = [] }: Held = {},
) {
  const { databases, sync } = bench;
  const wanted = holds.map(({ quantity = 1 }, index) => ({
    lineKey: `line_${index + 1}`,
    sellerAccountId: seller.usual,
    inventoryItemId: item(wares.kept),
    quantity,
  }));
  const reservations = holds.map(({ until = later, quantity = 1 }, at) => reservation(n, quantity, until, at + 1));
  const change = {
    buyerAccountId: caller,
    fulfillmentPreviewRevision: "first",
    fulfillmentPreviewSnapshot: { revision: "first", sellerGroups: [{ lines: wanted }] },
    ...own,
  };
  await stored(bench, n, change, [fact("reservations-recorded", { reservations, recordedAt: later }), ...more]);
  for (const side of sides) {
    const store = createPostgresEventStore({ pool: databases.on(side, "inventory") });
    for (const [at, { until = later, isOver = false, quantity = 1 }] of holds.entries())
      await store.appendToStream({
        streamId: holdStream(n, at + 1),
        expectedVersion: "no_stream",
        context: contextOf(seller.usual),
        events: [placed(n, quantity, until, at + 1), ...(isOver ? [ended(n, at + 1)] : [])],
      });
  }
  if (isSeen) await sync("inventory");
  return n;
}
const cancel = (bench: Bench, n: number, caller: CallerName = "stranger", body: unknown = {}) =>
  post(bench, `${session(n)}/cancel`, body, caller);

export async function events({ databases }: Bench, side: Side, stream: string, kind: string) {
  const db = databases.on(side, stream.startsWith("inventory") ? "inventory" : "checkout");
  const sql = "SELECT count(*)::int AS count FROM event_store_events WHERE stream_id = $1 AND event_type = $2";
  return (await db.query<{ count: number }>(sql, [stream, kind])).rows[0]!.count;
}
/** How often a hold was let go, and how often its checkout was cancelled. */
export async function ends(bench: Bench, name: string, n: number, releases: number, cancels: number) {
  for (const side of sides) {
    expected(bench, `${name}, the releases on ${side}`, await events(bench, side, holdStream(n), released), releases);
    expected(bench, `${name}, the cancels on ${side}`, await events(bench, side, streamOf(n), over), cancels);
  }
}

/** A checkout that its buyer ends, and what it kept of the sellers' stock. */
export async function cancels(bench: Bench) {
  const { compare, databases, sync } = bench;
  await level(bench);
  const done = `"status":"cancelled"`;
  const before = `"status":"already-cancelled"`;
  const plain = await stored(bench, 621);
  await told(bench, "a cancel without holds", 200, cancel(bench, plain), done);
  for (const body of ["", "{", "null"])
    await told(bench, `a cancel again, with ${body || "no body"}`, 200, cancel(bench, plain, "stranger", body), before);

  for (const [n, caller, account] of [
    [622, "stranger", accounts.stranger],
    [623, "checkout guest", guest],
  ] as const) {
    await held(bench, n, [{ quantity: 2 }, {}], { caller: account });
    await told(bench, `a cancel by ${caller}`, 200, cancel(bench, n, caller), holdOf(n, 2));
    for (const door of ["front", "back"] as const)
      await told(bench, `a cancel by ${caller}, twice, ${door}`, 200, cancel(bench, n, caller), before, door);
    await ends(bench, `a cancel by ${caller}`, n, 1, 1);
  }
  const tooFar = "checkout_session_not_cancellable";
  for (const [n, name, holds, more, status, word] of [
    [631, "of a hold that lapsed", [{ until: lapsedAt }], [], 200, done],
    [632, "of a hold that has ended", [{ until: lapsedAt, isOver: true }], [], 200, done],
    [633, "of a checkout that is ordered", [{}], [ordered()], 409, tooFar],
    [634, "of a checkout that is paid", [{}], [paid], 409, tooFar],
    [635, "of a checkout whose Offer is made", [{}], [submitted], 409, tooFar],
  ] as const) {
    await held(bench, n, holds, { more });
    await told(bench, `a cancel ${name}`, status, cancel(bench, n), word);
    await ends(bench, `a cancel ${name}`, n, Number(n === 631), Number(status === 200));
  }
  // Inventory's list does not show the hold yet, so nothing is let go and the checkout stays.
  const unseen = await held(bench, 636, [{}], { isSeen: false });
  await compare.same("a cancel before the hold is seen", 400, cancel(bench, unseen));
  await ends(bench, "a cancel before the hold is seen", unseen, 0, 0);
  await sync("inventory");
  await told(bench, "a cancel once the hold is seen", 200, cancel(bench, unseen), done);
  const theirs = await held(bench, 637, [{}]);
  await compare.same("a cancel by another", 404, cancel(bench, theirs, "owner"));
  await ends(bench, "a cancel by another", theirs, 0, 0);

  // The hold ends at the very moment the buyer cancels.
  const ending = await held(bench, 638, [{ until: lapsedAt }]);
  const first = async (client: PgPoolClient, side: Side) => {
    const store = createPostgresEventStore({ pool: databases.on(side, "inventory") });
    await store.appendToStreamsInTransaction(client, [
      { streamId: holdStream(ending), expectedVersion: 1, context: contextOf(seller.usual), events: [ended(ending)] },
    ]);
  };
  const meanwhile = async (free: () => Promise<void>) => {
    const asked = compare.same("a cancel while its hold ends", 400, cancel(bench, ending));
    await waiting(bench, "inventory");
    await free();
    await asked;
  };
  await blocking(bench, first, meanwhile, "inventory");
  await ends(bench, "a cancel while its hold ends", ending, 0, 0);
  await sync("inventory");
  await told(bench, "a cancel after its hold ended", 200, cancel(bench, ending), done);
  await ends(bench, "a cancel after its hold ended", ending, 0, 1);

  // The first of two holds is let go, and the second is held up for long: the next cancel goes on from there.
  const half = await held(bench, 639, [{}, {}]);
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [holdStream(half, 2)]);
  const heldUp = () => compare.same("a cancel that is held up", 400, cancel(bench, half));
  await blocking(bench, row, heldUp, "inventory");
  await ends(bench, "a cancel that is held up", half, 1, 0);
  await told(bench, "a cancel that goes on", 200, cancel(bench, half), done);
  await ends(bench, "a cancel that goes on", half, 1, 1);
  await sync();
  await sync("inventory");
  for (const n of [621, 622, 631, 632, 636, 638, 639])
    await compare.same(`the checkout ${n} after its cancel`, 200, bench.at(session(n), "stranger"));
  await level(bench);
}

async function locked({ databases }: Bench, side: Side) {
  const sql =
    "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
  return (await databases.on(side, "checkout").query<{ count: number }>(sql)).rows[0]!.count;
}

type Race = readonly [
  n: number,
  name: string,
  where: "checkout" | "inventory",
  write: Caught,
  confirm: number,
  cancel: number,
];

/**
 * The TypeScript API confirms a checkout and is stopped at a write, while its buyer cancels it in front of
 * either host. Then the confirm goes on.
 */
export async function duringConfirms(bench: Bench) {
  const { compare, databases, sync } = bench;
  await level(bench);
  const body = {
    shippingAddress: home,
    acknowledgedMaterialChanges: true,
    paymentMethodCategory: "card",
    marketplaceCheckoutFeeQuoteFingerprint: "seen",
  };
  const races: readonly Race[] = [
    [641, "before its stock is kept", "inventory", inserted("inventory.hold.placed"), 400, 200],
    [642, "before that is noted", "checkout", inserted("checkout.session.reservations-recorded"), 409, 400],
    [643, "before its orders are noted", "checkout", inserted("checkout.session.orders-created"), 409, 400],
  ];
  for (const [n, name, where, write, confirm, status] of races) {
    await stored(bench, n, { lines: [lineOf("kept")] });
    const [left, right] = sides.map((side) => databases.on(side, where));
    const undo = [await trap(left!, false, write), await trap(right!, false, write)];
    const answered: Promise<Answers>[] = [];
    await holding(left!, (one) =>
      holding(right!, async (other) => {
        const confirmed = post(bench, `${session(n)}/confirm`, body, "stranger");
        answered.push(compare.same(`the confirm, ${name}`, confirm, confirmed, { door: "back" }));
        await one();
        await other();
        // By now Inventory's list shows what the confirm keeps.
        if (where === "checkout") await sync("inventory");
        const asked = compare.same(`the cancel, ${name}`, status, cancel(bench, n));
        answered.push(asked);
        if (where === "inventory") await asked;
        else {
          let isAnswered = false;
          void asked.finally(() => (isAnswered = true)).catch(() => undefined);
          await until("the wait of the confirm and of the cancel", async () => {
            const waits = await Promise.all(sides.map((side) => locked(bench, side)));
            return isAnswered || waits.every((count) => count >= 2);
          });
        }
      }),
    );
    await Promise.all(answered);
    for (const drop of undo) await drop();
    for (const kind of ["reservations-recorded", "orders-created", "cancelled"]) {
      const [typescript, native] = await Promise.all(
        sides.map((side) => events(bench, side, streamOf(n), `checkout.session.${kind}`)),
      );
      expected(bench, `${kind}, ${name}`, native, typescript);
    }
    await sync();
    await sync("inventory");
    await compare.same(`the checkout, ${name}`, 200, bench.at(session(n), "stranger"));
    await compare.same(`a cancel afterwards, ${name}`, n === 641 ? 200 : 409, cancel(bench, n));
    await level(bench);
  }
}

/** Nobody begins, previews or cancels a checkout before launch, whatever is asked. */
export async function closed(bench: Bench) {
  const { databases } = bench;
  await fill(bench, accounts.stranger, mixed(accounts.stranger));
  const source = await judge(bench, "stranger");
  const n = await held(bench, 651, [{}]);
  const api = await startTypeScriptApi(databases.urls.typescript, false, false, undefined, false, true);
  try {
    await bench.restart({ CHASE_SETS_CHECKOUT_CLOSED: "true" });
    const { port } = bench.native();
    const ports = { typescript: { front: api.port, back: api.port }, native: { front: port, back: port } };
    const compare = new Comparison(() => ports, false);
    const routes = [sessions, `${session(n)}/fulfillment-preview`, `${session(n)}/cancel`] as const;
    await everyCaller(
      { ...bench, compare },
      "a caller",
      routes.map((path) => ["POST", path, 503]),
    );
    const large = Buffer.alloc(3_000_000, "x");
    for (const path of routes) {
      for (const [name, body] of [
        ["no body", ""],
        ["no JSON", "{"],
        ["null", "null"],
        ["a cart", { source }],
        ["a large body", large],
      ] as const)
        await compare.same(`${path} with ${name}`, 503, post(bench, path, body, "stranger"));
      await compare.same(`${path} by nobody`, 401, post(bench, path, large, "nobody"));
    }
    const { native } = await compare.same("a quote while it is closed", 200, bench.at(quote, "stranger"));
    const isSaid = native.text.includes("fulfillment-unavailable");
    compare.note("a quote while it is closed", isSaid ? null : native.text.slice(0, 600));
    compare.settle();
    await ends(bench, "a cancel while it is closed", n, 0, 0);
  } finally {
    await api.close();
    await bench.restart();
  }
  await level(bench);
  await bench.compare.same("a cancel once it is open", 200, cancel(bench, n));
  await level(bench);
}

/** Everything stored on both sides. */
export async function kept(bench: Bench) {
  const { compare, databases, fixture, hosts, sync } = bench;
  await sync();
  await sync("inventory");
  const rows = "SELECT to_jsonb(row)::text AS row FROM";
  for (const [name, context, sql] of [
    ["events of checkouts", "checkout", `${rows} event_store_events row ORDER BY global_position`],
    ["checkouts", "checkout", `${rows} checkout_session_pages row ORDER BY created_at, session_id`],
    // The TypeScript API lets go of each hold in a request of its own, which has spans of its own.
    [
      "events of stock",
      "inventory",
      `SELECT (to_jsonb(row) - CASE WHEN event_type = '${released}' THEN ARRAY['span_id', 'parent_span_id']
          ELSE '{}'::text[] END)::text AS row FROM event_store_events row ORDER BY global_position`,
    ],
    ["holds", "inventory", `${rows} inventory_holds row ORDER BY hold_id`],
    [
      "receipts of releases",
      "inventory",
      // The TypeScript API keeps the events of a hold that ended in its receipt. It confirms on both sides, so
      // only what is let go is compared by its attempt and what it asked.
      `${rows} (SELECT family, target_id, status, account_id, requesting_account_id,
            CASE family WHEN 'hold-release' THEN attempt_key || ' ' || intent_hash END AS attempt
          FROM inventory_mutation_attempts) row ORDER BY target_id, family, attempt`,
    ],
  ] as const) {
    const found = await compare.rows(name, (side) => databases.on(side, context), sql);
    compare.note(`${name} at all`, found > 0 ? null : "none");
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of fixture.secrets)
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
}

/** Many at once, half of them at either host. */
export async function crowds(bench: Bench) {
  const same = { source: bought("plain"), entryAttemptKey: attemptId("crowd") };
  const ask = begin(bench, same);
  const answers = await atOnce(
    bench,
    "one checkout many times",
    [201],
    times(() => ask),
  );
  const opened = [...new Set(answers.map((answer) => answer.json<Begun>().session_id))];
  expected(bench, "the checkouts of one request", opened.length, 1);
  const begun = await events(bench, "native", `checkout.session-${opened[0]}`, "checkout.session.started");
  expected(bench, "the beginnings of one checkout", begun, 1);

  const n = await held(bench, 661, [{}, {}]);
  const all = await atOnce(
    bench,
    "one cancel many times",
    [200, 400],
    times(() => cancel(bench, n)),
  );
  const isDone = all.some(({ status }) => status === 200);
  expected(bench, "a cancel of many", isDone, true);
  const after = await bench.compare.alone("the cancel after many", "native", cancel(bench, n), "front", 200);
  expected(bench, "the cancel after many", after.text.includes("already-cancelled"), true);
  expected(bench, "the cancels of many", await events(bench, "native", streamOf(n), over), 1);
  for (const nth of [1, 2])
    expected(bench, `the releases of many, ${nth}`, await events(bench, "native", holdStream(n, nth), released), 1);
}

/** The host dies before something is stored or as it is, and the buyer asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const [begun, finished] = ["checkout.session.started", "checkout.command-attempt.completed"];
  for (const isStored of [false, true]) {
    const word = isStored ? "as" : "before";
    const name = `${word} a checkout is stored`;
    const ask = begin(bench, { source: bought("plain"), entryAttemptKey: attemptId(`struck-${word}`) });
    await strike(bench, "checkout", name, ask, isStored ? committing(finished) : inserted(begun), isStored);
    const { session_id: opened } = (await compare.alone(`${name}, again`, "native", ask, "front", 201)).json<Begun>();
    expected(bench, `${name}, the checkouts`, await events(bench, "native", `checkout.session-${opened}`, begun), 1);
  }
  for (const [n, name, where, write, isStored] of [
    [671, "before a hold is let go", "inventory", inserted(released), false],
    [672, "as a hold is let go", "inventory", committing(released), true],
    [673, "before a cancel is stored", "checkout", inserted(over), false],
    [674, "as a cancel is stored", "checkout", committing(over), true],
  ] as const) {
    await held(bench, n, [{}]);
    await strike(bench, where, name, cancel(bench, n), write, isStored);
    await compare.alone(`${name}, again`, "native", cancel(bench, n), "front", 200);
    expected(bench, `${name}, the releases`, await events(bench, "native", holdStream(n), released), 1);
    expected(bench, `${name}, the cancels`, await events(bench, "native", streamOf(n), over), 1);
  }
}
