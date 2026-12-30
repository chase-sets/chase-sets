import {
  CHASE_SETS_COMMIT_RECEIPT_HEADER,
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  decodeCommitReceipt,
  encodeFreshWriteReceipt,
} from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, insert, type CallerName } from "./callers";
import { readable, send, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import { startTypeScriptApi } from "./hosts";
import { cart, guestCart, guestJudged, judged, readiness as payoutReadiness } from "./checkout-reads";
import { carts, cheaper, lineId, listingId, toAdd } from "./checkout-cart-fixtures";
import { attemptId } from "./checkout-fixtures";
import { expected } from "./payments-reads";

type Snapshot = Readonly<{
  status: string;
  includedLineIds: readonly string[];
  optimization: Readonly<{ decision: string; proposedListingId: string | null }>;
  fulfillmentGroups: readonly unknown[];
}>;
type Cart = Readonly<{
  items: readonly Readonly<{ line_id: string; item_title: string; seller_options: readonly unknown[] }>[];
  count: number;
  readiness: Readonly<{ loaded: Snapshot; estimatedSubtotal: Readonly<{ amount: string }> | null }>;
}>;

const owned = (cart?: string): Readonly<{ headers: Record<string, string> }> => ({
  headers: cart === undefined ? {} : { "x-checkout-anonymous-cart-id": cart },
});

export async function readCarts(bench: Bench) {
  const { compare, at } = bench;
  for (const [caller, right] of [
    ["owner", [15, 33, "needs-resolution", null]],
    ["stranger", [5, 9, "ready", "31.79"]],
    ["recovery", [3, 6, "needs-resolution", null]],
    ["platform admin", [0, 0, "blocked", null]],
    ["checkout guest", [2, 6, "ready", "60.00"]],
  ] as const) {
    const { native } = await compare.same(`the cart of ${caller}`, 200, at(cart, caller));
    const shown = () => {
      const { items, count, readiness } = native.json<Cart>();
      return [items.length, count, readiness.loaded.status, readiness.estimatedSubtotal?.amount ?? null];
    };
    expected(bench, `the cart of ${caller}`, native, shown, right);
    compare.note(
      `the cart of ${caller}`,
      native.headers["cache-control"] === "private, no-store" ? null : "may be stored",
    );
  }
  const { native } = await compare.same("the lines of the owner", 200, at(cart, "owner"));
  const offered = () =>
    Object.fromEntries(
      native
        .json<Cart>()
        .items.map(({ line_id, seller_options }) => [Number(line_id.slice(-2)), seller_options.length]),
    );
  expected(bench, "how many Listings each line is told", native, offered, {
    ...{ 1: 1, 2: 0, 3: 0, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1, 9: 1, 10: 25, 11: 2, 12: 1 },
    ...{ 20: 4, 22: 1, 29: 1 },
  });

  // Beside its own cart, an account reads the one its browser had, if that is nobody else's.
  for (const [name, presented, count] of [
    ["one that nobody has claimed", carts.open, 35],
    ["one beside spaces", ` ${carts.open}  `, 35],
    ["one it has claimed", carts.claimed, 33],
    ["one another has claimed", carts.ofAnother, 33],
    ["one it has claimed, which is not noted", carts.notNoted, 35],
    ["one it has not claimed, though that is noted", carts.onlyNoted, 35],
    ["one of the stranger", carts.ofStranger, 33],
    ["one whose events nobody knows", carts.odd, 33],
    ["one whose events are refused", carts.spoiled, 33],
    ["one it has claimed and emptied", carts.emptied, 33],
    ["one that is ready", carts.ready, 36],
    ["one that is not there", "anon_parity-cart-none", 33],
    ["the shortest name", "anon_", 33],
    ["an account", accounts.stranger, 33],
    ["nothing", "", 33],
  ] as const) {
    const title = `the owner's cart beside ${name}`;
    const { native } = await compare.same(title, 200, at(cart, "owner", owned(presented)));
    expected(bench, title, native, () => native.json<Cart>().count, count);
    const hidden = () => native.json<Cart>().items.some(({ item_title }) => item_title === "Not shown");
    expected(bench, title, native, hidden, false);
  }
  await compare.same("a guest's cart beside another", 200, at(cart, "checkout guest", owned(carts.ready)));
  await compare.same("no cart of its own beside another", 200, at(cart, "platform admin", owned(carts.ready)));

  for (const [name, presented, count, status] of [
    ["one that nobody has claimed", carts.open, 6, "ready"],
    ["one beside spaces", ` ${carts.open} `, 6, "ready"],
    ["one the owner has claimed", carts.claimed, 0, "blocked"],
    ["one that is claimed, which is not noted", carts.notNoted, 0, "blocked"],
    ["one that is not claimed, though that is noted", carts.onlyNoted, 2, "ready"],
    ["one whose events nobody knows", carts.odd, 0, "blocked"],
    ["one whose events are refused", carts.spoiled, 0, "blocked"],
    ["one that is ready", carts.ready, 3, "ready"],
    ["one that is not there", "anon_parity-cart-none", 0, "blocked"],
    ["an account", accounts.owner, 0, "blocked"],
    ["none", undefined, 0, "blocked"],
  ] as const)
    for (const caller of ["nobody", "owner", "checkout guest"] as const) {
      const title = `a cart without an account: ${name}, asked by ${caller}`;
      const { native } = await compare.same(title, 200, at(guestCart, caller, owned(presented)));
      const shown = () => {
        const { count, readiness } = native.json<Cart>();
        return [count, readiness.loaded.status];
      };
      expected(bench, title, native, shown, [count, status]);
    }
}

/** What a buyer decides about its lines, and what comes of it. */
export async function judgeCarts(bench: Bench) {
  const { compare, at } = bench;
  const ask = (caller: CallerName, body: unknown, presented?: string) =>
    at(judged, caller, { method: "POST", body, ...owned(presented) });
  const choice = (decision: string, change: Readonly<Record<string, unknown>> = {}) => ({
    optimization: { decision, lineId: lineId(cheaper.line), listingId: listingId(cheaper.proposed), ...change },
  });
  const without = (n: number, outcome = "removed") => ({ lineId: lineId(n), outcome });
  for (const [name, body, right] of [
    ["nothing", {}, ["ready", 2, "none", 1]],
    ["no JSON", "{", ["ready", 2, "none", 1]],
    ["no body", "", ["ready", 2, "none", 1]],
    ["a list", [without(41)], ["ready", 2, "none", 1]],
    ["null", "null", ["ready", 2, "none", 1]],
    ["the cheaper Listing", choice("accepted"), ["ready", 2, "accepted", 2]],
    ["its own Listing", choice("declined"), ["ready", 2, "declined", 1]],
    ["neither", choice("perhaps"), ["ready", 2, "none", 1]],
    ["a Listing nobody offered", choice("accepted", { listingId: listingId(999) }), ["ready", 2, "accepted", 1]],
    ["another line", choice("accepted", { lineId: lineId(41) }), ["ready", 2, "accepted", 1]],
    ["no line", choice("accepted", { lineId: " " }), ["ready", 2, "none", 1]],
    [
      "the cheaper Listing in other words",
      {
        optimization: {
          decision: " accepted ",
          line_id: lineId(cheaper.line),
          listing_id: listingId(cheaper.proposed),
        },
      },
      ["ready", 2, "accepted", 2],
    ],
    ["to remove a line", { lineOutcomes: [without(41)] }, ["ready", 1, "none", 1]],
    ["to keep a line for later", { line_outcomes: [without(41, "save-for-later")] }, ["ready", 1, "none", 1]],
    ["to check a line out", { lineOutcomes: [without(41, "checkout")] }, ["ready", 2, "none", 1]],
    [
      "two things about a line, and odd ones",
      { lineOutcomes: [without(41), null, 1, { outcome: "removed" }, without(41, "save-for-later"), without(999)] },
      ["ready", 1, "none", 1],
    ],
    ["to leave out all", { lineOutcomes: [without(40), without(41)] }, ["blocked", 0, "none", 0]],
    [
      "the cheaper Listing for a line it removes",
      { ...choice("accepted"), lineOutcomes: [without(cheaper.line)] },
      ["ready", 1, "accepted", 1],
    ],
  ] as const) {
    const title = `a guest decides on ${name}`;
    const { native } = await compare.same(title, 200, ask("checkout guest", body));
    const shown = () => {
      const { status, includedLineIds, optimization, fulfillmentGroups } =
        native.json<Readonly<{ readiness: Snapshot }>>().readiness;
      return [status, includedLineIds.length, optimization.decision, fulfillmentGroups.length];
    };
    expected(bench, title, native, shown, right);
  }
  for (const caller of ["owner", "stranger", "recovery", "platform admin"] as const)
    for (const presented of [undefined, carts.open, carts.ready, carts.ofAnother]) {
      // Beside another cart its options are looked at, and the recovery account has some that are none.
      const isOdd = caller === "recovery" && presented !== undefined && presented !== carts.ofAnother;
      await compare.same(`the cart of ${caller} beside ${presented}`, isOdd ? 500 : 200, ask(caller, {}, presented));
    }
  const abroad = { lineOutcomes: [without(35), without(37)] };
  await compare.same("a cart left with one currency", 200, ask("recovery", abroad));
  const blocked = [2, 3, 4, 5, 6, 7, 8, 9, 10, 12].map((n) => without(n));
  await compare.same("a cart left with what can be bought", 200, ask("owner", { lineOutcomes: blocked }));

  const other = { ...choice("accepted", { lineId: lineId(61) }), lineOutcomes: [without(60)] };
  for (const [name, presented, body, status] of [
    ["one that is ready", carts.ready, {}, 200],
    ["one that is ready, with a decision", carts.ready, other, 200],
    ["one that is claimed", carts.claimed, {}, 200],
    ["one that is not there", "anon_parity-cart-none", "[", 200],
    ["an account", accounts.owner, {}, 400],
    ["none", undefined, {}, 400],
  ] as const)
    for (const caller of ["nobody", "owner"] as const)
      await compare.same(
        `a cart without an account is judged: ${name}, asked by ${caller}`,
        status,
        at(guestJudged, caller, { method: "POST", body, ...owned(presented) }),
      );
}

type Stored = Readonly<Record<Side, readonly string[]>>;
const handled = "checkout.cart.line-quantity-set";
const unhandled = "checkout.parity.noted";
const key = "checkout.cart-projection:checkout:v1";

/** What each side made up on its own is in these hashes. */
const masked = ({ text }: Answer) => readable(text.replaceAll(/\b(cr|cfg)_[0-9a-z]+|CSG-[0-9A-Z]+/gu, "$1"));

/**
 * A write may apply the cart's projection before it answers. A read that names its events has then seen
 * them, wherever the checkpoint is.
 */
export async function appliedInline(bench: Bench) {
  const { compare, databases, at } = bench;
  const everywhere = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "checkout").query(sql, [...values]);
  };
  /** Stores a stream of these events on both sides. */
  const append = async (streamId: string, eventTypes: readonly string[]) => {
    const position = await fresh.append(bench, "checkout", streamId, eventTypes);
    const idsOn = async (side: Side) => {
      const { rows } = await databases.on(side, "checkout").query<{
        event_id: string;
      }>("SELECT event_id FROM event_store_events WHERE stream_id = $1 ORDER BY global_position", [streamId]);
      return rows.map(({ event_id }) => event_id);
    };
    const events: Stored = { native: await idsOn("native"), typescript: await idsOn("typescript") };
    return { position, streamId, events };
  };
  type Written = Awaited<ReturnType<typeof append>>;
  /** Says what became of one of its events. */
  const say = async ({ streamId, events }: Written, n: number, status: string) => {
    for (const side of sides) {
      const db = databases.on(side, "checkout");
      await db.query("DELETE FROM event_subscription_applications WHERE projection_key = $1 AND event_id = $2", [
        key,
        events[side][n],
      ]);
      await insert(db, "event_subscription_applications", {
        projection_key: key,
        event_id: events[side][n],
        stream_id: streamId,
        stream_version: n + 1,
        global_position: 1,
        event_type: handled,
        status,
        started_at: new Date(),
        updated_at: new Date(),
      });
    }
  };
  const after =
    ({ position, events }: Pick<Written, "position" | "events">, path = guestCart, caller: CallerName = "nobody") =>
    (side: Side): Ask =>
      fresh.after(bench, path, { checkout: { position, events: events[side] } }, caller);
  const unnamed = ({ position }: Written) => ({ position, events: { typescript: [], native: [] } });

  const one = await append("checkout.cart-anon_parity-inline-one", [handled]);
  for (const [status, right] of [
    [null, 503],
    ["started", 503],
    ["transient", 503],
    ["poison", 503],
    ["applied", 200],
  ] as const) {
    if (status) await say(one, 0, status);
    await compare.same(`a cart whose event is ${status ?? "not seen"}`, right, after(one));
  }
  await compare.same("an account's cart", 200, after(one, cart, "owner"));
  await compare.same("a write that names no events", 503, after(unnamed(one)));
  const besides = (id: string) => ({
    ...one,
    events: { typescript: [...one.events.typescript, id], native: [...one.events.native, id] },
  });
  await compare.same("an event nobody stored", 503, after(besides("evt_nobody")));
  // The projections beside the cart's are not applied inside a request.
  const all = after(one, payoutReadiness, "owner");
  await compare.same("a read of all projections", 503, (side) => {
    const ask = all(side);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: "checkout" } };
  });

  const blocked = "event_projection_blocked_streams";
  await everywhere(
    `INSERT INTO ${blocked} (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
        last_seen_global_position, state, updated_at) VALUES ($1, $2, 1, 1, 1, 'retrying', now())`,
    [key, one.streamId],
  );
  await compare.same("a stream that is stopped", 503, after(one));
  await everywhere(`UPDATE ${blocked} SET state = 'resolved' WHERE projection_key = $1`, [key]);
  await compare.same("a stream that is not stopped any more", 200, after(one));
  const poison = "event_projection_poison_events";
  for (const side of sides)
    await insert(databases.on(side, "checkout"), poison, {
      projection_key: key,
      event_id: one.events[side][0],
      projection_name: "checkout.cart-projection",
      projection_kind: "subscription",
      stream_id: one.streamId,
      stream_version: 1,
      event_type: handled,
      global_position: 1,
      failure_kind: "poison",
      error_message: "refused",
      state: "blocked",
      first_seen_at: new Date(),
      last_seen_at: new Date(),
    });
  await compare.same("an event that is refused", 503, after(one));
  await everywhere(`UPDATE ${poison} SET state = 'ignored' WHERE projection_key = $1`, [key]);
  await compare.same("an event that is passed over", 200, after(one));

  const two = await append("checkout.cart-anon_parity-inline-two", [handled, unhandled, handled]);
  await say(two, 0, "applied");
  await compare.same("one of two events", 503, after(two));
  await say(two, 2, "applied");
  await compare.same("both, beside one that is not the cart's", 200, after(two));
  // The projection selects streams too.
  const elsewhere = await append("elsewhere.parity-inline", [handled]);
  await compare.same("an event of another stream", 200, after(elsewhere));

  const native = databases.on("native", "checkout");
  const applications = "event_subscription_applications";
  await native.query(`REVOKE SELECT ON ${applications} FROM platform_api_native`);
  await compare.alone("a login that may not look", "native", after(two)("native"), "front", 503);
  await native.query(`GRANT SELECT ON ${applications} TO platform_api_native`);
  await compare.same("a login that may look again", 200, after(two));

  for (const isInline of [true, false]) {
    const cartAt = (n: number) => `anon_parity-inline-${isInline}-${n}`;
    /** Adds an item to one cart after another, until the API has applied it within the time it gives itself. */
    const add = async (side: Side) => {
      const api = await startTypeScriptApi(databases.urls[side], false, false, undefined, isInline);
      try {
        for (let n = 0; ; n += 1) {
          const { status, headers } = await send(
            api.port,
            at(guestCart, "nobody", {
              ...owned(cartAt(n)),
              method: "POST",
              body: { ...toAdd, attemptId: attemptId(`inline-${isInline}-${n}`) },
            }),
          );
          compare.note(`an item is added at ${side}`, status === 201 ? null : `answered ${status}`);
          const receipt = decodeCommitReceipt(headers[CHASE_SETS_COMMIT_RECEIPT_HEADER.toLowerCase()]);
          const { rowCount } = await databases.on(side, "checkout").query(
            `SELECT FROM event_subscription_applications
              WHERE projection_key = $1 AND status = 'applied' AND event_id = ANY ($2)`,
            [key, receipt.flatMap(({ eventIds }) => eventIds)],
          );
          if (Boolean(rowCount) === isInline || n === 9) return { cart: cartAt(n), receipt };
        }
      } finally {
        await api.close();
      }
    };
    const added = { typescript: await add("typescript"), native: await add("native") };
    const back = (names: boolean) => (side: Side) =>
      at(guestCart, "nobody", {
        headers: {
          ...owned(added[side].cart).headers,
          [CHASE_SETS_READ_AFTER_WRITE_HEADER]: encodeFreshWriteReceipt({
            observedAtMs: Date.now(),
            sources: added[side].receipt.map((source) => (names ? source : { ...source, eventIds: [] })),
          }),
        },
      });
    const name = `a cart right after an item was added, ${isInline ? "" : "not "}applied at once`;
    const { native } = await compare.same(name, isInline ? 200 : 503, back(true), { told: masked });
    if (isInline) expected(bench, name, native, () => native.json<Cart>().count, 1);
    await compare.same(`${name}, by its position`, 503, back(false));
  }
}
