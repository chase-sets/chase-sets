import { startTypeScriptApi } from "./hosts";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { Comparison, type Answers, type Ask } from "./compare";
import { sides } from "./databases";
import { bought, profiles } from "./agent-commerce-subject";
import { append, type Fact } from "./checkout-cart-fixtures";
import { paymentId, sessionId } from "./checkout-fixtures";
import { cancelled, fact, ordered, started } from "./checkout-sessions";
import { locked, open as unchosen } from "./ordering-checkout";
import { offer, product, type Thing } from "./ordering-checkout-fixtures";
import { guest } from "./ordering-fixtures";
import { until } from "./streams";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Headers = Readonly<Record<string, string>>;
type Told = Readonly<{
  ucp: Readonly<{ status: string }>;
  status?: string;
  messages?: readonly Readonly<{ code: string }>[];
  line_items?: readonly Readonly<{ id: string; item: Readonly<{ title: string; price: number }> }>[];
  totals?: readonly Readonly<{ type: string; amount: number }>[];
  currency?: string;
  continue_url?: string;
  links?: readonly Readonly<{ url: string }>[];
  order?: Readonly<{ id: string; permalink_url: string }>;
}>;

const path = (session: string) => `/ucp/v1/checkout-sessions/${session}`;
const from = (address: string): Headers => ({ "ucp-agent": `profile="${address}"` });
const its = from(profiles.granted);
/** The TypeScript API asks itself what a checkout comes to, at the host it was asked at. So that is not another. */
const ask = (session: number | string, headers: Headers): Ask => ({
  path: path(typeof session === "number" ? sessionId(session) : session),
  headers: { ...its, ...headers },
});

const codes = ({ ucp, status, messages = [] }: Told) =>
  [ucp.status, status, ...messages.map(({ code }) => code)].filter(Boolean).join();
const unpaid = "success,requires_escalation,payment_required";
const invalid = "error,validation_failed";

/** What was expected of an answer that is the same on both sides. */
function expected({ compare }: Bench, name: string, { native }: Answers, wanted: string, tell = codes) {
  if (native.status !== 200) return;
  const told = tell(native.json<Told>());
  compare.note(name, told === wanted ? null : `is ${told}, not ${wanted}`);
}
const prices = ({ line_items = [] }: Told) => line_items.map(({ item }) => item.price).join();
const total = ({ totals = [] }: Told) => String(totals.find(({ type }) => type === "total")?.amount);

/** The session with an event nobody knows. */
const unheard = 990;

/** Stores the history of a checkout on both sides. */
async function store({ databases }: Bench, n: number, history: readonly Fact[]) {
  for (const side of sides) await append(databases.on(side, "checkout"), `checkout.session-${sessionId(n)}`, history);
}

/** A checkout of the owner that nothing has come of yet. */
const begun = (n: number, change: Row = {}) =>
  started(n, {
    buyerAccountId: accounts.owner,
    lines: [locked("plain")],
    handoffExpiresAt: ago(-hour),
    ...change,
  });

/** Stores checkouts one after the other, and asks for each as the owner's agent does. */
const asks = (bench: Bench, first: number) => {
  let next = first;
  return async (name: string, history: (n: number) => readonly Fact[], wanted: string, tell?: typeof codes) => {
    const n = (next += 1);
    await store(bench, n, history(n));
    const title = `a checkout: ${name}`;
    const answers = await bench.compare.same(title, 200, ask(n, bench.fixture.callers.owner.headers));
    expected(bench, title, answers, wanted, tell);
    return { n, title, answers };
  };
};

/** The owner's checkout and a guest's, for whoever asks. */
export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  const [own, ofGuest] = [401, 402];
  await store(bench, own, [begun(own)]);
  await store(bench, ofGuest, [begun(ofGuest, { buyerAccountId: guest })]);
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const mayRead = may?.some((permission) => ["orders.view", "guest-checkout.manage"].includes(permission));
    for (const session of [own, ofGuest]) {
      const title = `checkout ${session} for ${name}`;
      const answers = await compare.same(title, 200, ask(session, headers));
      const told = codes(answers.native.json<Told>());
      const refused = !may ? "error,authentication_required" : mayRead ? null : "error,authorization_forbidden";
      const is = refused ? told === refused : [unpaid, "error,not_found"].includes(told);
      compare.note(title, is ? null : `is ${told}`);
      // Whoever is let in under one profile does not come with another.
      const others = ask(session, { ...headers, ...from(profiles.other) });
      await compare.same(`${title} elsewhere`, name.includes("agent") ? 403 : 200, others);
    }
    const silent = await compare.same(`${name} without a platform`, 400, { path: path(sessionId(own)), headers });
    const code = codes(silent.native.json<Told>());
    compare.note(`${name} without a platform`, code === "error,invalid_profile_url" ? null : `is ${code}`);
  }
  const { owner, "checkout guest": buyer } = fixture.callers;
  expected(bench, "the owner's", await compare.same("the owner's", 200, ask(own, owner.headers)), unpaid);
  expected(bench, "the guest's", await compare.same("the guest's", 200, ask(ofGuest, buyer.headers)), unpaid);
  await compare.same("HEAD of a checkout", 200, { ...ask(own, owner.headers), method: "HEAD" });
  const searching = ask(own, { ...owner.headers, ...from(profiles.searching) });
  const other = await compare.same("one that only searches", 200, searching);
  expected(bench, "one that only searches", other, "error,capabilities_incompatible");
}

/** A quote of some listings, each with what one of it costs. */
const quote = (of: Readonly<Partial<Record<Thing, string | null>>>, change: Row = {}) => ({
  revision: "rev_1",
  optimizationGoal: "lowest-total",
  readyLineKeys: ["line_1"],
  unavailableLineKeys: [],
  sellerGroups: [
    {
      lines: Object.entries(of).map(([thing, estimatedUnitPriceAmount]) => ({
        listingId: offer(thing as Thing),
        estimatedUnitPriceAmount,
      })),
    },
  ],
  unavailableLines: [],
  totals: { itemSubtotalAmount: "41.00", shippingAmount: "1.25", salesTaxAmount: "0.75", totalAmount: "43.00" },
  materialChangeReasons: [],
  ...change,
});
const quoted = (snapshot: Row): Row => ({ fulfillmentPreviewRevision: "rev_1", fulfillmentPreviewSnapshot: snapshot });
/** After it, what was quoted is only what was quoted last. */
const chosen = fact("shipping-option-selected", { shippingOption: "standard", selectedAt: ago(hour) });

export async function open(bench: Bench) {
  const check = asks(bench, 500);
  const gone = "success,incomplete,item_unavailable";
  const plain = quote({ plain: "41.00" });
  for (const [name, change, wanted] of [
    ["of one card", {}, unpaid],
    ["of two of it", { lines: [locked("plain", 2)] }, unpaid],
    ["of another seller", { lines: [locked("another")] }, unpaid],
    ["with fees that differ", { lines: [locked("locks", 3)] }, unpaid],
    ["of a free one", { lines: [locked("free")] }, unpaid],
    ["expedited", { shippingOption: "expedited" }, unpaid],
    ["in few parcels", { optimizationGoal: "fewest-shipments" }, unpaid],
    ["without an end", { handoffExpiresAt: null }, unpaid],
    ["without a title", { lines: [locked("plain", 1, 1, { itemTitle: null, productSummary: "Holo" })] }, unpaid],
    ["without any words", { lines: [locked("plain", 1, 1, { itemTitle: null })] }, unpaid],
    ["with odd words", { lines: [locked("plain", 1, 1, { itemTitle: "R\u00fanir \u{1f409} <b>" })] }, unpaid],
    ["without a line id", { lines: [locked("plain", 1, 1, { cartLineId: null })] }, unpaid],
    ["with an offer", { lines: [locked("plain", 2, 1, { offerPriceAmount: "12.5" })] }, unpaid],
    // Only the first is asked of Ordering, and nothing says what the other costs.
    ["of two cards", { lines: [locked("plain"), locked("another")] }, invalid],
    [
      "of two cards, with an offer",
      { lines: [locked("plain"), locked("another", 1, 1, { offerPriceAmount: "3.00" })] },
      unpaid,
    ],
    ["that nobody sells", { lines: [locked("withheld")] }, invalid],
    ["of more than there are", { lines: [locked("plain", 99)] }, invalid],
    ["that nobody sells, with an offer", { lines: [locked("withheld", 1, 1, { offerPriceAmount: "3.00" })] }, gone],
    ["with its own quote", quoted(plain), unpaid],
    ["with a quote that lacks a price", quoted(quote({ another: "41.00" })), invalid],
    ["with a quote of nothing", quoted(quote({ plain: null })), invalid],
    ["with a quote nobody can add up", quoted({ ...plain, totals: { itemSubtotalAmount: "x" } }), invalid],
    ["with a quote of parts of a cent", quoted(quote({ plain: "1.005" })), invalid],
    // What Ordering says now counts for whether it can be bought, though its own quote has the price.
    ["that is gone, with its own quote", { lines: [locked("withheld")], ...quoted(quote({ withheld: "9.00" })) }, gone],
    ["without lines", { lines: [] }, invalid],
    ["of what is best", { lines: [unchosen("plain")] }, invalid],
    ["from nowhere", { lines: [locked("nowhere")] }, invalid],
    ["of half a card", { lines: [locked("plain", 0.5)] }, invalid],
    ["of a cart nobody judged", { sourceType: "cart" }, "error,readiness_snapshot_stale"],
  ] as const satisfies readonly (readonly [string, Row, string])[])
    await check(name, (n) => [begun(n, change)], wanted);

  // What was quoted last has the price of what cannot be had any more.
  const last = quoted(quote({ withheld: "9.00", another: "8.00" }));
  await check("that is gone since", (n) => [begun(n, { lines: [locked("withheld")], ...last }), chosen], gone);
  const both = { lines: [locked("plain"), locked("another", 2)], ...last };
  await check("of two, quoted before", (n) => [begun(n, both), chosen], "2000,800", prices);
  await check("quoted at 41 dollars", (n) => [begun(n, quoted(plain))], "4300", total);
  await check("quoted at 41 dollars before", (n) => [begun(n, quoted(plain)), chosen], "2000", prices);

  // One that only its page knows.
  const n = 590;
  for (const side of sides)
    await insert(bench.databases.on(side, "checkout"), "checkout_session_pages", {
      session_id: sessionId(n),
      buyer_account_id: accounts.owner,
      source_type: "buy-now",
      shipping_option: "standard",
      lines: [locked("plain")],
      created_at: ago(day),
      updated_at: ago(day),
    });
  const { headers } = bench.fixture.callers.owner;
  expected(bench, "a page alone", await bench.compare.same("a page alone", 200, ask(n, headers)), unpaid);
}

export async function ended(bench: Bench) {
  const check = asks(bench, 600);
  const priced = quoted(quote({ plain: "41.00" }));
  const over = { handoffExpiresAt: ago(hour) };
  const canceled = "success,canceled";
  const expired = `${canceled},checkout_expired`;
  await check("expired", (n) => [begun(n, { ...priced, ...over })], expired);
  await check("expired, quoted before", (n) => [begun(n, { ...priced, ...over }), chosen], expired);
  await check("expired without a quote", (n) => [begun(n, over)], "error,not_found");
  await check("cancelled", (n) => [begun(n, priced), cancelled()], canceled);
  await check("cancelled, quoted before", (n) => [begun(n, priced), chosen, cancelled()], canceled);
  await check("cancelled without a quote", (n) => [begun(n), cancelled()], "error,not_found");
  await check("cancelled and expired", (n) => [begun(n, { ...priced, ...over }), cancelled()], canceled);
  await check("with an end that is none", (n) => [begun(n, { ...priced, handoffExpiresAt: "soon" })], unpaid);
  for (const [name, amounts, wanted] of [
    ["with spaces", { itemSubtotalAmount: " 41 ", totalAmount: "43.5" }, canceled],
    ["below nothing", { shippingAmount: "-1.00" }, invalid],
    ["that is a number", { shippingAmount: 1 }, invalid],
    ["that is empty", { salesTaxAmount: "" }, invalid],
    ["that is missing", { totalAmount: null }, invalid],
    ["in thousands", { totalAmount: "1,000.00" }, invalid],
    ["of ten thousand million", { totalAmount: "9999999999.99" }, canceled],
    ["of more than that", { totalAmount: "10000000000.00" }, invalid],
  ] as const) {
    const plain = quote({ plain: "41.00" });
    const snapshot = { ...plain, totals: { ...plain.totals, ...amounts } };
    await check(`an amount ${name}`, (n) => [begun(n, quoted(snapshot)), cancelled()], wanted);
  }
  await check(
    "a quote without totals",
    (n) => [begun(n, quoted({ ...quote({ plain: "41.00" }), totals: null })), cancelled()],
    invalid,
  );
}

/** Orders came of a checkout. Their events name no place in Ordering, which nobody waits for. */
const with_ = (...orders: readonly number[]) =>
  ordered({ orderIds: orders.map((order) => id("ord", order)), orderWriteCommitPositions: [] });
const paidWith = (n: number) => fact("payment-started", { paymentId: paymentId(n), recordedAt: ago(hour) });
const payments = { captured: 701, waiting: 702, failed: 703, ofAnother: 704, foreign: 705, blank: 706, unknown: 799 };

export async function sold(bench: Bench) {
  const check = asks(bench, 700);
  const { waiting, ready, readyToo, cancelled: over, ofAnother, unknown } = bought;
  for (const [n, change] of [
    [payments.captured, { status: "captured" }],
    [payments.waiting, { status: "pending-confirmation" }],
    [payments.failed, { status: "failed" }],
    [payments.ofAnother, { status: "captured", buyer_account_id: accounts.stranger, currency_code: "eur" }],
    [payments.foreign, { status: "captured", currency_code: " eur " }],
    [payments.blank, { status: "captured", currency_code: " " }],
  ] as const)
    for (const side of sides)
      await insert(bench.databases.on(side, "checkout"), "checkout_payment_summary_pages", {
        payment_id: paymentId(n),
        buyer_account_id: accounts.owner,
        amount: "15.50",
        currency_code: "usd",
        processor_client_secret: null,
        created_at: ago(day),
        ...change,
      });

  const paying = "success,complete_in_progress";
  const done = "success,completed";
  const currency = ({ currency }: Told) => String(currency);
  await check("with an order", (n) => [begun(n), with_(waiting)], unpaid);
  for (const [name, payment, wanted] of [
    ["captured", payments.captured, paying],
    ["to be confirmed", payments.waiting, "success,requires_escalation,payment_confirmation_required"],
    ["failed", payments.failed, unpaid],
    ["of another", payments.ofAnother, unpaid],
    ["nobody knows", payments.unknown, unpaid],
  ] as const)
    await check(`with a payment ${name}`, (n) => [begun(n), with_(waiting), paidWith(payment)], wanted);
  await check("paid in euros", (n) => [begun(n), with_(waiting), paidWith(payments.foreign)], "EUR", currency);
  await check("paid in nothing", (n) => [begun(n), with_(waiting), paidWith(payments.blank)], "USD", currency);
  await check(
    "whose payment is another's",
    (n) => [begun(n), with_(waiting), paidWith(payments.ofAnother)],
    "USD",
    currency,
  );

  const page = ({ order }: Told) => String(order?.permalink_url);
  await check("with an order that is paid", (n) => [begun(n), with_(ready)], done);
  await check(
    "with a page of its order",
    (n) => [begun(n), with_(ready)],
    `http://api.test/account/purchases/${id("ord", ready)}`,
    page,
  );
  await check("with two that are", (n) => [begun(n), with_(ready, readyToo)], done);
  await check(
    "with a page of both",
    (n) => [begun(n), with_(readyToo, ready)],
    "http://api.test/account/purchases",
    page,
  );
  await check("what both come to", (n) => [begun(n), with_(readyToo, ready)], "4998", total);
  await check("with one of two that is", (n) => [begun(n), with_(ready, waiting)], unpaid);
  // An order that ended has none of the listings, unless they were offered for.
  const offered = { lines: [locked("plain", 1, 1, { offerPriceAmount: "2.00" })] };
  await check("with an order that ended", (n) => [begun(n), with_(over)], invalid);
  await check("with an order that ended, offered for", (n) => [begun(n, offered), with_(over)], "success,canceled");
  await check("with one that ended and one that is paid", (n) => [begun(n), with_(over, ready)], unpaid);

  // Until each order is there, what was quoted last stands in for them.
  const priced = quoted(quote({ plain: "41.00" }));
  for (const [name, orders] of [
    ["an order nobody made", [unknown]],
    ["an order of another", [ofAnother]],
    ["an order that is not there beside one that is", [ready, unknown]],
  ] as const) {
    await check(`with ${name}`, (n) => [begun(n), with_(...orders)], "error,not_found");
    await check(`with ${name}, quoted before`, (n) => [begun(n, priced), with_(...orders)], "4300", total);
  }
  await check("that expired since", (n) => [begun(n, { handoffExpiresAt: ago(hour) }), with_(waiting)], unpaid);
  await check("that was cancelled since", (n) => [begun(n), with_(waiting), cancelled()], "success,canceled");
  await check(
    "with two lines of which one was bought",
    (n) => [begun(n, { lines: [locked("plain"), locked("another")] }), with_(waiting)],
    invalid,
  );
  await check(
    "from an Offer",
    (n) => [
      begun(n, { sourceType: "offer-intent" }),
      fact("offer-submitted", { offerId: id("ofr", 1), recordedAt: ago(hour) }),
    ],
    unpaid,
  );
}

export async function missing(bench: Bench) {
  const { compare, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const shape = "error,invalid_request";
  const none = "error,not_found";
  for (const [name, session, wanted] of [
    ["one nobody began", sessionId(9_999), none],
    ["one in small letters", `chk_${"a".repeat(26)}`, none],
    ["the longest name", `chk_${"Z9".repeat(16)}`, none],
    ["a name too short", `chk_${"a".repeat(25)}`, shape],
    ["a name too long", `chk_${"a".repeat(33)}`, shape],
    ["a name with a dash", `chk_${"a".repeat(26)}-`, shape],
    ["an odd name", "%F0%9F%90%89", shape],
    ["an order", id("ord", bought.waiting), shape],
    ["a space", "%20", shape],
    ["more than a name", `${sessionId(1)}%2F1`, shape],
  ] as const)
    expected(bench, name, await compare.same(name, 200, ask(session, headers)), wanted);
  for (const [name, end] of [
    ["a name with a line end", "%0A"],
    ["a name with a zero in it", "%00"],
  ] as const) {
    const odd = ask(`chk_${"a".repeat(26)}${end}`, headers);
    expected(bench, name, await compare.same(name, 200, odd, { relayed: true }), shape);
  }
}

/** Only of one with orders, because the TypeScript API asks itself the rest at the host it is told. */
export async function addresses(bench: Bench) {
  const { compare, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const n = 801;
  await store(bench, n, [begun(n), with_(bought.waiting)]);
  const shop = { "x-forwarded-proto": "https", "x-forwarded-host": "shop.example" };
  for (const [name, more, origin] of [
    ["at the shop", {}, "https://shop.example"],
    ["at a port", { "x-forwarded-host": "shop.example:8443" }, "https://shop.example:8443"],
    ["at the usual port", { "x-forwarded-host": "shop.example:443" }, "https://shop.example"],
    ["in capitals", { "x-forwarded-host": "SHOP.example" }, "https://shop.example"],
    ["at this machine", { "x-forwarded-host": "localhost:6182", "x-forwarded-proto": "http" }, "http://localhost:6182"],
  ] as const) {
    const answers = await compare.same(name, 200, ask(n, { ...headers, ...shop, ...more }));
    const told = ({ continue_url, links = [] }: Told) => [continue_url, ...links.map(({ url }) => url)].join();
    // The page to go on at is at the host as it was named, with its port.
    const session = `${origin}${name === "at the usual port" ? ":443" : ""}/checkout/buy/session/${sessionId(n)}`;
    const pages = [session, `${origin}/terms`, `${origin}/privacy`];
    expected(bench, name, answers, pages.join(), told);
  }
}

/** While nobody may check out, nothing says what a checkout would come to. What came of one is told. */
export async function closed(bench: Bench) {
  const { databases, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const [begunOne, soldOne, endedOne] = [811, 812, 813];
  const priced = quoted(quote({ plain: "41.00" }));
  await store(bench, begunOne, [begun(begunOne, priced)]);
  await store(bench, soldOne, [begun(soldOne), with_(bought.waiting)]);
  await store(bench, endedOne, [begun(endedOne, priced), cancelled()]);
  const api = await startTypeScriptApi(databases.urls.typescript, false, false, undefined, false, true);
  try {
    await bench.restart({ CHASE_SETS_CHECKOUT_CLOSED: "true" });
    const { port } = bench.native();
    const compare = new Comparison(
      () => ({ typescript: { front: api.port, back: api.port }, native: { front: port, back: port } }),
      false,
    );
    for (const [name, session, wanted] of [
      ["one nothing came of", begunOne, invalid],
      ["one with an order", soldOne, unpaid],
      ["one that ended", endedOne, "success,canceled"],
    ] as const) {
      const title = `${name}, while it is closed`;
      expected({ ...bench, compare }, title, await compare.same(title, 200, ask(session, headers)), wanted);
    }
    compare.settle();
  } finally {
    await api.close();
    await bench.restart();
  }
  const again = "one nothing came of, once it is open";
  expected(bench, again, await bench.compare.same(again, 200, ask(begunOne, headers)), unpaid);
}

/** Whatever cannot be read, an agent is told only that its request could not be completed. */
export async function unread(bench: Bench) {
  const { compare, fixture, databases, hosts } = bench;
  const { headers } = fixture.callers.owner;
  const [begunOne, soldOne] = [821, 822];
  await store(bench, begunOne, [begun(begunOne)]);
  await store(bench, soldOne, [begun(soldOne), with_(bought.waiting), paidWith(payments.captured)]);
  await store(bench, unheard, [begun(unheard), fact("dreamt-of", {})]);
  const unknown = "one with an event nobody knows";
  expected(bench, unknown, await compare.same(unknown, 200, ask(unheard, headers)), invalid);
  for (const [database, table, session] of [
    ["checkout", "checkout_session_pages", begunOne],
    ["checkout", "event_store_events", begunOne],
    ["checkout", "checkout_payment_summary_pages", soldOne],
    ["ordering", "ordering_order_pages", soldOne],
    ["ordering", "ordering_order_line_pages", soldOne],
    ["ordering", "ordering_market_listing_inputs", begunOne],
    ["commercial-terms", "platform_policy_documents", begunOne],
  ] as const) {
    const everywhere = async (sql: string) => {
      for (const side of sides) await databases.on(side, database).query(sql);
    };
    await everywhere(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    const away = `one without ${table} of ${database}`;
    const answers = await compare.same(away, 200, ask(session, headers));
    await everywhere(`ALTER TABLE ${table}_away RENAME TO ${table}`);
    if (database !== "commercial-terms") expected(bench, away, answers, invalid);
    const back = `${table} of ${database} is back`;
    const wanted = session === soldOne ? "success,complete_in_progress" : unpaid;
    expected(bench, back, await compare.same(back, 200, ask(session, headers)), wanted);
  }
  const isTold = hosts.logs().includes("checkout.agent.read-failed");
  compare.note("the log of what could not be read", isTold ? null : "says nothing of it");
}

export async function relayed(bench: Bench) {
  const { compare, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  const n = 831;
  await store(bench, n, [begun(n), with_(bought.waiting)]);
  await compare.same("one for a page", 200, ask(n, { ...headers, origin: "https://shop.example" }), relay);
  await compare.same("one for a page of ours", 200, ask(n, { ...headers, "sec-fetch-site": "same-origin" }));
  const odd = { ...headers, "x-forwarded-host": "caller@shop.example" };
  await compare.same("one at a host that is none", 200, ask(n, odd), relay);
  const whole = ask(n, headers);
  await compare.same("one with a slash", 404, { ...whole, path: `${whole.path}/` }, relay);
}

/** No log holds a token nor what somebody buys. */
export async function logs({ compare, fixture, hosts }: Bench) {
  await until(() => hosts.exported().includes("/ucp/v1/checkout-sessions/{id}"));
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "checkout.agent.read-failed"],
    ["what was exported", hosts.exported(), "/ucp/v1/checkout-sessions/{id}"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `does not hold ${told}`);
    for (const secret of [...fixture.secrets, product("plain")])
      compare.note(name, text.includes(secret) ? "holds a secret" : null);
  }
}
