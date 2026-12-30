import { everyCaller, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Answers } from "./compare";
import { sides } from "./databases";
import { bought, disputed, guestOrder, offers, policies, policy, purchases, reviews, sold } from "./ordering-fixtures";
import { ago, day } from "./times";

type Lines = readonly Readonly<Record<string, unknown>>[];

export const bySide = { purchases: "/account/purchases", sales: "/account/sales" } as const;
export const purchase = (n: number) => `${bySide.purchases}/${id("ord", n)}`;
export const sale = (n: number) => `${bySide.sales}/${id("ord", n)}`;
export const capacity = "/account/sales/order-capacity";
export const accepted = (...ids: readonly string[]) =>
  `/account/purchases/accepted-offers?offerIds=${encodeURIComponent(ids.join(","))}`;
export const postage = "/admin/postage-policies";
export const inForce = (at?: string) =>
  `${postage}/active${at === undefined ? "" : `?effectiveAt=${encodeURIComponent(at)}`}`;
const offer = (n: number) => id("ofr", n);

/** What was expected of an answer that is the same on both sides. */
function expected({ compare }: Bench, name: string, { native }: Answers, told: () => unknown, right: unknown) {
  if (native.status !== 200) return;
  const [is, not] = [JSON.stringify(told()), JSON.stringify(right)];
  compare.note(name, is === not ? null : `has ${is}, not ${not}`);
}

type List = Readonly<{ items: Lines; total: number; count: number; limit: number | null; offset: number | null }>;

export async function lists(bench: Bench) {
  const { compare, at } = bench;
  for (const [side, total] of [
    ["purchases", bought],
    ["sales", sold],
  ] as const) {
    for (const [query, count, limit, offset] of [
      ["", 50, 50, 0],
      ["limit=7", 7, 7, 0],
      ["limit=250", total, 250, 0],
      ["limit=251", total, 251, 0],
      // The limit is held to 250 before anybody asks whether it is a whole number.
      ["limit=250.5", total, 250.5, 0],
      ["limit=Infinity", total, null, 0],
      ["limit=0", 1, 0, 0],
      ["limit=-3", 1, -3, 0],
      ["limit=", 1, 0, 0],
      ["limit=-Infinity", 1, null, 0],
      ["limit=0x10", 16, 16, 0],
      ["limit=1e1&limit=3", 10, 10, 0],
      ["limit=%207", 7, 7, 0],
      ["limit=%2B7", 7, 7, 0],
      ["offset=5", 50, 50, 5],
      ["offset=-5", 50, 50, -5],
      ["offset=", 50, 50, 0],
      [`offset=${total - 2}`, 2, 50, total - 2],
      [`offset=${total}`, 0, 50, total],
      ["limit=20&offset=60&status=draft", total - 60, 20, 60],
    ] as const) {
      const name = `${side} with ${query}`;
      const answers = await compare.same(name, 200, at(`${bySide[side]}?${query}`, "owner"));
      const told = () => {
        const list = answers.native.json<List>();
        return [list.items.length, list.count, list.total, list.limit, list.offset];
      };
      const held = Math.min(count, limit === 20 ? 20 : count);
      expected(bench, name, answers, told, [held, held, total, limit, offset]);
    }
    await compare.same(`${side} of nobody`, 200, at(bySide[side], "recovery"));
    await compare.same(`${side} of another`, 200, at(`${bySide[side]}?limit=250`, "stranger"));
  }
}

/** Every order that has something special about it, by either side. */
export async function details(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, n] of Object.entries(purchases))
    await compare.same(`a purchase: ${name}`, 200, at(purchase(n), "owner"));
  for (const n of [1, 2, 20, 400 + offers.inBatch]) await compare.same(`purchase ${n}`, 200, at(purchase(n), "owner"));
  for (const [name, n] of [
    ["one with holds", 101],
    ["a draft", 102],
    ["one without lines", 110],
    ["one's own", purchases.own],
    ["one to review", reviews.open],
  ] as const)
    await compare.same(`a sale: ${name}`, 200, at(sale(n), "owner"));
  // What the buyer of these sees is what the seller sees, but for what only a seller is told.
  for (const n of Object.values(purchases))
    if (n !== purchases.unnamed && n !== purchases.unknown && n !== purchases.own)
      await compare.same(`the sale of ${n}`, 200, at(sale(n), "stranger"));
  await compare.same("a guest's purchase", 200, at(purchase(guestOrder), "checkout guest"));
  await compare.same("a guest's purchase as its seller sees it", 200, at(sale(guestOrder), "stranger"));

  for (const [n, state] of disputed)
    for (const [side, path, caller] of [
      ["purchase", purchase(n), "owner"],
      ["sale", sale(n), "stranger"],
    ] as const) {
      const name = `the dispute of ${side} ${n}`;
      const answers = await compare.same(name, 200, at(path, caller));
      const told = () => {
        const order = answers.native.json<Record<string, string | null>>();
        return [
          order.payment_dispute_state,
          order.payment_dispute_opened_at !== null,
          order.payment_dispute_ended_at !== null,
        ];
      };
      expected(bench, name, answers, told, [state, state !== null, state === "won" || state === "lost"]);
    }

  const pictured = await compare.same("photos", 200, at(purchase(purchases.pictured), "owner"));
  type Pictured = Readonly<{ lines: readonly Readonly<{ listing_evidence_gallery: Lines }>[] }>;
  const galleries = () =>
    pictured.native.json<Pictured>().lines.map(({ listing_evidence_gallery }) => listing_evidence_gallery.length);
  // Not one photo of a line that keeps none, and none without a picture of its own.
  expected(bench, "photos", pictured, galleries, [0, 4, 0]);
  const origins = () => {
    const found = new Set<string>();
    JSON.parse(pictured.native.text, (key, value: unknown) => {
      if (key === "publicUrl" && typeof value === "string") found.add(new URL(value).origin);
      return value;
    });
    return [...found];
  };
  expected(bench, "where the photos are", pictured, origins, ["https://photos.example.test"]);

  for (const [name, path] of [
    ["a purchase of another", purchase(101)],
    ["a sale as a purchase", purchase(reviews.open)],
    ["a purchase as a sale", sale(1)],
    ["no such purchase", purchase(9_999)],
    ["no such sale", sale(9_999)],
    ["a purchase by a name", "/account/purchases/nothing"],
    ["a sale by an odd name", "/account/sales/%F0%9F%90%89"],
    ["a sale by its reference", "/account/sales/CS'101"],
  ] as const)
    await compare.same(name, 404, at(path, "owner"));

  for (const [caller, count] of [
    ["owner", 2],
    ["viewer", 2],
    ["stranger", 1],
    ["recovery", 0],
  ] as const) {
    const name = `the open orders of ${caller}`;
    const answers = await compare.same(name, 200, at(capacity, caller));
    expected(bench, name, answers, () => answers.native.json<Record<string, unknown>>().open_order_count, count);
  }
}

export async function acceptedOffers(bench: Bench) {
  const { compare, at } = bench;
  const all = Object.values(offers).map(offer);
  type Accepted = Readonly<{ items: readonly Readonly<{ offer_id: string; order_id: string }>[] }>;
  const known = [offers.single, offers.inBatch, offers.alsoInBatch];
  for (const [name, ids, found] of [
    ["one", [offer(offers.single)], [offers.single]],
    ["all", all, known],
    ["all backwards and twice", [...all, ...all].reverse(), known],
    ["one beside spaces", [` ${offer(offers.single)} `, "", " "], [offers.single]],
    ["one nobody made", [offer(9_999)], []],
    ["a hundred", Array.from({ length: 100 }, (_, n) => offer(n + 1)), known],
    ["one odd", ["'{}\\", offer(offers.single)], [offers.single]],
  ] as const) {
    const answers = await compare.same(`accepted: ${name}`, 200, at(accepted(...ids), "owner"));
    const told = () => answers.native.json<Accepted>().items.map(({ offer_id }) => offer_id);
    expected(bench, `accepted: ${name}`, answers, told, found.map(offer));
  }
  await compare.same("accepted: another's", 200, at(accepted(...all), "stranger"));
  await compare.same("accepted: the first list counts", 200, at(`${accepted(all[0]!)}&offerIds=`, "owner"));
  for (const [name, path] of [
    ["nothing", "/account/purchases/accepted-offers"],
    ["an empty list", accepted()],
    ["only commas", accepted("", " ", "")],
    ["a hundred and one", accepted(...Array.from({ length: 101 }, (_, n) => offer(n + 1)))],
  ] as const)
    await compare.same(`accepted: ${name}`, 400, at(path, "owner"));
}

export async function postagePolicies(bench: Bench) {
  const { compare, at } = bench;
  const all = Object.keys(policies).length;
  for (const [query, count] of [
    ["", all],
    ["limit=2", 2],
    ["limit=0", 1],
    ["limit=250.5", all],
    ["offset=5", all - 5],
    ["offset=-5", all],
    ["offset=99", 0],
    ["status=active", all],
  ] as const) {
    const name = `policies with ${query}`;
    const answers = await compare.same(name, 200, at(`${postage}?${query}`, "platform admin"));
    const told = () => {
      const list = answers.native.json<List>();
      return [list.items.length, list.count, list.total];
    };
    expected(bench, name, answers, told, [count, count, all]);
  }
  for (const [name, moment, version] of [
    ["now", undefined, `postage-${policies.now}`],
    ["the time by its name", "now", `postage-${policies.now}`],
    ["yesterday", "yesterday", `postage-${policies.now}`],
    ["before", ago(50 * day), `postage-${policies.before}`],
    // One policy ends when the next begins.
    ["the moment of the change", ago(10 * day), `postage-${policies.now}`],
    ["later", ago(-15 * day), `postage-${policies.next}`],
    ["when none is in force", ago(-30 * day), "default-postage-policy-v3"],
    ["long ago", ago(1_500 * day), `postage-${policies.forever}`],
    ["before there were any", "1999-01-01", "default-postage-policy-v3"],
    ["another zone", "2026-12-26T01:00:00+14:00", `postage-${policies.now}`],
    ["for ever", "infinity", "default-postage-policy-v3"],
  ] as const) {
    const answers = await compare.same(`in force: ${name}`, 200, at(inForce(moment), "platform admin"));
    const told = () => answers.native.json<Readonly<{ payload: Record<string, unknown> }>>().payload.policyVersion;
    expected(bench, `in force: ${name}`, answers, told, version);
  }
  for (const moment of ["", "soon", "2026-02-30"])
    await compare.same(`in force at ${JSON.stringify(moment)}`, 500, at(inForce(moment), "platform admin"));

  // The selected history_id is text, so an unqualified ORDER BY history_id
  // would sort 95..106 lexically. Qualify the source column to keep the
  // numeric serial order that the TypeScript query intends.
  for (const side of sides)
    await bench.databases.on(side, "ordering").query(
      `INSERT INTO ordering_postage_policy_history (
         history_id, policy_id, event_type, actor_user_id, reason, status, policy_version,
         payload, effective_from, effective_until, recorded_at
       )
       SELECT n, $1, 'ordering.postage-policy.revised', 'usr_history', NULL, 'active', 'postage-now',
         '{}'::jsonb, '2026-01-01T00:00:00Z', NULL, $2::text::timestamptz
       FROM generate_series(95, 106) AS n`,
      [policy(policies.now), ago(day)],
    );

  type Detail = Readonly<{ history: Lines; activeComparison: Lines }>;
  for (const [name, n] of Object.entries(policies)) {
    const answers = await compare.same(`the policy ${name}`, 200, at(`${postage}/${policy(n)}`, "platform admin"));
    if (name === "now") {
      const told = () => {
        const { history, activeComparison } = answers.native.json<Detail>();
        return [history.length, activeComparison.length];
      };
      expected(bench, "the policy in force", answers, told, [16, 0]);
      expected(
        bench,
        "postage history keeps numeric serial order",
        answers,
        () =>
          answers.native
            .json<Detail>()
            .history.slice(0, 12)
            .map((row) => row.history_id),
        Array.from({ length: 12 }, (_, index) => String(106 - index)),
      );
    }
  }
  await compare.same("no such policy", 404, at(`${postage}/${policy(99)}`, "platform admin"));
}

/** Those who act for another account than the one that bought and sold most of it. */
const others: ReadonlySet<string> = new Set<CallerName>([
  "stranger",
  "recovery",
  "platform admin",
  "platform admin's agent of the catalog only",
  "checkout guest",
]);

export async function callers(bench: Bench) {
  await everyCaller(bench, "orders.view", [
    ["GET", `${bySide.purchases}?limit=2`, 200],
    ["GET", `${bySide.sales}?limit=2`, 200],
    ["GET", capacity, 200],
    ["GET", accepted(offer(1)), 200],
    ["GET", accepted(), 400],
  ]);
  await everyCaller(bench, "postage-policies.view", [
    ["GET", postage, 200],
    ["GET", inForce(), 200],
    ["GET", `${postage}/${policy(policies.draft)}`, 200],
    ["GET", `${postage}/nothing`, 404],
  ]);
  const { compare, fixture, at } = bench;
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const method of ["GET", "HEAD"])
      for (const [path, needs, found] of [
        [purchase(purchases.refunded), ["orders.view", "guest-checkout.manage"], !others.has(name)],
        [purchase(guestOrder), ["orders.view", "guest-checkout.manage"], name === "checkout guest"],
        [sale(101), ["orders.view"], !others.has(name)],
      ] as const) {
        const status = refusal(caller, needs) ?? (found ? 200 : 404);
        await compare.same(`${method} ${path} by ${name}`, status, at(path, name as CallerName, { method }));
      }
  // Nothing of what only one side may see is told to the other.
  const told = await compare.same("what a buyer is told", 200, at(purchase(purchases.refunded), "owner"));
  for (const word of ["seller_payout_amount", "terms_schedule_id", "shipping_origin_snapshot", "active_hold"])
    compare.note("what a buyer is told", told.native.text.includes(word) ? `has ${word}` : null);
  for (const caller of ["owner", "stranger"] as const) {
    const { native } = await compare.same("nobody's address", 404, at(purchase(guestOrder), caller));
    compare.note("nobody's address", native.text.includes(accounts.owner) ? "names an account" : null);
  }
}

/** A page that is no whole number, or past every row there can be. The two servers use different statuses for it. */
export async function refused({ compare, at }: Bench) {
  for (const [list, caller] of [
    [bySide.purchases, "owner"],
    [bySide.sales, "owner"],
    [postage, "platform admin"],
  ] as const)
    for (const query of ["limit=ten", "limit=2.5", "offset=0.5", "offset=x", "offset=1e19", "offset=Infinity"]) {
      const path = `${list}?${query}`;
      await compare.alone(path, "typescript", at(path, caller), "front", 500);
      const answer = await compare.alone(path, "native", at(path, caller), "front", 400);
      const { code } = answer.json<Readonly<{ error: Readonly<{ code: string }> }>>().error;
      compare.note(path, code === "invalid_query" ? null : `is ${code}`);
    }
}
