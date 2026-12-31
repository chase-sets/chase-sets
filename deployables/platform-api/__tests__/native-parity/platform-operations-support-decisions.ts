import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Answer, Ask } from "./compare";
import { sides } from "./databases";
import { after } from "./freshness";
import { expected } from "./payments-reads";
import { caseId, caseWords, placed, type flows } from "./platform-operations-case-fixtures";
import { align, crowd, dies, gaps, leaves, stored } from "./platform-operations-feedback";
import { paths } from "./platform-operations-reads";
import {
  at,
  attempt,
  begins,
  begun,
  beside,
  cancelled,
  closed,
  doors,
  during,
  each,
  looks,
  members,
  nothing,
  opened,
  refused,
  signed,
  staff,
  tell,
  tries,
  type Data,
  type Event,
  type Line,
  type Of,
} from "./platform-operations-support-steps";
import { hour } from "./times";
import { deaths, times } from "./writes";

const context = "platform-operations";
const damaged = "product-damaged";
type Flow = (typeof flows)[number];
type Then = () => Event;

/** What an answer can be. */
const answers = [
  "provide-tracking",
  "accept-return",
  "offer-partial-refund",
  "offer-replacement",
  "issue-refund",
  "challenge-with-evidence",
  "confirm-cancellation",
  "confirm-cannot-fulfill",
  "request-support-review",
] as const;
type Kind = (typeof answers)[number];
const [returns, partly, replaces] = ["accept-return", "offer-partial-refund", "offer-replacement"] as const;
const [refunds, disputes, review] = ["issue-refund", "challenge-with-evidence", "request-support-review"] as const;
/** What support can decide. */
const ends = [
  "full-refund",
  "partial-refund",
  "return-for-refund",
  "replacement",
  "cancel-order",
  "no-action",
  "support-reviewed",
] as const;
type End = (typeof ends)[number];
const [full, part, back, swap, cancels, nothingDone, reviewed] = ends;

type Rules = Readonly<{
  answers: readonly Kind[];
  ends: readonly End[];
  /** Why it came to that, and who is responsible then. */
  reasons: Readonly<Record<string, string>>;
}>;
const rules: Readonly<Record<Flow, Rules>> = {
  "product-not-received": {
    answers: ["provide-tracking", refunds, replaces, disputes, review],
    ends: [full, swap, nothingDone, reviewed],
    reasons: { "seller-did-not-ship": "seller", "carrier-loss": "carrier", "platform-tracking-error": "platform" },
  },
  "product-not-as-described": {
    answers: [returns, partly, replaces, disputes, review],
    ends: [back, part, swap, nothingDone, reviewed],
    reasons: {
      "seller-misdescription": "seller",
      "buyer-misread-listing": "buyer",
      "shared-description-ambiguity": "shared",
    },
  },
  "product-damaged": {
    answers: [returns, partly, replaces, refunds, disputes, review],
    ends: [full, part, back, swap, reviewed],
    reasons: {
      "seller-inadequate-packaging": "seller",
      "buyer-post-delivery-damage": "buyer",
      "carrier-damage": "carrier",
      "shared-packaging-and-handling": "shared",
    },
  },
  "wrong-product-received": {
    answers: [returns, replaces, refunds, disputes, review],
    ends: [full, back, swap, reviewed],
    reasons: {
      "seller-sent-wrong-product": "seller",
      "buyer-selected-wrong-product": "buyer",
      "platform-order-routing-error": "platform",
    },
  },
  "missing-products": {
    answers: [replaces, partly, refunds, disputes, review],
    ends: [part, swap, full, reviewed],
    reasons: {
      "seller-omitted-products": "seller",
      "buyer-quantity-misunderstanding": "buyer",
      "carrier-package-loss": "carrier",
      "platform-order-record-error": "platform",
    },
  },
  "authenticity-concern": {
    answers: [disputes, returns, review],
    ends: [back, full, nothingDone, reviewed],
    reasons: { "seller-authenticity-misrepresentation": "seller", "platform-verification-error": "platform" },
  },
  "return-request": {
    answers: [returns, partly, disputes, review],
    ends: [back, part, nothingDone, reviewed],
    reasons: { "buyer-remorse": "buyer", "seller-misdescription": "seller", "shared-agreed-return": "shared" },
  },
  "buyer-cancel-request": {
    answers: ["confirm-cancellation", disputes, review],
    ends: [cancels, nothingDone, reviewed],
    reasons: { "buyer-requested-cancellation": "buyer", "shared-cancellation-cause": "shared" },
  },
  "seller-cannot-fulfill": {
    answers: ["confirm-cannot-fulfill", refunds, review],
    ends: [cancels, full, reviewed],
    reasons: { "seller-unable-to-fulfill": "seller", "platform-fulfillment-block": "platform" },
  },
  "refund-status": {
    answers: [review],
    ends: [reviewed, nothingDone],
    reasons: { "seller-refund-not-initiated": "seller", "platform-refund-processing-delay": "platform" },
  },
  "shipping-label-or-tracking": {
    answers: ["provide-tracking", review],
    ends: [reviewed, nothingDone],
    reasons: {
      "seller-shipping-error": "seller",
      "carrier-tracking-error": "carrier",
      "platform-label-error": "platform",
    },
  },
  "payment-problem": {
    answers: [review],
    ends: [reviewed, nothingDone, full],
    reasons: { "buyer-payment-method-failure": "buyer", "platform-payment-processing-error": "platform" },
  },
};
const all = Object.entries(rules) as unknown as readonly (readonly [Flow, Rules])[];

/** The end that an answer offers. */
const offered: Readonly<Partial<Record<Kind, End>>> = { [returns]: back, [partly]: part, [replaces]: swap };
const some = (end: End | undefined) => (end === part ? { refundAmount: "5.00" } : {});
const says = (kind: Kind, more: Line = {}): Line => {
  const end = offered[kind];
  return { responseType: kind, summary: caseWords, ...(end && { offerResolutionType: end }), ...some(end), ...more };
};
const asked = [
  "submittedByRole",
  "responseType",
  "summary",
  "offerResolutionType",
  "refundAmount",
  "affectedLineIds",
  "refundCurrencyCode",
];
/** The hash of an answer, with all of its parts. */
const hashOf = (body: Line) =>
  signed("record-response", Object.fromEntries(asked.map((name) => [name, body[name] ?? null])));
const first = id("sof", 1);
/** An answer of the seller. */
const answered = (bench: Bench, one: string, body: Line, more: Of = {}): Ask =>
  tries(bench, one, { path: "responses", caller: "stranger", body, hash: hashOf(body), ...more });
/** The yes of the buyer to an offer. */
const taken = (bench: Bench, one: string, offerId: string = first, more: Of = {}): Ask =>
  tries(bench, one, {
    path: `offers/${offerId}/accept`,
    caller: "owner",
    body: {},
    hash: signed("accept-offer", { offerId }),
    ...more,
  });
/** What support decides, without a finding of who is at fault. */
const verdict = (flow: Flow, end: End, more: Line = {}): Line => ({
  resolutionType: end,
  summary: caseWords,
  responsibility: "undetermined",
  evidenceBasis: { type: "insufficient-evidence", reference: "support-policy.parity.v1" },
  responsibilityReasonCode: `${flow}.conflicting-evidence`,
  ...some(end),
  ...more,
});
/** What a party asks to have decided, which is refused. */
const demands = (bench: Bench, one: string, body: unknown, caller: CallerName) =>
  bench.at(`${paths.cases}/${one}/resolve`, caller, { method: "POST", body });

const shown: Data = {
  key: "return-condition-evidence",
  label: "Photos.",
  ownerRole: "buyer",
  evidenceTypes: ["photo"],
  required: true,
  satisfiedAt: at(5 * hour),
};
/** A request whose buyer has shown all that is asked of them. */
const of = (flowType: Flow, more: Data = {}): Data => ({ flowType, checklist: [shown], ...more });
const lines =
  (currencyCode: string): Then =>
  () => [
    "affected-line-items-recorded",
    {
      affectedLineItems: [
        { lineId: "oli_a", amount: "40.00", currencyCode: "USD" },
        { lineId: "oli_b", amount: "8.00", currencyCode },
      ],
    },
  ];
const twoLines = lines("usd");
/** An answer that was given, with what it offers. */
const said =
  (kind: Kind, refundAmount: string | null = null, role: "seller" | "support" = "seller"): Then =>
  () => {
    const account = role === "seller" ? accounts.stranger : accounts.platform;
    const [responseId, submittedAt, end] = [id("srp", 1), at(3 * hour), offered[kind]];
    const undecided = { decidedByAccountId: null, decidedByRole: null, decidedAt: null, decisionSummary: null };
    const offer = end && {
      offerId: first,
      responseId,
      offeredByAccountId: account,
      offeredByRole: role,
      pendingWithRole: "buyer",
      responseType: kind,
      resolutionType: end,
      refundAmount,
      summary: caseWords,
      offeredAt: submittedAt,
      status: "pending",
      ...undecided,
    };
    const response = {
      responseId,
      responseType: kind,
      submittedByAccountId: account,
      submittedByRole: role,
      summary: caseWords,
      submittedAt,
      offerId: offer ? first : null,
    };
    return ["response-recorded", { status: "waiting-on-buyer", response, offer: offer ?? null }];
  };
const aPart = said(partly, "5.00");
const escalated: Then = () => [
  "escalated",
  { escalatedAt: at(hour), reason: caseWords, escalatedByAccountId: accounts.owner, escalatedByRole: "buyer" },
];

export const source = "support-order-refund-source-projection";
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};
/** What is known of an order's money: nothing, too little, or what was paid and what of it went back. */
export type Money = "unknown" | "unrecorded" | readonly [paid: string, refunded: string];
export const whole: Money = ["58.70", "0.00"];
export const less: Money = ["58.70", "10.00"];
const related = (one: string, prefix: "ord" | "pay") => one.replace("sup_", `${prefix}_`);
/** Two cards for 48.00, 4.00 for shipping and 5.20 of tax. */
export async function pay(bench: Bench, one: string, money: Money) {
  if (money === "unknown") return;
  const order = related(one, "ord");
  await everywhere(
    bench,
    `INSERT INTO support_order_refund_sources
       (order_id, line_ids, item_subtotal_amount, sales_tax_amount, taxable_amount, total_amount)
     VALUES ($1, '["oli_a", "oli_b"]', $2, $3, $4, $5)`,
    [order, ...(money === "unrecorded" ? [null, null, null, null] : ["48.00", "5.20", "52.00", "57.20"])],
  );
  if (money === "unrecorded") return;
  await everywhere(
    bench,
    `INSERT INTO support_order_refund_payments (payment_id, order_id, paid_amount, captured_at, refunded_amount)
     VALUES ($1, $2, $3, now(), $4), ($1 || '_failed', $2, 99, NULL, NULL)`,
    [related(one, "pay"), order, ...money],
  );
}
/** From here on the worker says that it has read every order and payment. */
export const known = (bench: Bench) =>
  everywhere(
    bench,
    `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
      VALUES ($1, $2, 'active', now())
      ON CONFLICT (target_context_name, projection_name) DO UPDATE SET state = 'active'`,
    [context, source],
  );
/** A request whose order was paid, and which its page has by now. */
async function ready(bench: Bench, change: Data, money: Money, ...events: readonly Then[]) {
  const one = await begun(bench, change, ...events);
  await pay(bench, one, money);
  return one;
}

const noAttempt = "invalid-participant-attempt";
const noText = "invalid-participant-text";
const unsettled = "We're still working out what was paid for this order. Try again in a minute.";
const notFound = "Support request not found.";
const closing = "Closed support requests cannot";
const anotherEnd = "Support request already has a different resolution.";
const pending = "Pending support offers must be accepted or declined before another response.";
const positive = "Refund amount must be greater than zero.";

/** What is no answer, and what cannot be answered or taken now. */
export async function refusals(bench: Bench) {
  await known(bench);
  const begin = (...events: readonly Then[]) => ready(bench, of(damaged), whole, ...events);
  const [one, waits, disputed, support, over, dropped] = [
    await begin(),
    await begin(aPart),
    await begin(said(disputes)),
    await begin(escalated),
    await begin(closed),
    await begin(cancelled),
  ];
  const ofBoth = await ready(bench, of(damaged, { sellerAccountId: accounts.owner }), whole);
  await nothing(bench, "what cannot be answered", async () => {
    const answer = (more: Of) => answered(bench, one, says(review), more);
    const yes = (more: Of) => taken(bench, waits, first, more);
    for (const [act, ask, noObject] of [
      ["an answer", answer, noAttempt],
      ["a yes", yes, "invalid-participant-body"],
    ] as const) {
      for (const [name, more] of [
        ["no name", { key: "" }],
        ["no hash", { hash: "" }],
        ["a short name", { key: "a".repeat(21) }],
        ["a short hash", { hash: "a".repeat(63) }],
      ] as const)
        await refused(bench, `${act} with ${name}`, 400, noAttempt, ask(more));
      await refused(bench, `${act} with another hash`, 400, "participant-hash-mismatch", ask({ hash: "0".repeat(64) }));
      await refused(bench, `${act} with more`, 400, "unknown-participant-field", ask({ body: { orderId: "ord_1" } }));
      for (const body of ["null", "[]", '"x"', "7"])
        await refused(bench, `${act} that is ${body}`, 400, noObject, ask({ body }));
      for (const body of ["", "{"]) await each(bench, `${act} that is no JSON: ${body}`, 400, 400, ask({ body }));
      await refused(bench, `${act} of others`, 403, "support-request-unavailable", ask({ caller: "recovery" }));
    }
    for (const target of [caseId(999_999), placed.quiet]) {
      const none = answered(bench, target, says(review));
      await refused(bench, `an answer to ${target}`, 403, "support-request-unavailable", none);
    }
    for (const target of ["ord_1", "sup_"])
      await refused(bench, `a yes in ${target}`, 400, "invalid-participant-target", taken(bench, target));
    await refused(bench, "a yes to a space", 400, noText, taken(bench, waits, "%20"));

    const [noAmount, noList] = ["invalid-participant-amount", "invalid-participant-list"];
    for (const [name, message, more] of [
      ["no type", noText, { responseType: null }],
      ["another type", "Support response type is not supported.", { responseType: "refund" }],
      ["no words", noText, { summary: " \ufeff" }],
      ["a number for words", noText, { summary: 7 }],
      ["too many words", noText, { summary: "a".repeat(4_001) }],
      ["an amount that is none", noAmount, { refundAmount: "5,00" }],
      ["a negative amount", noAmount, { refundAmount: "-5" }],
      ["parts of a cent", noAmount, { refundAmount: "5.001" }],
      ["a number for an amount", noText, { refundAmount: 5 }],
      ["a long amount", noText, { refundAmount: "0".repeat(21) }],
      ["a currency in small letters", "invalid-participant-currency", { refundCurrencyCode: "usd" }],
      ["a long currency", noText, { refundCurrencyCode: "EURO" }],
      ["another end", "Support resolution type is not supported.", { offerResolutionType: "refund" }],
      ["a line that is no list", noList, { affectedLineIds: "oli_a" }],
      ["a line twice", noList, { affectedLineIds: ["oli_a", "oli_a"] }],
      ["too many lines", noList, { affectedLineIds: Array.from({ length: 101 }, (_, n) => `oli_${n}`) }],
      ["a number for a line", noText, { affectedLineIds: [7] }],
      ["a line with a dot", "invalid-participant-reference", { affectedLineIds: ["oli.a"] }],
      ["the role of support", "invalid-participant-role", { submittedByRole: "support" }],
    ] as const)
      await refused(bench, `an answer with ${name}`, 400, message, answered(bench, one, says(partly, more)));
    const asBuyer = answered(bench, one, says(partly, { submittedByRole: "buyer" }));
    await refused(bench, "an answer in the name of the buyer", 403, "participant-role-mismatch", asBuyer);

    const byBuyer = "Support responses must come from the seller or support.";
    const swapped = { offerResolutionType: swap };
    const priced = { refundAmount: "1.00" };
    for (const [name, message, target, body, caller = "stranger"] of [
      ["of the buyer", byBuyer, one, says(review), "owner"],
      ["of one who is both", byBuyer, ofBoth, says(review), "owner"],
      [
        "once support has it",
        "This support request has been escalated; only support can act on it now.",
        support,
        says(review),
      ],
      ["after an offer", pending, waits, says(review)],
      [
        "that disputes it again",
        "This support request already has a seller challenge; further disagreement must be escalated.",
        disputed,
        says(disputes),
      ],
      ["after the end", `${closing} accept responses.`, over, says(review)],
      ["after it was cancelled", `${closing} accept responses.`, dropped, says(review)],
      ["that offers otherwise", "Offer resolution does not match the response type.", one, says(returns, swapped)],
      ["with an end", "Only offer responses can include an offer resolution.", one, says(review, swapped)],
      ["with an amount", "Only offer responses can include a refund amount.", one, says(review, priced)],
      ["that prices a return", "Only partial refund offers can include a refund amount.", one, says(returns, priced)],
    ] as readonly (readonly [string, string, string, Line, CallerName?])[]) {
      for (const door of doors) {
        const ask = answered(bench, target, body, { caller });
        await refused(bench, `an answer ${name}, ${door}`, 400, message, ask, door);
      }
      // Support may answer where it is not the buyer who asks or support who has it.
      if (caller === "owner" || target === support) continue;
      await refused(bench, `support's answer ${name}`, 400, message, staff(bench, target, "responses", body));
    }
    const nobodys = staff(bench, caseId(999_999), "responses", says(review));
    await refused(bench, "support's answer to nobody's", 400, notFound, nobodys);
    const noType = staff(bench, one, "responses", says(partly, { offerResolutionType: 7 }));
    await refused(bench, "an offer without its end", 400, "Support resolution type is not supported.", noType);

    const none = "No pending support offer is available.";
    const theirs = "This support offer is waiting on the other party.";
    for (const [name, message, target, offerId, caller] of [
      ["without an offer", none, one, first, "owner"],
      ["to another offer", none, waits, id("sof", 2), "owner"],
      ["of who made the offer", theirs, waits, first, "stranger"],
      ["after the end", `${closing} accept offers.`, over, first, "owner"],
    ] as const)
      for (const door of doors)
        await refused(bench, `a yes ${name}, ${door}`, 400, message, taken(bench, target, offerId, { caller }), door);
  });
  await align(bench);
}

/** Who may answer, and who may decide. */
export async function writers(bench: Bench) {
  const nobodys = caseId(999_999);
  await everyCaller(bench, "support.manage", [
    ["POST", `${paths.cases}/${nobodys}/responses`, 400],
    ["POST", `${paths.cases}/${nobodys}/offers/${first}/accept`, 400],
    ["POST", `${paths.cases}/${nobodys}/resolve`, 400],
  ]);
  await everyCaller(bench, "support.platform.manage", [
    ["POST", `${paths.queue}/${nobodys}/responses`, 400],
    ["POST", `${paths.queue}/${nobodys}/resolve`, 400],
  ]);
}

/** Every answer to every flow, of the seller and of support, and every end with every reason. */
export async function everyRule(bench: Bench) {
  const { compare } = bench;
  await known(bench);
  for (const [flow, { answers: taking, ends: ending, reasons }] of all) {
    const asks: (readonly [name: string, status: number, one: string, ask: Ask])[] = [];
    const begin = async (name: string, isAllowed: boolean, ask: (one: string) => Ask, ...events: readonly Then[]) => {
      const n = asks.length;
      const one = await begins(bench, of(flow), ...events, ...(n % 4 === 3 ? [twoLines] : []));
      await pay(bench, one, n % 3 === 0 ? "unrecorded" : less);
      asks.push([`${name} for ${flow}`, isAllowed ? 200 : 400, one, ask(one)]);
    };
    for (const kind of answers) {
      const isTaken = taking.includes(kind);
      await begin(`${kind} of the seller`, isTaken, (one) => answered(bench, one, says(kind)));
      await begin(`${kind} of support`, isTaken, (one) => staff(bench, one, "responses", says(kind)), escalated);
    }
    for (const end of ends)
      await begin(end, ending.includes(end), (one) => staff(bench, one, "resolve", verdict(flow, end)));
    for (const [reason, responsibility] of Object.entries(reasons)) {
      const body = verdict(flow, reviewed, {
        responsibility: ` ${responsibility} `,
        evidenceBasis: { type: " operator-finding ", reference: " support-policy.parity.v1 " },
        responsibilityReasonCode: ` ${flow}.${reason} `,
      });
      await begin(reason, true, (one) => staff(bench, one, "resolve", body), escalated);
    }
    await bench.sync();
    for (const [n, [name, status, , ask]] of asks.entries()) {
      const door = doors[n % 2]!;
      await compare.same(`${name}, ${door}`, status, ask, { door });
    }
    await bench.sync();
    for (const [name, , one] of asks)
      await compare.same(`the request after ${name}`, 200, bench.at(`${paths.cases}/${one}`, "owner"));
  }
  await align(bench);
}

type Row = Readonly<{
  end: End;
  money: Money;
  /** Why it is refused, if it is. */
  message?: string;
  more?: Line;
  lines?: Then;
  flow?: Flow;
  total?: string | null;
}>;
const notMore = (most: string) => `This refund cannot be more than ${most}.`;
const nothingLeft = "Nothing is left to refund on this order.";
const priced = (refundAmount: string | null, more: Line = {}): Line => ({ refundAmount, ...more });
const oneLine = { affectedLineIds: ["oli_b"] };
const old = "unrecorded";
const rows: Readonly<Record<string, Row>> = {
  "all that was paid": { end: part, money: whole, more: priced("58.70") },
  "a cent more": { end: part, money: whole, more: priced("58.71"), message: notMore("58.70") },
  "all that is left": { end: part, money: less, more: priced("48.70") },
  "more than is left": { end: part, money: less, more: priced("48.71"), message: notMore("48.70") },
  "a part of nothing": { end: part, money: ["58.70", "58.70"], message: notMore("0.00") },
  "a return of nothing": { end: back, money: ["58.70", "58.70"], message: nothingLeft },
  "a return of less than nothing": { end: back, money: ["58.70", "60.00"], lines: twoLines, message: nothingLeft },
  "a return of all": { end: back, money: whole },
  "a return of all lines": { end: back, money: whole, lines: twoLines },
  "a return of one line": { end: back, money: whole, lines: twoLines, more: oneLine },
  "a return by choice": { end: back, money: whole, lines: twoLines, flow: "return-request" },
  "a return by choice without lines": { end: back, money: whole, flow: "return-request" },
  "no amount": { end: part, money: whole, more: priced(null), message: positive },
  "an amount of nothing": { end: part, money: whole, more: priced("0.00"), message: positive },
  "a line and its tax": { end: part, money: whole, lines: twoLines, more: priced("8.80", oneLine) },
  "more than a line and its tax": {
    end: part,
    money: whole,
    lines: twoLines,
    more: priced("8.81", oneLine),
    message: notMore("8.80"),
  },
  "both lines the other way round": {
    end: part,
    money: whole,
    lines: twoLines,
    more: priced("58.70", { affectedLineIds: ["oli_b", "oli_a"], refundCurrencyCode: "USD" }),
  },
  "a line of another order": {
    end: part,
    money: whole,
    lines: twoLines,
    more: { affectedLineIds: ["oli_c"] },
    message: "Offer references a line item outside the support request.",
  },
  "no line": {
    end: part,
    money: whole,
    lines: twoLines,
    more: { affectedLineIds: [] },
    message: "At least one affected line item is required.",
  },
  "lines nobody recorded": {
    end: part,
    money: whole,
    more: oneLine,
    message: "Affected line-item facts are not available for this support request.",
  },
  "another currency": {
    end: part,
    money: whole,
    lines: twoLines,
    more: { refundCurrencyCode: "EUR" },
    message: "Offer currency must match affected lines.",
  },
  "any currency": { end: part, money: whole, more: { refundCurrencyCode: "EUR" } },
  "two currencies": {
    end: part,
    money: whole,
    lines: lines("EUR"),
    message: "Affected line items must use one currency.",
  },
  "one of two currencies": {
    end: part,
    money: whole,
    lines: lines("EUR"),
    more: { ...oneLine, refundCurrencyCode: "EUR" },
  },
  "the total of an old order": { end: part, money: old, more: priced("40.00") },
  "more than an old order": {
    end: part,
    money: old,
    more: priced("40.01"),
    message: "Offer refund amount cannot exceed the order total.",
  },
  "the lines of an old order": { end: part, money: old, lines: twoLines, more: priced("48.00") },
  "more than the lines of an old order": {
    end: part,
    money: old,
    lines: twoLines,
    more: priced("48.01"),
    message: "Refund amount cannot exceed affected line totals.",
  },
  "a part of no total": {
    end: part,
    money: old,
    total: null,
    message: "Support request order total is required for refund validation.",
  },
  "a return of no total": { end: back, money: old, total: null },
  "a return of a total of nothing": { end: back, money: old, total: "0.00", message: nothingLeft },
  "a return of a short total": { end: back, money: old, total: "12.5" },
  "a part before it is known": { end: part, money: "unknown", message: unsettled },
  "a return before it is known": { end: back, money: "unknown", message: unsettled },
  "a replacement before it is known": { end: swap, money: "unknown" },
};

/** How much can be given back, by an offer of the seller or of support, and by a decision. */
export async function amounts(bench: Bench) {
  const { compare } = bench;
  await known(bench);
  for (const [n, by] of (["the seller", "support", "a decision"] as const).entries()) {
    const asks: (readonly [name: string, ask: Ask, message?: string])[] = [];
    for (const [name, { end, money, message, more, lines: its, flow = damaged, total = "40.00" }] of Object.entries(
      rows,
    )) {
      const one = await begins(bench, of(flow, { orderTotalAmount: total }), ...(its ? [its] : []));
      await pay(bench, one, money);
      const kind = answers.find((kind) => offered[kind] === end)!;
      const ask = {
        "the seller": () => answered(bench, one, says(kind, more)),
        support: () => staff(bench, one, "responses", says(kind, more)),
        "a decision": () => staff(bench, one, "resolve", verdict(flow, end, more)),
      }[by]();
      asks.push([`${name}, by ${by}`, ask, message]);
    }
    await bench.sync();
    for (const [index, [name, ask, message]] of asks.entries()) {
      const door = doors[(index + n) % 2]!;
      const status = message === unsettled ? (by === "the seller" ? 503 : 409) : 400;
      if (message === undefined) await compare.same(`${name}, ${door}`, 200, ask, { door });
      else await refused(bench, `${name}, ${door}`, status, message, ask, door);
    }
    await bench.sync();
  }

  // A full refund is all of it.
  for (const [refundAmount, message] of [
    ["48.70", null],
    ["48.69", "A full refund is 48.70. To refund less, choose a partial refund."],
    ["48.71", notMore("48.70")],
    ["", null],
    [7, null],
  ] as const) {
    const one = await ready(bench, of(damaged), less);
    const ask = staff(bench, one, "resolve", verdict(damaged, full, { refundAmount }));
    const name = `a full refund of ${refundAmount}`;
    if (message === null) await compare.same(name, 200, ask);
    else await refused(bench, name, 400, message, ask);
  }

  // While an order or its payment is stopped at one of its events, nothing is said of its money.
  const everyone = verdict(damaged, full);
  for (const [from, stream] of [
    ["ordering", (one: string) => `ordering.order-${related(one, "ord")}`],
    ["payments", (one: string) => `payments.payment-${related(one, "pay")}`],
  ] as const) {
    const one = await ready(bench, of(damaged), whole);
    const place = [`${source}:${from}:v1`, stream(one)];
    await everywhere(
      bench,
      `INSERT INTO event_projection_blocked_streams
         (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
          last_seen_global_position, state, updated_at)
       VALUES ($1, $2, 1, 1, 1, 'blocked', now())`,
      place,
    );
    const ask = answered(bench, one, says(partly));
    for (const door of doors)
      for (const [name, status, asks] of [
        ["an offer", 503, ask],
        ["a decision", 409, staff(bench, one, "resolve", everyone)],
        ["a decision of the buyer", 409, demands(bench, one, everyone, "owner")],
      ] as const)
        await refused(bench, `${name} while ${from} is stopped, ${door}`, status, unsettled, asks, door);
    const blocked = "event_projection_blocked_streams WHERE projection_key = $1 AND stream_id = $2";
    await everywhere(bench, `DELETE FROM ${blocked}`, place);
    await compare.same(`the same offer once ${from} goes on`, 200, ask);
  }
  // So it is while all of them are read again.
  const one = await ready(bench, of(damaged), whole);
  const ask = answered(bench, one, says(partly));
  const states = "event_projection_group_generations SET state = 'rebuilding'";
  await everywhere(bench, `UPDATE ${states} WHERE target_context_name = $1 AND projection_name = $2`, [
    context,
    source,
  ]);
  await refused(bench, "an offer while all is read again", 503, unsettled, ask);
  await known(bench);
  await compare.same("the same offer once all is read", 200, ask);
  await bench.sync();
  await align(bench);
}

/** What cannot be decided, and that no party decides anything. */
export async function verdicts(bench: Bench) {
  const { compare } = bench;
  await known(bench);
  const own = "return-request";
  const unproven = { ...of(own), checklist: [{ ...shown, satisfiedAt: null }] };
  const [one, unshown, over, dropped, theirs, support, much] = [
    await ready(bench, of(damaged), whole),
    await ready(bench, unproven, whole),
    await ready(bench, of(damaged), whole, closed),
    await ready(bench, of(damaged), whole, cancelled),
    await ready(bench, of(own), whole),
    await ready(bench, of(own), whole, escalated),
    await ready(bench, of(own, { orderTotalAmount: "250.00" }), whole, said(returns, "52.80")),
  ];
  const good = verdict(damaged, full);
  const returned = verdict(own, back);
  const noBasis = "Support evidence basis is not supported.";
  const noFinding = "Support adjudication requires an operator finding or insufficient evidence basis.";
  const basis = (type: string, reference = "support-policy.parity.v1") => ({ evidenceBasis: { type, reference } });
  const carrier = { responsibility: "carrier", responsibilityReasonCode: `${damaged}.carrier-damage` };
  await nothing(bench, "what cannot be decided", async () => {
    for (const [name, message, more] of [
      ["no end", "Support resolution type is not supported.", { resolutionType: undefined }],
      ["an end nobody knows", "Support resolution type is not supported.", { resolutionType: "refund" }],
      ["no words", "Support resolution must include a summary.", { summary: null }],
      ["nobody", "Support responsibility is not supported.", { responsibility: "nobody" }],
      ["no basis", noBasis, { evidenceBasis: null }],
      ["a basis in words", noBasis, { evidenceBasis: "operator-finding" }],
      ["a basis nobody knows", noBasis, basis("a-finding")],
      ["no reference", "Support evidence basis must include a stable reference.", basis("operator-finding", " ")],
      ["no reason", "Support responsibility reason code is required.", { responsibilityReasonCode: "" }],
      [
        "a reason of another flow",
        "Support responsibility reason is not supported for this flow.",
        { responsibilityReasonCode: `${own}.conflicting-evidence` },
      ],
      [
        "somebody else than its reason",
        "Support responsibility does not match its reason code.",
        { ...carrier, responsibility: "seller" },
      ],
      ["too little for it", "Insufficient evidence can only produce undetermined responsibility.", carrier],
      [
        "an old basis for it",
        "Legacy evidence can only produce undetermined responsibility.",
        { ...carrier, ...basis("legacy") },
      ],
      ["an old basis", noFinding, basis("legacy")],
      ["the basis of a rule", noFinding, basis("deterministic-policy")],
      ["a negative amount", "Refund amount must be a valid money amount.", { refundAmount: "-1" }],
      ["an amount in words", "Refund amount must be a valid money amount.", { refundAmount: "all" }],
      ["a currency nobody knows", "Currency must be a three-letter currency code.", { refundCurrencyCode: "euro" }],
    ] as const)
      for (const door of doors) {
        const ask = staff(bench, one, "resolve", { ...good, ...more });
        await refused(bench, `a decision with ${name}, ${door}`, 400, message, ask, door);
      }
    for (const [name, message, target, body] of [
      ["after the end", `${closing} be resolved.`, over, good],
      ["after it was cancelled", `${closing} be resolved.`, dropped, good],
      ["of nobody's", notFound, caseId(999_999), good],
      ["of a page without events", "Support request must be opened first.", placed.quiet, verdict(damaged, swap)],
      ["of a return nobody showed", "Return refund resolution requires completed return evidence.", unshown, returned],
    ] as const)
      await refused(bench, `a decision ${name}`, 400, message, staff(bench, target, "resolve", body));
    for (const [step, type] of [
      ["resolve", "resolutionType"],
      ["responses", "responseType"],
    ] as const) {
      for (const body of [undefined, "", "{"])
        await compare.same(`${step} of no JSON: ${body}`, 500, staff(bench, one, step, body));
      const none = `Cannot read properties of null (reading '${type}')`;
      await refused(bench, `${step} of null`, 400, none, staff(bench, one, step, "null"));
      await compare.same(`${step} of a zero`, 400, staff(bench, "sup%00", step, good), { relayed: true });
    }
    const half = (body: Line) => JSON.stringify({ ...body, summary: "\ud800" });
    await each(bench, "a decision with half a letter", 400, 500, staff(bench, one, "resolve", half(good)));
    await each(bench, "an answer with half a letter", 400, 500, staff(bench, one, "responses", half(says(review))));

    const notSupport = "Only support can adjudicate a support request directly.";
    for (const [name, message, target, body, caller] of [
      ["of the buyer", notSupport, one, good, "owner"],
      ["of the seller", notSupport, one, good, "stranger"],
      ["of the seller about a return", notSupport, theirs, returned, "stranger"],
      [
        "of the buyer once support has it",
        "Escalated support requests can only be resolved by support.",
        support,
        returned,
        "owner",
      ],
      ["of others", notFound, one, good, "recovery"],
      ["of the buyer without a basis", noBasis, one, { ...good, evidenceBasis: undefined }, "owner"],
      ["of the buyer after the end", `${closing} be resolved.`, over, good, "owner"],
    ] as const)
      for (const door of doors)
        await refused(bench, `a decision ${name}, ${door}`, 400, message, demands(bench, target, body, caller), door);
    for (const body of ["", "{"])
      await compare.same(`a decision of the buyer that is no JSON: ${body}`, 500, demands(bench, one, body, "owner"));
    const high = "High-value return refunds require support review.";
    for (const door of doors)
      await refused(bench, `a yes to a return of much, ${door}`, 400, high, taken(bench, much), door);
  });
  await compare.same("support about a return of much", 200, staff(bench, much, "resolve", returned));
  await bench.sync();
  await align(bench);
}

type Told = Readonly<{
  /** What a party asks, and what it is called when it is done. */
  step: "record-response" | "accept-offer";
  flow?: Flow;
  kind?: Kind;
  events?: readonly Then[];
}>;
const told: Readonly<Record<string, Told>> = {
  "a plain answer": { step: "record-response", kind: review },
  "an offer of money": { step: "record-response", kind: partly },
  "a confirmed cancellation": { step: "record-response", kind: "confirm-cancellation", flow: "buyer-cancel-request" },
  "a yes to money": { step: "accept-offer", events: [aPart] },
  "a yes to a return": { step: "accept-offer", events: [said(returns, "52.80")], flow: "return-request" },
  "a yes to support": { step: "accept-offer", events: [said(replaces, null, "support")] },
};

/** What was answered, taken or decided at one host is known at the other, before and after the page has it. */
export async function across(bench: Bench) {
  const { compare, databases } = bench;
  await known(bench);
  for (const [what, { step, flow = damaged, kind, events = [] }] of Object.entries(told))
    for (const [n, here] of doors.entries()) {
      const there = doors[1 - n]!;
      const one = await ready(bench, of(flow), less, ...events);
      const name = `${what}, ${here}`;
      const key = attempt();
      const body = kind && says(kind, { submittedByRole: "seller" });
      const [ask, another, hash, status, caller] = body
        ? ([
            answered(bench, one, body, { key }),
            answered(bench, one, says(disputes), { key }),
            hashOf(body),
            "response-recorded",
            "stranger",
          ] as const)
        : ([
            taken(bench, one, first, { key }),
            taken(bench, one, id("sof", 2), { key }),
            signed(step, { offerId: first }),
            "offer-accepted",
            "owner",
          ] as const);
      const became = async (when: string, outcome: string) => {
        const look = looks(bench, one, step, hash, key, caller);
        const { native } = await compare.same(`${name}: ${when}`, 200, look);
        expected(bench, `${name}: ${when}`, native, () => native.json<Line>().outcome, outcome);
      };
      await became("before it", "not-recorded");
      const { native } = await compare.same(name, 200, ask, { door: here });
      expected(bench, name, native, () => [native.json<Line>().id, native.json<Line>().status], [one, status]);
      const before = await stored(bench);
      const again = async (when: string) => {
        for (const door of [there, here]) {
          const { native: twice } = await compare.same(`${name}, ${when}, ${door}`, 200, ask, { door });
          expected(bench, `${name}, ${when}`, twice, () => members(twice), members(native));
          await refused(bench, `${name}, ${when}, for another`, 409, "participant-attempt-conflict", another, door);
        }
      };
      await again("again");
      await became("before its page", "confirming");
      await bench.sync();
      await again("once its page has it");
      await became("once its page has it", "committed");
      compare.note(name, (await stored(bench)) === before ? null : "is stored twice");
      const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
      const position = Number((await databases.on("native", context).query<{ last: string }>(sql)).rows[0]!.last);
      for (const who of ["owner", "stranger"] as const) {
        const read = after(bench, `${paths.cases}/${one}`, { [context]: position }, who);
        await compare.same(`the request after ${name}, for ${who}`, 200, read);
      }
    }

  for (const [n, here] of doors.entries()) {
    const there = doors[1 - n]!;
    // The offer of one host is taken at the other. Each side made one of its own.
    const one = await ready(bench, of(damaged), whole);
    const made = await compare.same(`an offer, ${here}`, 200, answered(bench, one, says(partly)), { door: here });
    const offerOf = (answer: Answer) => String(answer.json<Line>().offerId);
    const hashes = sides.map((side) => signed("accept-offer", { offerId: offerOf(made[side]) }));
    compare.twins.pair(hashes[0]!, hashes[1]!);
    const key = attempt();
    const yes = (side: (typeof sides)[number]) => taken(bench, one, offerOf(made[side]), { key });
    await compare.same(`its yes, ${there}`, 200, yes, { door: there });
    const late = staff(bench, one, "resolve", verdict(damaged, part));
    await refused(bench, `a decision after its yes, ${here}`, 400, anotherEnd, late, here);
    await bench.sync();

    // Support has no names for what it asks, so nothing of it is done twice.
    for (const [step, body, status, words] of [
      ["responses", says(partly), "response-recorded", pending],
      ["resolve", verdict(damaged, full), "resolved", anotherEnd],
    ] as const) {
      const its = await ready(bench, of(damaged), less);
      const ask = staff(bench, its, step, body);
      const name = `support's ${step}, ${here}`;
      const { native } = await compare.same(name, 200, ask, { door: here });
      expected(bench, name, native, () => native.json<Line>().status, status);
      for (const when of ["before its page", "after its page"]) {
        for (const door of [there, here])
          await refused(bench, `${name} again, ${when}, ${door}`, 400, words, ask, door);
        await bench.sync();
      }
      for (const who of ["owner", "stranger"] as const)
        await compare.same(`the request after ${name}, for ${who}`, 200, bench.at(`${paths.cases}/${its}`, who));
    }
  }
  await align(bench);
}

/** Requests with a history nobody writes. */
export async function histories(bench: Bench) {
  await known(bench);
  for (const [name, event] of [
    ["one that was opened twice", () => opened()],
    ["one no host wrote", () => ["parked"]],
  ] as readonly (readonly [string, Then])[]) {
    const one = await ready(bench, of(damaged), whole, aPart);
    await tell(bench, one, [event()], 2);
    for (const door of doors)
      for (const [act, ask] of [
        ["an answer to", answered(bench, one, says(review))],
        ["a yes in", taken(bench, one)],
      ] as const)
        await refused(bench, `${act} ${name}, ${door}`, 503, "history-invalid", ask, door);
  }
  await align(bench);
}

/** Somebody else has the request, for as long as it takes. */
export async function heldUp(bench: Bench) {
  await known(bench);
  const behind = "Expected stream version does not match current version.";
  const overtaken = "participant-concurrency-unknown";
  const [waits, one] = [await ready(bench, of(damaged), whole, aPart), await ready(bench, of(damaged), whole)];
  const yes = taken(bench, waits);
  const decides = staff(bench, one, "resolve", verdict(damaged, full));
  const answers = staff(bench, one, "responses", says(review));
  for (const [name, target, version, status, message, ask] of [
    ["a yes", waits, 2, 409, overtaken, yes],
    ["an answer", one, 1, 409, overtaken, answered(bench, one, says(partly))],
    ["support's answer", one, 2, 400, behind, answers],
    ["a decision", one, 3, 400, behind, decides],
  ] as const)
    await during(bench, beside(bench, target, version), () =>
      refused(bench, `${name} behind somebody else`, status, message, ask),
    );
  await bench.compare.same("the yes that was behind", 200, yes);
  await bench.compare.same("the decision that was behind", 200, decides);
  await bench.sync();
}

const kinds = {
  response: "support.support-request.response-recorded",
  yes: "support.support-request.offer-accepted",
  end: "support.support-request.resolved",
  receipt: "support.support-request.participant-attempt-recorded",
} as const;
/** What is asked of a request of its own each time. */
const acts = (bench: Bench) =>
  ({
    "an answer": async () => answered(bench, await ready(bench, of(damaged), whole), says(partly)),
    "a yes": async () => taken(bench, await ready(bench, of(damaged), whole, aPart)),
    "a decision": async () => staff(bench, await ready(bench, of(damaged), whole), "resolve", verdict(damaged, full)),
  }) as const;

/** The host dies before or while it is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  await known(bench);
  for (const [name, on, fails, twice] of [
    ["an answer", [kinds.response, kinds.receipt], 503, 200],
    ["a yes", [kinds.yes, kinds.end, kinds.receipt], 503, 200],
    // A decision has no name, so it is refused once it is there, whoever got the answer.
    ["a decision", [kinds.end], 400, 400],
  ] as const) {
    const make = acts(bench)[name];
    const again = async (when: string, ask: Ask) => {
      const before = await stored(bench);
      for (const door of doors) await compare.same(`${name} ${when}, ${door}`, twice, ask, { door });
      compare.note(name, (await stored(bench)) === before ? null : "is stored twice");
    };
    for (const [index, kind] of on.entries())
      for (const death of deaths(kind)) {
        const [at, , isStored] = death;
        // The commit is the same for all of them.
        if (isStored && index > 0) continue;
        const ask = await make();
        await dies(bench, death, ask, fails);
        if (!isStored) await compare.same(`${name} after a death at ${at} ${index}`, 200, ask);
        await again(`once more after a death at ${at} ${index}`, ask);
      }
    const ask = await make();
    await leaves(bench, deaths(on[0])[0][1], ask, on.length);
    await again("of one who left, again", ask);
  }
  await bench.sync();
}

/** Many at once, half of them at either host: a request has one end. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  await known(bench);
  for (const [name, events] of [
    ["an answer", 2],
    ["a yes", 3],
    ["a decision", 1],
  ] as const) {
    const same = await acts(bench)[name]();
    const isAttempt = name !== "a decision";
    await crowd(
      bench,
      `${name} many times`,
      isAttempt ? [200] : [200, 400],
      times(() => same),
      () => events,
    );
  }
  for (const [name, one, ask, events] of [
    ["many answers", await ready(bench, of(damaged), whole), (one: string) => answered(bench, one, says(partly)), 2],
    ["many times yes", await ready(bench, of(damaged), whole, aPart), (one: string) => taken(bench, one), 3],
  ] as const) {
    const answers = await crowd(
      bench,
      name,
      [200, 409, 400],
      times(() => ask(one)),
      () => events,
    );
    const done = answers.filter(({ status }) => status === 200).length;
    compare.note(name, done === 1 ? null : `are done ${done} times`);
  }

  // The buyer says yes and no while support decides.
  for (let round = 0; round < 3; round += 1) {
    const one = await ready(bench, of(damaged), whole, aPart);
    const no = () =>
      tries(bench, one, {
        path: `offers/${first}/decline`,
        caller: "owner",
        body: {},
        hash: signed("decline-offer", { offerId: first, summary: null }),
      });
    const decides = staff(bench, one, "resolve", verdict(damaged, full));
    const ways = [() => taken(bench, one), no, () => decides];
    const asks = times((n) => ways[n % ways.length]!());
    await Promise.all(asks.map((ask, n) => compare.alone("yes, no and a decision", "native", ask, doors[n % 2]!)));
    const { rows } = await databases.on("native", context).query<{ ended: number; taken: number }>(
      `SELECT count(*) FILTER (WHERE event_type = $2)::int AS ended,
         count(*) FILTER (WHERE event_type LIKE 'support.support-request.offer-%')::int AS taken
        FROM event_store_events WHERE stream_id = $1`,
      [`support.support-request-${one}`, kinds.end],
    );
    const [ended, decided] = [rows[0]!.ended, rows[0]!.taken];
    const isOnce = ended <= 1 && decided <= 1 && ended + decided > 0;
    compare.note("yes, no and a decision", isOnce ? null : `end it ${ended} times, and take it ${decided} times`);
  }
  await bench.sync();
  await gaps(bench);
}
