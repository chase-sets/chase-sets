import { createHash } from "node:crypto";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { readable, type Answer, type Answers, type Ask, type AskOf, type Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { contextOf } from "./marketplace-histories";
import { buyerPolicies } from "./marketplace-offer-reads";
import { begin, caughtUp, offered, own, reprice, turn, unverified } from "./marketplace-offer-writes";
import { buyerPolicy, offer, offers, policies } from "./marketplace-offers";
import { broken, put } from "./marketplace-review-states";
import { align, attempt, context, doors, refused, says, storing } from "./marketplace-review-told";
import { card, product, type Row } from "./marketplace-words";
import * as strikes from "./platform-operations-feedback";
import { ago, day, hour } from "./times";

const buyer = "stranger";
const pathOf = (one: string) => `${buyerPolicies}/${one}/commands`;

/** How many policies were made here. Each has an id of its own, the same on both sides. */
let made = 5_000;
const fresh = () => buyerPolicy((made += 1));

type Step = "Create" | "Preview" | "Authorize" | "Pause" | "Stop";
const wants = (step: Step, expectedVersion: number, more: Row = {}): Row => {
  const attemptId = attempt();
  return {
    type: `${step}BuyerOfferPolicy`,
    operationId: `op-${attemptId.slice(-4)}`,
    expectedVersion,
    attemptId,
    ...more,
  };
};
const send = ({ at }: Bench, one: string, body: unknown, caller: CallerName = buyer): Ask =>
  at(pathOf(one), caller, { method: "POST", body });
export const ask = (
  bench: Bench,
  one: string,
  step: Step,
  version: number,
  more: Row = {},
  caller: CallerName = buyer,
) => send(bench, one, wants(step, version, more), caller);

/** The name of what each side showed. It holds when it was made, so the sides have one each. */
type Shown = Readonly<Record<Side, string>>;
/** Allows on each side what was shown there. */
const allow = (bench: Bench, one: string, version: number, shown: Shown): ((side: Side) => Ask) => {
  const body = wants("Authorize", version, { consent: true });
  return (side) => send(bench, one, { ...body, previewId: shown[side] });
};

type Told = Readonly<{
  policyId: string;
  preview: Readonly<{ previewId: string; policyVersion: number; terms: Row; outcomes: readonly Row[] }> | null;
}>;
const nameOf = ({ status, json }: Answer) => (status === 200 ? (json<Told>().preview?.previewId ?? null) : null);
/** What each side showed, whose name is the hash of just that. */
function shownBy({ compare }: Bench, name: string, answers: Answers): Shown {
  const of = (side: Side) => {
    const { policyId, preview } = answers[side].json<Told>();
    const { previewId = "", ...rest } = preview ?? {};
    const hash = createHash("sha256")
      .update(JSON.stringify({ policyId, ...rest }))
      .digest("hex");
    compare.note(name, hash === previewId ? null : `${side} names what it shows otherwise`);
    return previewId;
  };
  return { typescript: of("typescript"), native: of("native") };
}

/** One change on one host, and the same one again on both. */
async function once(
  bench: Bench,
  name: string,
  count: number,
  change: AskOf,
  right: Row = {},
  door: Door = "front",
): Promise<Answers> {
  const { compare } = bench;
  const same = (name: string, door: Door) => compare.same(name, 200, change, { door, hashOf: nameOf });
  const first = await storing(bench, name, count, () => same(name, door));
  says(bench, name, first, right);
  await storing(bench, `${name}, again`, 0, async () => {
    for (const door of ["front", "back"] as const) {
      const again = await same(`${name}, again, ${door}`, door);
      const isSame = readable(again.native.text) === readable(first.native.text);
      compare.note(`${name}, again, ${door}`, isSame ? null : "is told otherwise");
    }
  });
  return first;
}
async function preview(
  bench: Bench,
  name: string,
  one: string,
  version: number,
  terms: Row,
  door: Door = "front",
  right: Row = {},
) {
  const change = ask(bench, one, "Preview", version, { terms });
  const answers = await once(bench, name, 2, change, { version: version + 1, ...right }, door);
  return { answers, shown: shownBy(bench, name, answers) };
}

/** What a policy is to say of an offer made here. */
const selection = (offerId: string, more: Row = {}): Row => ({
  offerId,
  offerVersion: 1,
  catalogItemId: card(own.plain),
  productId: product(own.plain),
  selectedOptions: [],
  quantity: 1,
  maximumUnitItemAmount: "20.00",
  ...more,
});
const terms = (selected: readonly Row[], more: Row = {}): Row => ({
  currency: "USD",
  adjustmentBps: -250,
  offers: selected,
  ...more,
});

/** What the market says a product is worth, or nothing. */
export async function priced({ databases }: Bench, n: number, change: Row | null = {}) {
  const row = {
    catalog_catalog_item_id: card(n),
    product_id: product(n),
    estimate_version: 7,
    window_started_at: ago(30 * day),
    window_ended_at: ago(hour),
    amount: "15.00",
    currency_code: "USD",
    confidence: "medium",
    estimated_at: ago(hour),
    fresh_until: ago(-day),
    disclosure: "public",
    updated_at: ago(hour),
    ...change,
  };
  for (const side of sides) {
    const db = databases.on(side, "pricing");
    await db.query("DELETE FROM pricing_market_price_estimates WHERE product_id = $1", [product(n)]);
    if (change !== null) await insert(db, "pricing_market_price_estimates", row);
  }
}

/** A policy of its own that shows one offer of its own, or lets it be followed. */
export async function begun(bench: Bench, isAllowed = false) {
  const { compare } = bench;
  const [one, mine] = [fresh(), await offered(bench)];
  await compare.same("a policy of its own", 200, ask(bench, one, "Create", 0));
  const { shown } = await preview(bench, "what it would come to", one, 1, terms([selection(mine)]));
  if (isAllowed) await compare.same("what is allowed", 200, allow(bench, one, 2, shown));
  return { one, mine, shown };
}

export async function policyCallers(bench: Bench) {
  const { compare, fixture } = bench;
  for (const name of Object.keys(fixture.callers) as CallerName[]) {
    const status = (unverified.has(name) ? null : refusal(fixture.callers[name], "offers.manage")) ?? 400;
    await compare.same(`a change by ${name}`, status, send(bench, buyerPolicy(policies.unknown), {}, name));
  }
}

/** What is no request, and what its policy does not allow. Neither stores anything. */
export async function policyRefusals(bench: Bench) {
  await begin(bench);
  await priced(bench, own.plain);
  const one = fresh();
  const right = selection(await offered(bench));
  await bench.compare.same("a policy to refuse things of", 200, ask(bench, one, "Create", 0));
  await storing(bench, "changes that are refused", 0, async () => {
    const invalid = (name: string, body: unknown, where: string = one) =>
      refused(bench, name, "invalid_authority", send(bench, where, body));
    for (const body of ["", "{", "null", "[]", "7", '"text"', "{}"]) await invalid(`a change that is ${body}`, body);
    for (const where of ["a%20b", "a".repeat(129), "a.b", "%F0%9F%90%89"])
      await invalid(`the policy ${where.slice(0, 9)}`, wants("Create", 0), where);
    for (const [name, more] of [
      ["no kind", { type: undefined }],
      ["another kind", { type: "AcceptBuyerOfferPolicy" }],
      ["a kind that is a list", { type: ["PauseBuyerOfferPolicy"] }],
      ...["", "an op", "a".repeat(129), 7, null].map(
        (operationId) => [`the operation ${String(operationId).slice(0, 9)}`, { operationId }] as const,
      ),
      ...[-1, 0.5, "1", null, 9_007_199_254_740_992].map(
        (expectedVersion) => [`the version ${JSON.stringify(expectedVersion)}`, { expectedVersion }] as const,
      ),
      ...["a".repeat(21), "a".repeat(129), "a name of 22 characters", 7, undefined].map(
        (attemptId) => [`the name ${String(attemptId).slice(0, 9)}`, { attemptId }] as const,
      ),
      ["a word more", { more: null }],
      ["terms", { terms: terms([right]) }],
    ] as const satisfies readonly (readonly [string, Row])[])
      await invalid(`a pause with ${name}`, wants("Pause", 1, more));
    const sent = (change: Row) => wants("Preview", 1, { terms: terms([right], change) });
    const chosen = (change: Row) => wants("Preview", 1, { terms: terms([{ ...right, ...change }]) });
    const option = { dimensionId: "a", optionId: "b" };
    for (const [name, body] of [
      ["no terms", wants("Preview", 1)],
      ["terms that are none", wants("Preview", 1, { terms: null })],
      ["terms with more", sent({ more: 1 })],
      ["an allowance", sent({ itemCommitmentAllowance: "100.00" })],
      ...["usd", "US", "", null].map((currency) => [`the currency ${currency}`, sent({ currency })] as const),
      ...[1, -2501, -0.5, "0", null].map(
        (adjustmentBps) => [`the adjustment ${JSON.stringify(adjustmentBps)}`, sent({ adjustmentBps })] as const,
      ),
      ["no offers", sent({ offers: [] })],
      ["offers that are none", sent({ offers: right })],
      ["too many offers", sent({ offers: Array.from({ length: 101 }, () => right) })],
      ["an offer with more", chosen({ more: 1 })],
      ...[0, -1, 1.5, "1"].map(
        (offerVersion) => [`an offer of version ${JSON.stringify(offerVersion)}`, chosen({ offerVersion })] as const,
      ),
      ...[0, 1.5, "1", null].map(
        (quantity) => [`the quantity ${JSON.stringify(quantity)}`, chosen({ quantity })] as const,
      ),
      ...["0.00", "20", "20.0", "020.00", "-1.00", "99999999999.00", 20, ""].map(
        (maximumUnitItemAmount) =>
          [`the most ${JSON.stringify(maximumUnitItemAmount)}`, chosen({ maximumUnitItemAmount })] as const,
      ),
      ["an offer of no card", chosen({ catalogItemId: "" })],
      ["an offer of no product", chosen({ productId: "" })],
      ["an offer of a long product", chosen({ productId: "\u{1f409}".repeat(1_025) })],
      ["options that are none", chosen({ selectedOptions: null })],
      ["an option with more", chosen({ selectedOptions: [{ ...option, more: 1 }] })],
      ["an option without a dimension", chosen({ selectedOptions: [{ optionId: "b" }] })],
      ["too many options", chosen({ selectedOptions: Array.from({ length: 101 }, () => option) })],
    ] as const)
      await invalid(`a preview with ${name}`, body);
    const previewId = "a".repeat(64);
    for (const [name, more] of [
      ["no consent", {}],
      ["a consent of no", { consent: false }],
      ["a consent in words", { consent: "true" }],
      ["no preview", { consent: true, previewId: undefined }],
      ["a preview in capitals", { consent: true, previewId: "A".repeat(64) }],
      ["a short preview", { consent: true, previewId: "a".repeat(63) }],
    ] as const satisfies readonly (readonly [string, Row])[])
      await invalid(`an authorization with ${name}`, wants("Authorize", 1, { previewId, ...more }));

    const { active, stopped, draft, shown, ofOwner, unknown, paused, unlisted } = policies;
    const allowed = { previewId, consent: true };
    const some = { terms: terms([right]) };
    for (const [name, where, step, version, code, more, caller] of [
      ["a policy that is there", draft, "Create", 1, "invalid_authority"],
      ["one at another version", draft, "Create", 0, "stale_preview"],
      ["another's policy", ofOwner, "Create", 1, "not_found"],
      ["a policy at a version it cannot have", unknown, "Create", 1, "stale_preview"],
      ["an unknown policy", unknown, "Pause", 0, "not_found"],
      ["another's policy", ofOwner, "Stop", 2, "not_found"],
      ["a policy by another", active, "Pause", 3, "not_found", {}, "owner"],
      ["another's policy", ofOwner, "Preview", 2, "not_found", some],
      ["one that nobody allowed", draft, "Pause", 1, "invalid_authority"],
      ["one that is stopped", stopped, "Pause", 3, "invalid_authority"],
      ["one that is stopped", stopped, "Preview", 3, "invalid_authority", some],
      ["one that is stopped", stopped, "Authorize", 3, "stale_preview", allowed],
      ["one at another version", active, "Stop", 2, "stale_preview"],
      ["one that shows nothing", draft, "Authorize", 1, "stale_preview", allowed],
      ["one that shows nothing now", paused, "Authorize", 5, "stale_preview", allowed],
      ["one whose offers have changed", shown, "Authorize", 2, "stale_preview", allowed],
    ] as const satisfies readonly (readonly [string, number, Step, number, string, Row?, CallerName?])[])
      for (const door of ["front", "back"] as const) {
        const status = code === "not_found" ? 404 : 409;
        const change = ask(bench, buyerPolicy(where), step, version, more, caller);
        await refused(bench, `${step} of ${name}, ${door}`, code, change, { status, door });
      }
    // What it shows has no outcomes, and is of another name.
    const bare = ask(bench, buyerPolicy(unlisted), "Authorize", 2, allowed);
    await refused(bench, "one that shows no outcomes", "stale_preview", bare, { status: 409 });
  });
  await align(bench);
}

/** Terms that do not say what their offers are. */
export async function unfitting(bench: Bench) {
  await begin(bench);
  await priced(bench, own.plain);
  const { compare } = bench;
  const raw = { dimensionId: "form", optionId: "raw" };
  const nm = { dimensionId: "condition", optionId: "nm" };
  const one = fresh();
  const plain = await offered(bench);
  const chosen = await offered(bench, [], { selectedOptions: [raw, nm], quantityRequested: 3 });
  const resting = await offered(bench, [["paused", { at: ago(hour) }]]);
  const gone = await offered(bench, [["withdrawn", { at: ago(hour) }]]);
  const euro = await offered(bench, [], { priceCurrencyCode: "EUR" });
  await compare.same("a policy for terms", 200, ask(bench, one, "Create", 0));
  const right = selection(plain);
  const wide = selection(chosen, { selectedOptions: [raw, nm], quantity: 3 });
  const { asAllowed, ofOwner, unknown, whole, accepted, withoutCurrency } = offers;
  const second = { offerVersion: 2 };
  const inEuros = { currency: "EUR" };
  await storing(bench, "terms that do not fit", 0, async () => {
    for (const [name, selected, code = "invalid_authority", more = {}] of [
      ["an offer twice", [right, { ...right, quantity: 2 }]],
      ["a dimension twice", [{ ...wide, selectedOptions: [raw, { ...raw, optionId: "slab" }] }]],
      ["another's offer", [selection(offer(ofOwner), second)]],
      ["another's offer at another version", [selection(offer(ofOwner), { offerVersion: 9 })]],
      ["an unknown offer", [selection(offer(unknown))]],
      ["what is no offer of anybody", [selection("one")]],
      ["an offer without an event", [selection(offer(withoutCurrency))]],
      ["an offer that follows another policy", [selection(offer(asAllowed), second)]],
      ["an accepted offer", [selection(offer(accepted), second)]],
      ["an offer that is paused", [selection(resting, second)]],
      ["an offer that is withdrawn", [selection(gone, second)]],
      ["an offer in another currency", [right], "invalid_authority", inEuros],
      ["another card", [{ ...right, catalogItemId: card(own.chosen) }]],
      ["another product", [{ ...right, productId: product(own.chosen) }]],
      ["another quantity", [{ ...right, quantity: 2 }]],
      ["options there are none of", [{ ...right, selectedOptions: [raw, nm] }]],
      ["no options", [{ ...wide, selectedOptions: [] }]],
      ["options in another order", [{ ...wide, selectedOptions: [nm, raw] }]],
      ["another option", [{ ...wide, selectedOptions: [raw, { ...nm, optionId: "lp" }] }]],
      ["less than an offer is for", [{ ...right, maximumUnitItemAmount: "9.99" }]],
      ["an offer at another version", [selection(plain, second)], "stale_preview"],
      ["the same after what does not fit", [{ ...right, quantity: 2 }, selection(chosen, second)], "stale_preview"],
      ["an offer as it was before", [selection(offer(whole))], "stale_preview"],
    ] as const satisfies readonly (readonly [string, readonly Row[], string?, Row?])[])
      for (const door of ["front", "back"] as const) {
        const change = ask(bench, one, "Preview", 1, { terms: terms(selected, more) });
        await refused(bench, `${name}, ${door}`, code, change, { status: 409, door });
      }
    const change = ask(bench, buyerPolicy(policies.active), "Preview", 3, { terms: terms([selection(euro)], inEuros) });
    await refused(bench, "another currency than was allowed", "invalid_authority", change, { status: 409 });
  });
  await align(bench);
  await preview(bench, "terms that fit", one, 1, terms([wide, right], { adjustmentBps: undefined }));
}

/** Policies that are made, shown, allowed, paused and stopped, each change at one host and again at both. */
export async function policyLives(bench: Bench) {
  await begin(bench);
  await priced(bench, own.plain);
  const { compare, at } = bench;
  for (const [here, there] of doors) {
    const seen = async (name: string, one: string) => {
      for (const door of ["front", "back"] as const)
        await compare.same(`${name}, ${here}, ${door}`, 200, at(`${buyerPolicies}/${one}`, buyer), { door });
    };
    const to = (name: string, count: number, change: AskOf, right: Row = {}, door: Door = here) =>
      once(bench, `${name}, ${here}`, count, change, right, door);
    const not = (name: string, code: string, change: AskOf, door: Door = here) =>
      refused(bench, `${name}, ${here}`, code, change, { status: 409, door });

    const one = fresh();
    const making = ask(bench, one, "Create", 0);
    await to("a policy", 2, making, { status: "draft", version: 1, revision: 0, currency: null, offerVersions: {} });
    await seen("a new policy", one);
    // The same operation under another name is the same change. Of something else it is refused.
    const { operationId } = making.body as Row;
    await to("the operation by another name", 1, ask(bench, one, "Create", 0, { operationId }), { version: 1 }, there);
    await not("an operation of another", "operation_conflict", ask(bench, one, "Stop", 1, { operationId }), there);
    const renamed = send(bench, one, { ...(making.body as Row), operationId: "op-other" });
    await not("a name of another change", "attempt_conflict", renamed, there);
    await to("an end before anything", 2, ask(bench, one, "Stop", 1), { status: "stopped", version: 2 });

    const two = fresh();
    const [first, second] = [await offered(bench), await offered(bench)];
    await to("another policy", 2, ask(bench, two, "Create", 0), {}, there);
    const [mine, less] = [selection(first), selection(second, { maximumUnitItemAmount: "12.00" })];
    const { shown: old } = await preview(bench, `what one offer comes to, ${here}`, two, 1, terms([mine]), here);
    const both = terms([less, mine], { adjustmentBps: 0 });
    const { answers, shown } = await preview(bench, `what two come to, ${here}`, two, 2, both, there, {
      status: "draft",
      currency: "USD",
      authority: null,
      offerVersions: { [second]: 1, [first]: 1 },
    });
    const outcomes = answers.native.json<Told>().preview?.outcomes ?? [];
    const amounts = outcomes.map(({ result }) => (result as Row).unitItemAmount).join(" ");
    compare.note(`what two come to, ${here}`, amounts === "12.00 15.00" ? null : `is ${amounts}`);
    const unseen = { typescript: "a".repeat(64), native: "a".repeat(64) };
    await not("what was shown before", "stale_preview", allow(bench, two, 3, old));
    await not("what nobody showed", "stale_preview", allow(bench, two, 3, unseen), there);
    await not("what was shown, at another version", "stale_preview", allow(bench, two, 2, shown));
    await to("what is allowed", 4, allow(bench, two, 3, shown), {
      status: "active",
      version: 4,
      revision: 1,
      preview: null,
      offerVersions: { [second]: 2, [first]: 2 },
    });
    await caughtUp(bench);
    await compare.same(`the policy at last, ${here}`, 200, at(`${buyerPolicies}?offerId=${first}`, buyer));

    // Offers that follow it already are not bound anew.
    const bound = { offerVersion: 2 };
    const third = selection(await offered(bench));
    const more = terms([{ ...less, ...bound }, { ...mine, ...bound }, third]);
    const three = await preview(bench, `what three come to, ${here}`, two, 4, more, here, { status: "active" });
    await to("more that is allowed", 3, allow(bench, two, 5, three.shown), { version: 6, revision: 2 }, there);
    await to("a pause", 2, ask(bench, two, "Pause", 6), { status: "paused", version: 7 });
    await to("a pause of what is paused", 1, ask(bench, two, "Pause", 7), { status: "paused", version: 7 }, there);
    const later = terms([less, mine, third].map((of) => ({ ...of, ...bound })));
    const paused = await preview(bench, `what a paused one comes to, ${here}`, two, 7, later, there);
    await to("a pause that is over", 2, allow(bench, two, 8, paused.shown), { status: "active", revision: 3 });
    await compare.same(`the price of one that follows, ${here}`, 200, reprice(bench, first));
    const last = await preview(bench, `what one comes to, ${here}`, two, 9, terms([{ ...third, ...bound }]), here);
    await to("an end", 2, ask(bench, two, "Stop", 10), { status: "stopped", version: 11, preview: null });
    await to("an end of what ended", 1, ask(bench, two, "Stop", 11), { status: "stopped", version: 11 }, there);
    await not("what was shown before the end", "stale_preview", allow(bench, two, 11, last.shown));
    await not("another beginning", "invalid_authority", ask(bench, two, "Create", 11));
    await not("a pause after the end", "invalid_authority", ask(bench, two, "Pause", 11), there);
    await align(bench);
    await caughtUp(bench);
    await seen("a policy that ended", two);
    await compare.same(`every policy, ${here}`, 200, at(buyerPolicies, buyer));
  }
}

/** Prices that say what an offer would ask for, and prices that do not. */
export async function pricesHeld(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const one = fresh();
  await compare.same("a policy for prices", 200, ask(bench, one, "Create", 0));
  const cases = [
    ["14.62", { amount: "15.00" }],
    ["20.00", { amount: "99.99" }],
    ["9.75", { amount: "10.00", currency_code: "usd" }],
    ["0.98", { amount: "1.01" }],
    ["market-price-unavailable", null],
    ["target-below-minimum", { amount: "0.01" }],
    ["market-price-currency-mismatch", { currency_code: "EUR" }],
    ["market-price-invalid", { currency_code: "DOLLAR" }],
    ["market-price-invalid", { amount: "0" }],
    ["market-price-invalid", { amount: "-1" }],
    ["market-price-invalid", { estimate_version: 0 }],
    ["market-price-invalid", { fresh_until: ago(hour) }],
    ["market-price-invalid", { estimated_at: ago(400 * day) }],
    ["market-price-stale", { estimated_at: ago(2 * day), fresh_until: ago(day) }],
    ["market-price-stale", { estimated_at: ago(-hour), fresh_until: ago(-2 * hour) }],
  ] as const satisfies readonly (readonly [string, Row | null])[];
  const selected: Row[] = [];
  for (const [n, [, change]] of cases.entries()) {
    const of = { catalogItemId: card(500 + n), productId: product(500 + n) };
    await priced(bench, 500 + n, change);
    selected.push(selection(await offered(bench, [], of), of));
  }
  const { answers } = await preview(bench, "every price", one, 1, terms(selected));
  const outcomes = answers.native.json<Told>().preview?.outcomes ?? [];
  for (const [n, [right]] of cases.entries()) {
    const { unitItemAmount, reason } = (outcomes[n]?.result ?? {}) as Row;
    const is = String(unitItemAmount ?? reason);
    compare.note(`price ${n}`, is === right ? null : `is ${is}, not ${right}`);
  }
  const [priceless, dear] = [selected[4]!, selected[0]!];
  const least = await preview(bench, "the least", one, 2, terms([dear], { adjustmentBps: -2_500 }), "back");
  await once(bench, "a price that is allowed", 3, allow(bench, one, 3, least.shown), { status: "active" });
  // What has no price can be allowed too.
  const none = await preview(bench, "one without a price", one, 4, terms([priceless]));
  await once(bench, "one without a price, allowed", 3, allow(bench, one, 5, none.shown), { revision: 2 }, "back");
}

/** What was shown is no longer so when the buyer allows it. */
export async function overtaken(bench: Bench) {
  await begin(bench);
  const { compare } = bench;
  const { plain } = own;
  const stale = (name: string, change: AskOf, door: Door = "front") =>
    refused(bench, name, "stale_preview", change, { status: 409, door });
  await priced(bench, plain);
  for (const [name, change] of [
    ["another price", { amount: "15.01" }],
    ["the same price anew", { estimate_version: 8 }],
    ["no price", null],
  ] as const) {
    const { one, shown } = await begun(bench);
    await priced(bench, plain, change);
    for (const door of ["front", "back"] as const) await stale(`${name}, ${door}`, allow(bench, one, 2, shown), door);
    await priced(bench, plain);
    await once(bench, `${name}, and then as before`, 3, allow(bench, one, 2, shown), { status: "active" });
  }
  for (const [name, change] of [
    ["an offer at another price", (one: string) => reprice(bench, one)],
    ["an offer that is paused", (one: string) => turn(bench, one, "pause")],
  ] as const) {
    const { one, mine, shown } = await begun(bench);
    await compare.same(`${name}, first`, 200, change(mine));
    for (const door of ["front", "back"] as const) await stale(`${name}, ${door}`, allow(bench, one, 2, shown), door);
  }
  // Two policies show one offer, and one of them has it then.
  const { one, mine, shown } = await begun(bench);
  const other = fresh();
  await compare.same("another policy of the same offer", 200, ask(bench, other, "Create", 0));
  const also = await preview(bench, "the same offer elsewhere", other, 1, terms([selection(mine)]));
  await once(bench, "the first that is allowed", 3, allow(bench, one, 2, shown), { status: "active" });
  await stale("the second that is allowed", allow(bench, other, 2, also.shown));
  const anew = ask(bench, other, "Preview", 2, { terms: terms([selection(mine, { offerVersion: 2 })]) });
  await refused(bench, "an offer that follows another", "invalid_authority", anew, { status: 409 });
  await align(bench);
  await caughtUp(bench);
}

/** As many offers as an event can hold, and as many as may be named. */
export async function manyOffers(bench: Bench) {
  await begin(bench);
  await priced(bench, own.plain);
  const { compare } = bench;
  const one = fresh();
  await compare.same("a policy of many offers", 200, ask(bench, one, "Create", 0));
  const selected: Row[] = [];
  for (let n = 0; n < 100; n += 1) selected.push(selection(await offered(bench)));
  const { shown } = await preview(bench, "what forty come to", one, 1, terms(selected.slice(0, 40)));
  await once(bench, "forty that are allowed", 42, allow(bench, one, 2, shown), { version: 3 }, "back");
  const hundred = terms(selected.map((of, n) => ({ ...of, offerVersion: n < 40 ? 2 : 1 })));
  const all = ask(bench, one, "Preview", 3, { terms: hundred });
  await storing(bench, "more than an event can hold", 0, async () => {
    await compare.alone("more than an event can hold", "typescript", all, "front", 500);
    await compare.alone("more than an event can hold", "native", all, "front", 400);
  });
  await align(bench);
  await caughtUp(bench);
}

/** Policies, offers and attempts changed so that no command wrote them. */
export async function policiesDamaged(bench: Bench) {
  await begin(bench);
  await priced(bench, own.plain);
  const { compare, at } = bench;
  const [one, mine] = [fresh(), await offered(bench)];
  await compare.same("a policy to damage", 200, ask(bench, one, "Create", 0));
  const first = ask(bench, one, "Preview", 1, { terms: terms([selection(mine)]) });
  await compare.same("a change before the damage", 200, first, { hashOf: nameOf });
  const incomplete = "history_incomplete";
  for (const [what, set, reason = incomplete] of [
    ["says more", "payload = payload || '{\"more\": 1}'"],
    ["has a result that says more", put("result,more", "1")],
    ["is of another version", put("result,version", "7")],
    ["has no result", "payload = payload - 'result'"],
    ["is of a status nobody knows", put("result,status", '"open"')],
    ["shows terms that are none", put("result,preview,terms,currency", '"usd"')],
    ["has a version that is none", put("result,offerVersions", '{"one": -1}')],
    ["is not done", put("recovery,ownerStatus", '"prepared"')],
    ["is of another request", put("recovery,canonicalRequestHash", `"${"0".repeat(64)}"`), "attempt_conflict"],
    ["is of another account", `for_account_id = '${accounts.owner}'`],
    ["is another event", "event_type = 'marketplace.mutation-attempt.begun'"],
  ] as const)
    await broken(bench, "marketplace.mutation-attempt.completed", set, async () => {
      for (const door of ["front", "back"] as const)
        await refused(bench, `an attempt that ${what}, ${door}`, reason, first, { status: 409, door });
    });
  await compare.same("a change with nothing wrong", 200, first);

  const { previewed, created, submitted } = {
    previewed: "marketplace.offer-policy.previewed",
    created: "marketplace.offer-policy.created",
    submitted: "marketplace.offer.submitted",
  };
  for (const [what, kind, set] of [
    ["a policy with an event nobody writes", previewed, "event_type = 'marketplace.offer-policy.kept'"],
    ["a policy that shows no terms", previewed, "payload = payload - 'terms'"],
    ["a policy with a number for an amount", previewed, put("terms,offers,0,maximumUnitItemAmount", "20")],
    ["a policy by nobody", created, put("buyerAccountId", '""')],
    ["an offer by nobody", submitted, put("buyerAccountId", '""')],
    ["an offer with an event nobody writes", submitted, "event_type = 'marketplace.offer.parked'"],
  ] as const)
    await broken(bench, kind, set, async () => {
      for (const door of ["front", "back"] as const) {
        const anew = ask(bench, one, "Preview", 2, { terms: terms([selection(mine)]) });
        await refused(bench, `${what}, shown, ${door}`, incomplete, anew, { status: 409, door });
        const status = kind === submitted ? 200 : 409;
        await compare.same(`${what}, read, ${door}`, status, at(`${buyerPolicies}/${one}`, buyer), { door });
      }
    });
  await align(bench);
  await caughtUp(bench);
}

/** Somebody else changes what a change is decided from, between its read and its write. */
export async function policiesHeldUp(bench: Bench) {
  await begin(bench);
  await priced(bench, own.plain);
  const { compare, databases } = bench;
  type Hold = (client: PgPoolClient, side: Side) => Promise<unknown>;
  const append =
    (streamId: string, version: number, eventType: string, payload: Row): Hold =>
    (client, side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, context) });
      return store.appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion: version,
          context: contextOf(accounts[buyer]),
          events: [{ eventType, payload }],
        } as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1][number],
      ]);
    };
  const row =
    (streamId: string): Hold =>
    (client) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
  const behind = async (name: string, hold: Hold, change: AskOf, isStale = false) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = isStale
          ? refused(bench, name, "stale_preview", change, { status: 409 })
          : compare.same(name, 200, change, { hashOf: nameOf });
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await align(bench);
  };
  const then = "2026-12-20T10:00:00.000Z";
  const buyerAccountId = accounts[buyer];
  const streamOf = (one: string) => `marketplace.offer-policy-${one}`;
  const stop = (policyId: string) =>
    append(streamOf(policyId), 2, "marketplace.offer-policy.stopped", {
      schemaVersion: 1,
      policyId,
      buyerAccountId,
      actorUserId: id("usr", 3),
      operationId: "op-between",
      requestHash: "c".repeat(64),
      recordedAt: then,
    });
  const pause = (offerId: string) =>
    append(`marketplace.offer-${offerId}`, 1, "marketplace.offer.paused", { offerId, buyerAccountId, at: then });

  const first = await begun(bench);
  await behind("a consent beside an end", stop(first.one), allow(bench, first.one, 2, first.shown), true);
  const second = await begun(bench);
  const consent = allow(bench, second.one, 2, second.shown);
  await behind("a consent beside a pause of its offer", pause(second.mine), consent, true);
  const third = await begun(bench);
  const shows = ask(bench, third.one, "Preview", 2, { terms: terms([selection(third.mine)]) });
  await behind("a preview beside a pause of its offer", pause(third.mine), shows, true);
  const fourth = await begun(bench);
  await behind("an end beside an end", stop(fourth.one), ask(bench, fourth.one, "Stop", 2), true);

  const { one, mine, shown } = await begun(bench);
  await behind("a consent that waits for its offer", row(`marketplace.offer-${mine}`), allow(bench, one, 2, shown));
  await behind("a pause that waits for its policy", row(streamOf(one)), ask(bench, one, "Pause", 3));
  await caughtUp(bench);
}

/** The host dies while a change is stored, or when all of it is, and a caller leaves before the answer. */
export async function policiesBroken(bench: Bench) {
  await begin(bench);
  await priced(bench, own.plain);
  const { compare } = bench;
  const again = (name: string, change: AskOf, count: number) =>
    storing(bench, name, count, async () => {
      for (const door of ["front", "back"] as const)
        await compare.same(`${name}, ${door}`, 200, change, { door, hashOf: nameOf });
      await align(bench);
    });
  const shows = async () => {
    const { one, mine } = await begun(bench);
    return ask(bench, one, "Preview", 2, { terms: terms([selection(mine)]) });
  };
  const allows = async () => {
    const { one, shown } = await begun(bench);
    return allow(bench, one, 2, shown);
  };
  for (const [name, kind, count, make] of [
    ["a policy", "offer-policy.created", 2, async () => ask(bench, fresh(), "Create", 0)],
    ["a preview", "offer-policy.previewed", 2, shows],
    // All a buyer allows is stored, or nothing of it: here it is an offer that is not.
    ["what is allowed", "offer.buyer-policy-bound", 3, allows],
    ["a pause", "offer-policy.paused", 2, async () => ask(bench, (await begun(bench, true)).one, "Pause", 3)],
  ] as const satisfies readonly (readonly [string, string, number, () => Promise<AskOf>])[])
    for (const [n, death] of strikes.deaths(`marketplace.${kind}`).entries()) {
      const change = await make();
      await strikes.dies(bench, death, change, 500, { of: context });
      await again(`${name} after a death at ${death[0]}`, change, n === 0 ? count : 0);
    }
  const [[, inserted]] = strikes.deaths("marketplace.offer-policy.created");
  const left = ask(bench, fresh(), "Create", 0);
  await strikes.leaves(bench, inserted, left, 2, { of: context });
  await again("a policy of a caller who left", left, 0);
  await caughtUp(bench);
}

/** What was shown holds when it was made, so its hash and those of what names it differ between the sides. */
export async function pairHashes({ compare, databases }: Bench) {
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => {
      const { rows } = await databases.on(side, context).query<{ hashes: readonly (string | null)[] }>(
        `SELECT ARRAY[payload->>'requestHash', payload->>'previewId', payload->'recovery'->>'canonicalRequestHash'] AS hashes
          FROM event_store_events
          WHERE event_type LIKE 'marketplace.offer-policy.%' OR event_type = 'marketplace.mutation-attempt.completed'
          ORDER BY global_position`,
      );
      return rows.flatMap(({ hashes }) => hashes);
    }),
  );
  for (const [n, hash] of typescript!.entries()) if (hash && native![n]) compare.twins.pair(hash, native![n]);
}

/** Everything stored on both sides, and nothing private in what the native host tells others. */
export async function policiesStored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await caughtUp(bench);
  await pairHashes(bench);
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["marketplace_offer_pages", "offer_id"],
    ["marketplace_buyer_offer_policy_pages", "policy_id"],
    ["marketplace_buyer_offer_policy_memberships", "offer_id"],
    ["marketplace_managed_offer_audit", "offer_id, policy_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // The seeds have a listing with one of its events gone.
  await strikes.gaps(bench, context, 1);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/offer-policies/{id}/commands"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of fixture.secrets)
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function policyRaces(bench: Bench) {
  await begin(bench);
  await priced(bench, own.plain);
  const crowd = (name: string, change: (n: number) => Ask, count: number) =>
    strikes.crowd(bench, name, [200, 409], strikes.times(change), () => count, context);
  for (let round = 0; round < 3; round += 1) {
    const [one, other, mine] = [fresh(), fresh(), await offered(bench)];
    const making = ask(bench, one, "Create", 0);
    await crowd("one policy many times", () => making, 2);
    await crowd("many of one policy", () => ask(bench, other, "Create", 0), 2);
    const wanted = { terms: terms([selection(mine)]) };
    const answers = await crowd("many previews", () => ask(bench, one, "Preview", 1, wanted), 2);
    const previewId = answers.map(nameOf).find((name) => name !== null);
    await crowd("many who allow it", () => ask(bench, one, "Authorize", 2, { previewId, consent: true }), 3);
    await crowd("many pauses", () => ask(bench, one, "Pause", 3), 2);
    await crowd("many ends", () => ask(bench, one, "Stop", 4), 2);
  }
  await strikes.gaps(bench, context, 1);
}
