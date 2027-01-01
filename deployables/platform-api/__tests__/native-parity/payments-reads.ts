import { everyCaller, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Answer, Answers, Ask } from "./compare";
import { sides } from "./databases";
import { preview, recovery, status } from "./payments-checkout";
import {
  broken,
  followed,
  funded,
  fundings,
  inputs,
  offered,
  orderId,
  pages,
  payment,
  reserved,
  session,
  streams,
  unfunded,
} from "./payments-fixtures";

type Lines = readonly Readonly<Record<string, unknown>>[];

export const single = (n: number) => `/account/payments/${payment(n)}`;
export const timeline = (n: number) => `${single(n)}/timeline`;
export const start = (n: number) => `/account/checkout/payment-start/${session(n)}`;
export const orders = "/account/order-inputs";
export const ordersOf = (...ids: readonly string[]) => `${orders}?orderIds=${encodeURIComponent(ids.join(","))}`;
export const usableMethods = "/account/checkout/saved-instruments";
export const feePolicy = "/account/marketplace-checkout-fee-policy";
export const methods = "/account/payment-methods";
export const walletFundings = "/account/wallet-fundings";
export const canFund = `${walletFundings}/availability`;
export const oneFunding = (n: number) => `${walletFundings}/${id("wfp", n)}`;

/** What was expected of an answer that is the same on both sides. */
export function expected({ compare }: Bench, name: string, answer: Answer, told: () => unknown, right: unknown) {
  if (answer.status !== 200) return;
  const [is, not] = [JSON.stringify(told()), JSON.stringify(right)];
  compare.note(name, is === not ? null : `has ${is}, not ${not}`);
}

/** Stored data that cannot be read: each side has its own status, and the native one gives no reason. */
export async function unread({ compare }: Bench, name: string, ask: Ask, typescript = 400) {
  await compare.alone(name, "typescript", ask, "front", typescript);
  const answer = await compare.alone(name, "native", ask, "front", 500);
  const { error } = answer.json<Readonly<{ error: Readonly<{ message: string }> }>>();
  compare.note(name, error.message === "Internal server error." ? null : `says ${error.message}`);
}

/** Who one payment belongs to, where it is not the owner. */
const callerOf = (name: string): CallerName =>
  name === "ofGuest" ? "checkout guest" : name === "ofStranger" ? "stranger" : "owner";

type Payment = Readonly<Record<string, unknown>> & Readonly<{ provider_events: Lines }>;

export async function details(bench: Bench) {
  const { compare, at } = bench;
  const told = new Map<string, Answers>();
  for (const [kind, all] of Object.entries({ page: pages, "stream alone": streams }))
    for (const [name, n] of Object.entries(all)) {
      const title = `${name}, from its ${kind}`;
      told.set(title, await compare.same(title, 200, at(single(n), callerOf(name))));
    }
  for (const [name, n] of Object.entries(broken))
    await unread(bench, name, at(single(n), "owner"), n === broken.unknownEvent ? 500 : 400);

  /** What confirms a payment, and how many of the provider's events are told. */
  for (const [title, confirms, redirects, events] of [
    ["open, from its page", true, true, 3],
    ["captured, from its page", false, false, 25],
    ["failed, from its page", false, false, 0],
    ["redirected, from its page", false, true, 0],
    ["waiting, from its page", false, false, 0],
    ["odd, from its page", false, true, 0],
    ["blank, from its page", true, true, 1],
    ["begun, from its stream alone", false, false, 0],
    ["attached, from its stream alone", true, true, 0],
    ["seen, from its stream alone", true, true, 0],
    ["captured, from its stream alone", false, false, 0],
  ] as const) {
    const { native } = told.get(title)!;
    const shown = () => {
      const one = native.json<Payment>();
      return [
        one.processor_client_secret !== null,
        one.processor_publishable_key === "pk_seed_offline",
        one.processor_redirect_url !== null,
        one.provider_events.length,
      ];
    };
    expected(bench, title, native, shown, [confirms, confirms, redirects, events]);
  }

  for (const [title, ...right] of [
    ["disputed, from its page", "lost", "2026-12-01T10:12:00.000Z"],
    ["disputed, from its stream alone", "open", null],
    ["won, from its stream alone", "won", "2026-12-01T10:05:00.000Z"],
    ["lost, from its stream alone", "lost", "2026-12-01T10:04:00.000Z"],
    ["captured, from its page", null, null],
  ] as const) {
    const { native } = told.get(title)!;
    const standing = () => {
      const one = native.json<Payment>();
      return [one.dispute_state, one.dispute_ended_at];
    };
    expected(bench, `the dispute of ${title}`, native, standing, right);
  }

  for (const [name, path, caller] of [
    ["a payment of another", single(pages.ofStranger), "owner"],
    ["a guest's payment", single(pages.ofGuest), "owner"],
    ["the owner's payment", single(pages.open), "stranger"],
    ["the owner's payment", single(pages.open), "checkout guest"],
    ["a payment of another, from its stream", single(streams.ofStranger), "owner"],
    ["the owner's payment, from its stream", single(streams.captured), "stranger"],
    ["no such payment", single(9_999), "owner"],
    ["a payment by a name", "/account/payments/nothing", "owner"],
    ["a payment by an odd name", "/account/payments/%F0%9F%90%89", "owner"],
    ["a payment by its reference", "/account/payments/pi_parity_1", "owner"],
  ] as const)
    await compare.same(`${name}, asked by ${caller}`, 404, at(path, caller));
  for (const asked of ["0", "", "true", "01", "1%20"])
    await compare.same(
      `a payment with readProcessorStatus=${asked}`,
      200,
      at(`${single(pages.open)}?readProcessorStatus=${asked}`, "owner"),
    );
}

/** An agent is not told what confirms a payment, nor where the provider goes on with it. The account's owner is. */
export async function byAgents({ databases, ...bench }: Bench) {
  const { compare, at } = bench;
  const address = "https://hooks.example.test/go/src_parity?client_secret=src_client_secret_parity";
  for (const side of sides)
    await databases
      .on(side, "payments")
      .query("UPDATE payments_payment_pages SET processor_redirect_url = $1 WHERE payment_id = $2", [
        address,
        payment(pages.open),
      ]);
  for (const [name, n, isTold] of [
    ["open", pages.open, true],
    ["redirected", pages.redirected, true],
    ["captured", pages.captured, false],
    ["seen, from its stream alone", streams.seen, true],
  ] as const) {
    const { native: whole } = await compare.same(`${name}, by its owner`, 200, at(single(n), "owner"));
    const { native } = await compare.same(`${name}, by an agent`, 200, at(single(n), "agent that sells"));
    if (whole.status !== 200 || native.status !== 200) continue;
    const { processor_client_secret: secret, processor_redirect_url: url, ...rest } = whole.json<Payment>();
    compare.note(`${name}, by its owner`, ((secret ?? url) !== null) === isTold ? null : "is told another thing");
    const { processor_client_secret, processor_redirect_url, ...left } = native.json<Payment>();
    const title = `${name}, by an agent`;
    compare.note(title, processor_client_secret === null && processor_redirect_url === null ? null : "is told of it");
    compare.note(title, JSON.stringify(left) === JSON.stringify(rest) ? null : "lacks something else");
    for (const word of ["client_secret=", "_secret_"])
      compare.note(title, native.text.includes(word) ? `holds ${word}` : null);
    await compare.same(`the timeline of ${title}`, n === streams.seen ? 404 : 200, at(timeline(n), "agent that sells"));
  }
}

type Timeline = Readonly<{ items: readonly Readonly<{ occurred_at: string; kind: string }>[] }>;

export async function timelines(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, kinds] of [
    ["cancelled", ["payment-created"]],
    ["redirected", ["payment-created"]],
    ["odd", ["payment-created"]],
    ["waiting", ["payment-created"]],
    ["ofGuest", ["payment-created"]],
    ["ofStranger", ["payment-created"]],
    [
      "open",
      [
        "payment-created",
        "create-payment-intent",
        "payment_intent.succeeded",
        "payment_intent.succeeded",
        "payment_intent.created",
      ],
    ],
    [
      "captured",
      [
        "create-payment-intent",
        "payment-created",
        "payment-captured",
        ...Array.from({ length: 25 }, () => "payment_intent.succeeded"),
      ],
    ],
    ["failed", ["payment-created", "payment-failed"]],
    ["refunded", ["payment-created", "refund", "payment-captured", "payment-refunded"]],
    ["disputed", ["payment-created", "payment-captured", "payment-disputed"]],
    ["blank", ["payment-created", "payment_intent.succeeded"]],
  ] as const) {
    const title = `the timeline of ${name}`;
    const { native } = await compare.same(title, 200, at(timeline(pages[name]), callerOf(name)));
    if (native.status !== 200) continue;
    const told = (of: "kind" | "occurred_at") => native.json<Timeline>().items.map((item) => item[of]);
    expected(bench, title, native, () => told("kind"), kinds);
    expected(bench, `${title}, by time`, native, () => told("occurred_at"), told("occurred_at").sort());
  }
  for (const [name, path, caller] of [
    ["one that only its events tell of", timeline(streams.captured), "owner"],
    ["one of another", timeline(pages.ofStranger), "owner"],
    ["one of a guest", timeline(pages.ofGuest), "stranger"],
    ["none", timeline(9_999), "owner"],
  ] as const)
    await compare.same(`the timeline of ${name}`, 404, at(path, caller));
}

export async function starts(bench: Bench) {
  const { compare, at } = bench;
  const begins = async (name: string, n: number, state: string, caller: CallerName = "owner") => {
    const { native } = await compare.same(`${name}, asked by ${caller}`, 200, at(start(n), caller));
    const right = state === "recorded" ? { state, paymentId: payment(n) } : { state };
    expected(bench, `${name}, asked by ${caller}`, native, () => native.json(), right);
  };
  for (const [name, n] of Object.entries(pages)) {
    const state = name === "waiting" ? "ambiguous" : name === "blank" || name === "odd" ? "not-started" : "recorded";
    await begins(`a page: ${name}`, n, state, callerOf(name));
  }
  for (const [name, state] of [
    ["unknown", "ambiguous"],
    ["begun", "ambiguous"],
    ["attached", "recorded"],
    ["rejected", "not-started"],
    ["failedAsRecorded", "recorded"],
    ["failedBefore", "not-started"],
    ["ofStranger", "recorded"],
    ["ofGuest", "recorded"],
  ] as const)
    await begins(`reserved: ${name}`, reserved[name], state, callerOf(name));
  await unread(bench, "reserved: broken", at(start(reserved.broken), "owner"));

  for (const [name, state, last] of [
    ["recorded", "recorded", 82],
    ["begun", "ambiguous", 84],
    ["rejected", "not-started", 86],
    ["recordedThird", "recorded", 89],
    ["ofStranger", "not-started", 91],
    ["withPage", "recorded", 93],
    ["withIntent", "not-started", 94],
  ] as const) {
    const { native } = await compare.same(`followed: ${name}`, 200, at(start(followed[name]), "owner"));
    const right = state === "recorded" ? { state, paymentId: payment(last) } : { state };
    expected(bench, `followed: ${name}`, native, () => native.json(), right);
  }
  await begins("followed, of another", followed.recorded, "not-started", "stranger");

  await begins("a page of another", pages.ofStranger, "not-started");
  await begins("a page of the owner", pages.open, "not-started", "stranger");
  await begins("reserved by another", reserved.ofStranger, "not-started");
  await begins("reserved by the owner", reserved.attached, "not-started", "checkout guest");
  await begins("no such session", 9_999, "not-started");
  for (const odd of ["nothing", "%F0%9F%90%89", "'%7B%7D%5C"])
    await compare.same(`the session ${odd}`, 200, at(`/account/checkout/payment-start/${odd}`, "owner"));
}

type Orders = Readonly<{ orders: readonly Readonly<{ order_id: string; listing_evidence: Lines }>[] }>;

export async function orderInputs(bench: Bench) {
  const { compare, at } = bench;
  const [pictured, plain, odd] = [inputs.pictured, inputs.plain, inputs.odd].map(orderId) as [string, string, string];
  const each = (...ids: readonly string[]) =>
    `${orders}?${ids.map((one) => `orderId=${encodeURIComponent(one)}`).join("&")}`;
  for (const [name, path, right] of [
    ["one with photos", ordersOf(pictured), [pictured]],
    ["one without", ordersOf(plain), [plain]],
    ["one with odd values", ordersOf(odd), [odd]],
    ["all, as asked", ordersOf(odd, pictured, plain), [odd, pictured, plain]],
    ["one twice", ordersOf(plain, pictured, plain), [plain, pictured]],
    ["beside spaces and nothing", ordersOf(` ${plain} `, "", " ", odd), [plain, odd]],
    ["by the other name", each(odd, plain), [odd, plain]],
    ["by the other name, twice", each(` ${odd} `, odd), [odd]],
    ["by the other name, beside nothing", each("", plain), [plain]],
    ["by both names", `${ordersOf(pictured)}&orderId=${plain}`, [plain]],
    ["the first list counts", `${ordersOf(pictured)}&orderIds=${plain}`, [pictured]],
  ] as const) {
    const { native } = await compare.same(`orders: ${name}`, 200, at(path, "owner"));
    expected(bench, `orders: ${name}`, native, () => native.json<Orders>().orders.map((one) => one.order_id), right);
  }
  const shown = await compare.same("the photos of an order", 200, at(ordersOf(pictured), "owner"));
  const lines = () =>
    shown.native
      .json<Orders>()
      .orders[0]!.listing_evidence.map((line) => [line.line_id, line.item_title, (line.gallery as Lines).length > 0]);
  expected(bench, "the photos of an order", shown.native, lines, [
    [id("oln", 1), "Charizard", true],
    ["", "Item", true],
    ["7", "true", true],
  ]);
  await compare.same("a guest's order", 200, at(ordersOf(orderId(inputs.ofGuest)), "checkout guest"));
  await compare.same("a stranger's order", 200, at(ordersOf(orderId(inputs.ofStranger)), "stranger"));

  for (const [name, path, code] of [
    ["none", orders, "validation_failed"],
    ["an empty list", `${orders}?orderIds=`, "validation_failed"],
    ["only commas", ordersOf("", " ", ""), "validation_failed"],
    ["only an empty one", each(""), "validation_failed"],
    ["a blank one", each(" "), "validation_failed"],
    ["a blank one beside another", each(plain, " "), "validation_failed"],
    ["one of another", ordersOf(orderId(inputs.ofStranger)), "order_input_not_ready"],
    ["one of another beside one's own", ordersOf(plain, orderId(inputs.ofGuest)), "order_input_not_ready"],
    ["one nobody made", ordersOf(orderId(9_999)), "order_input_not_ready"],
    ["one of an odd name", each("'{}\\ \u{1F409}"), "order_input_not_ready"],
  ] as const) {
    const { native } = await compare.same(`orders: ${name}`, 404, at(path, "owner"));
    if (native.status !== 404) continue;
    const told = native.json<Readonly<{ error: Readonly<{ code: string }> }>>().error.code;
    compare.note(`orders: ${name}`, told === code ? null : `is ${told}`);
  }
}

type Items = Readonly<{ items: Lines }>;

/** What an account keeps with the provider, and what it added to its balance. */
export async function own(bench: Bench) {
  const { compare, at } = bench;
  for (const [path, caller, count] of [
    [methods, "owner", offered.inAll],
    [methods, "stranger", 1],
    [methods, "recovery", 0],
    [usableMethods, "owner", offered.atCheckout],
    [usableMethods, "stranger", 1],
    [usableMethods, "checkout guest", 1],
    [usableMethods, "recovery", 0],
    [walletFundings, "owner", 100],
    [walletFundings, "stranger", 1],
    [walletFundings, "recovery", 0],
  ] as const) {
    const name = `${path} of ${caller}`;
    const { native } = await compare.same(name, 200, at(path, caller));
    expected(bench, name, native, () => native.json<Items>().items.length, count);
    // Neither the provider's names, nor what the buyer agreed to, nor what an operator wrote.
    const kept = ["pm_parity", "cus_parity", 'fingerprint"', "consent_text", "re_parity", "pi_funding"];
    for (const word of [...kept, "evidence_parity", "operator_parity"])
      compare.note(name, native.text.includes(word) ? `tells ${word}` : null);
  }
  compare.note("fundings", fundings > 100 ? null : "are all told");
  const listed = await compare.same("wallet fundings", 200, at(walletFundings, "owner"));
  const refunds = () =>
    listed.native.json<Items>().items.find((item) => item.fundingId === id("wfp", 201))?.refunds as Lines;
  const right = [id("wfr", 1), id("wfr", 2)];
  expected(bench, "a refund's order", listed.native, () => refunds().map(({ refundId }) => refundId), right);
  const started = () =>
    listed.native
      .json<Items>()
      .items.slice(0, 3)
      .map((item) => item.paymentStarted);
  expected(bench, "payments that were started", listed.native, started, [true, false, true]);
}

/** One funding, as its own events tell it. */
export async function oneByOne(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, status, refunded, isStarted] of [
    ["quoted", "quoted", "0.00", false],
    ["captured", "captured", "0.00", true],
    ["refunded", "partially-refunded", "5.00", true],
    ["disputed", "disputed", "0.00", true],
  ] as const) {
    const { native } = await compare.same(`a funding that is ${name}`, 200, at(oneFunding(funded[name]), "owner"));
    const told = () => {
      const one = native.json<Lines[number]>();
      return [one.status, one.refundedAmount, one.paymentStarted];
    };
    expected(bench, `a funding that is ${name}`, native, told, [status, refunded, isStarted]);
    for (const word of ["pi_funding", "dp_1", "issfr_1"])
      compare.note(`a funding that is ${name}`, native.text.includes(word) ? `tells ${word}` : null);
  }
  const name = "a funding with two refunds";
  const { native } = await compare.same(name, 200, at(oneFunding(funded.refundedTwice), "owner"));
  const refunds = () => (native.json<Lines[number]>().refunds as Lines).map((one) => Object.values(one));
  expected(bench, name, native, refunds, [
    [id("wfr", 8), "2.50", "succeeded", null, "2026-12-02T12:00:00.000Z"],
    [id("wfr", 7), "1.25", "refused", "authority-refused", "2026-12-02T11:00:00.000Z"],
  ]);
  for (const word of ["re_parity", "evidence_parity", "refund_key_parity", "reservation_parity"])
    compare.note(name, native.text.includes(word) ? `tells ${word}` : null);
  await compare.same("a stranger's own funding", 200, at(oneFunding(funded.ofStranger), "stranger"));
  const own = id("wfp", funded.captured);
  for (const [name, path, caller] of [
    ["another's", oneFunding(funded.ofStranger), "owner"],
    ["the owner's", oneFunding(funded.captured), "stranger"],
    ["one nobody made", oneFunding(9_999), "owner"],
    // The list has it, and it has no events.
    ["one that only its page has", oneFunding(1), "owner"],
    ["one without a quote", oneFunding(unfunded.noQuote), "owner"],
    ["one by an odd name", `${walletFundings}/%F0%9F%90%89`, "owner"],
    ["one in small letters", `${walletFundings}/${own.toLowerCase()}`, "owner"],
    ["one with a space", `${walletFundings}/%20${own}`, "owner"],
    ["one of another kind", `${walletFundings}/${id("pay", 1)}`, "owner"],
    ["one that is too long", `${walletFundings}/${own}0`, "owner"],
  ] as const)
    await compare.same(`a funding: ${name}`, 404, at(path, caller));
  for (const name of ["unknownEvent", "oddRefund"] as const)
    await compare.same(`a funding with ${name}`, 500, at(oneFunding(unfunded[name]), "owner"));
}

/** Those who act for another account than the one that has most of it. */
const others: ReadonlySet<string> = new Set<CallerName>([
  "stranger",
  "recovery",
  "platform admin",
  "platform admin's agent of the catalog only",
  "checkout guest",
]);

export async function callers(bench: Bench) {
  await everyCaller(
    bench,
    ["orders.view", "guest-checkout.manage"],
    [
      ["GET", orders, 404],
      ["GET", usableMethods, 200],
      ["GET", start(9_999), 200],
      ["GET", feePolicy, 200],
      ["GET", status, 400],
      ["GET", preview, 200],
      ["GET", recovery, 400],
      ["GET", "/account/payments/nothing", 404],
      ["GET", "/account/payments/nothing/timeline", 404],
    ],
  );
  await everyCaller(bench, "orders.view", [["GET", methods, 200]]);
  const { compare, fixture, at } = bench;
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const [path, found] of [
      [walletFundings, 200],
      [canFund, 200],
      [oneFunding(funded.captured), others.has(name) ? 404 : 200],
    ] as const) {
      const status = refusal(caller, "orders.view") ?? found;
      await compare.same(`GET ${path} by ${name}`, status, at(path, name as CallerName));
      // The TypeScript routes take whatever is not a GET for a write, and no agent may write here.
      const writes = refusal(caller, "orders.manage") ?? (name === "agent that sells" ? 403 : found);
      const head = at(path, name as CallerName, { method: "HEAD" });
      await compare.alone(`HEAD ${path} by ${name}`, "typescript", head, "front", writes);
      await compare.alone(`HEAD ${path} by ${name}`, "native", head, "front", status);
    }
  const needs = ["orders.view", "guest-checkout.manage"] as const;
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const method of ["GET", "HEAD"])
      for (const [path, found] of [
        [single(pages.captured), !others.has(name)],
        [single(streams.attached), !others.has(name)],
        [timeline(pages.cancelled), !others.has(name)],
        [ordersOf(orderId(inputs.pictured)), !others.has(name)],
        [single(pages.ofGuest), name === "checkout guest"],
        [ordersOf(orderId(inputs.ofGuest)), name === "checkout guest"],
      ] as const) {
        const status = refusal(caller, needs) ?? (found ? 200 : 404);
        await compare.same(`${method} ${path} by ${name}`, status, at(path, name as CallerName, { method }));
      }
  // Nothing of another's payment is told to who may not see it.
  for (const caller of ["owner", "stranger"] as const) {
    const { native } = await compare.same("a guest's payment", 404, at(single(pages.ofGuest), caller));
    compare.note("a guest's payment", native.text.includes(accounts.owner) ? "names an account" : null);
  }
}
