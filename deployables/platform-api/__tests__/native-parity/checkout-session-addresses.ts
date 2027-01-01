import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Script } from "./carrier";
import { count, expected, odd, post, times } from "./checkout-cart-changes";
import { sessionId } from "./checkout-fixtures";
import { session } from "./checkout-reads";
import { begin, kept as keptOfSessions } from "./checkout-session-changes";
import { cancelled, fact, ordered } from "./checkout-sessions";
import { strike } from "./collections-failures";
import { Comparison, isIn } from "./compare";
import { sides } from "./databases";
import { startTypeScriptApi } from "./hosts";
import { committing, inserted } from "./identity-attempts";

const route = (n: number) => `${session(n)}/shipping-address`;
const ofSession = (n: number) => `stream_id = 'checkout.session-${sessionId(n)}'`;
const home = {
  shippingAddressId: id("adr", 1),
  name: "Marlow Tidewell",
  company: " ",
  line1: " 12 Lantern St ",
  line2: "Unit 4",
  city: "Springfield",
  state: "il",
  postalCode: "62701",
  country: "us",
  phone: "",
  email: "Marlow@Example.TEST",
};
const good = { shippingAddress: home };
const suggest = { addressVerificationDecision: "accept-suggested" } as const;
const keep = { addressVerificationDecision: "keep-original" } as const;
const send = (bench: Bench, n: number, body: unknown = good, caller: CallerName = "checkout guest") =>
  post(bench, route(n), body, caller);

export const says = ({ carriers }: Bench, script: Script = {}) => {
  for (const side of sides) carriers![side].says(script);
};
export const delivery = (success: boolean, ...messages: string[]) => ({
  verifications: { delivery: { success, errors: messages.map((message) => ({ code: "E.ADDRESS", message })) } },
});
export const corrected: Script = { address: { more: { zip: "62701-1234", street2: "APT 4", ...delivery(true) } } };

/** Holds that both sides asked the carrier the same, and so often. */
export function asked({ carriers, compare }: Bench, name: string, often: number) {
  const [typescript, native] = sides.map((side) => carriers![side].asked());
  const is = JSON.stringify(native) === JSON.stringify(typescript);
  const right = is && native!.length === often;
  compare.note(`${name}: the carrier`, right ? null : `was asked ${typescript!.length} and ${native!.length}`);
}

/** Every kind of caller. */
export async function writers(bench: Bench) {
  const { compare, carriers } = bench;
  says(bench);
  await everyCaller(bench, "a caller", [["POST", route(399), 400, { body: good }]]);
  const ofOwner = await begin(bench, 301, { buyerAccountId: accounts.owner });
  const ofGuest = await begin(bench, 302);
  for (const [caller, status] of [
    ["owner", 200],
    ["owner by bearer", 200],
    ["manager", 200],
    ["viewer", 200],
    ["stranger", 400],
    ["checkout guest", 400],
    ["nobody", 401],
  ] as const)
    await compare.same(`an address of the owner, by ${caller}`, status, send(bench, ofOwner, good, caller));
  await compare.same("an address of a guest, by the owner", 400, send(bench, ofGuest, good, "owner"));
  await compare.same("an address of a guest, by itself", 200, send(bench, ofGuest));
  for (const name of ["%20", "a%C3%A9", "%25"])
    await compare.same(
      `an address of ${name}`,
      400,
      post(bench, `/account/checkout-sessions/${name}/shipping-address`, good),
    );
  const [typescript, native] = sides.map((side) => carriers![side].asked().length);
  expected(bench, "how often the carrier was asked by everybody", native, typescript);
}

/** What an address is read as, while the carrier finds nothing amiss. */
export async function places(bench: Bench) {
  const { compare, sync, at } = bench;
  says(bench);
  const n = await begin(bench, 311);
  const of = (change: Readonly<Record<string, unknown>>) => ({ shippingAddress: { ...home, ...change } });
  const { shippingAddressId: _, ...unnamed } = home;
  let stored = 1;
  for (const [name, status, body] of [
    ["no body", 400, ""],
    ["no JSON", 400, "{"],
    ["null", 500, "null"],
    ["a list", 400, []],
    ["a text", 400, '"home"'],
    ["nothing", 400, {}],
    ["an address of null", 400, { shippingAddress: null }],
    ["an address in words", 400, { shippingAddress: "12 Lantern St" }],
    ["an address in a list", 400, { shippingAddress: [home] }],
    ["an address", 200, good],
    ["the same once more", 200, good],
    ["an address without a name of its own", 200, { shippingAddress: unnamed }],
    ["an empty name of its own", 200, of({ shippingAddressId: "" })],
    ["a name of its own in spaces", 200, of({ shippingAddressId: ` ${home.shippingAddressId} ` })],
    ["a name of something else", 400, of({ shippingAddressId: accounts.owner })],
    ["a name of its own that is a number", 400, of({ shippingAddressId: 7 })],
    ["a part that is a number", 200, of({ postalCode: 62_701, phone: 5_550_100_188 })],
    ["a part in a list", 200, of({ city: ["Springfield"] })],
    ["a part that is no text", 500, of({ city: odd })],
    ["a part that is false", 200, of({ line2: false })],
    ["no country", 200, of({ country: null })],
    // Nothing is the same place to the carrier as the country it is taken for.
    ["an empty country", 409, of({ country: "" })],
    ["nobody", 400, of({ name: null })],
    ["a name of spaces", 400, of({ name: " \u00a0" })],
    ["no street", 400, of({ line1: null })],
    ["no city", 400, of({ city: undefined })],
    ["no state", 400, of({ state: " " })],
    ["no postal code", 400, of({ postalCode: "" })],
    ["another country", 400, of({ country: "ca" })],
    ["a territory", 400, of({ state: " pr " })],
    ["a military post", 400, of({ state: "AE" })],
    ["a post office box", 400, of({ line1: "P.O. Box 12" })],
    ["a post office box on the second line", 400, of({ line2: "post office box 9" })],
    ["a street that is called like one", 400, of({ line1: "12 Pobox St" })],
    ["a street that sounds like one", 200, of({ line1: "12 Poboxes St" })],
    ["letters of all kinds", 200, of({ name: "Zoë 🐉 \u2028x", city: "Straße" })],
    ["a state that grows in capitals", 200, of({ state: "ß" })],
    ["another field", 200, of({ verification: { status: "verified" }, nickname: "x" })],
    ["a decision nobody asked for", 200, { ...good, ...suggest }],
    ["another decision", 200, { ...good, addressVerificationDecision: "neither" }],
    ["a decision in a list", 200, { ...good, addressVerificationDecision: ["keep-original"] }],
  ] as const) {
    await compare.same(name, status, send(bench, n, body));
    stored += Number(status === 200);
    expected(bench, `the events after ${name}`, await count(bench, ofSession(n)), stored);
    const [typescript, native] = sides.map((side) => JSON.stringify(bench.carriers![side].asked()));
    expected(bench, `what the carrier is asked for ${name}`, native, typescript);
  }
  await compare.same("the checkout", 200, at(session(n), "checkout guest"));
  await sync();
  await compare.same("its page", 200, at(session(n), "checkout guest"));
  // An event has no room for it, on either side. This host says so, and the TypeScript that it failed.
  const long = of({ name: "x".repeat(300_000) });
  await compare.alone("an address that is too long", "native", send(bench, n, long), "front", 400);
  await compare.alone("an address that is too long", "typescript", send(bench, n, long), "front", 500);
  expected(bench, "the events after one that is too long", await count(bench, ofSession(n)), stored);
  asked(bench, "an address that is too long", 1);
}

/** What the carrier says, and what the buyer makes of it. */
export async function doubted(bench: Bench) {
  const { compare, at } = bench;
  const n = await begin(bench, 321);
  says(bench, corrected);
  await compare.same("an address to be written another way", 409, send(bench, n));
  await compare.same("one that is nowhere, in two ways", 409, send(bench, 398));
  await compare.same(
    "one in a territory, in two ways",
    409,
    send(bench, n, { shippingAddress: { ...home, state: "PR" } }),
  );
  await compare.same("another decision", 409, send(bench, n, { ...good, addressVerificationDecision: "neither" }));
  expected(bench, "the events before anything is chosen", await count(bench, ofSession(n)), 1);
  await compare.same("the way that is suggested", 200, send(bench, n, { ...good, ...suggest }));
  await compare.same("the checkout with what was suggested", 200, at(session(n), "checkout guest"));
  await compare.same("the way it was", 200, send(bench, n, { ...good, ...keep }));
  await compare.same("the checkout with what was asked", 200, at(session(n), "checkout guest"));
  asked(bench, "an address in two ways", 6);
  says(bench, { address: { more: { street1: "PO Box 7", ...delivery(true) } } });
  await compare.same("a post office box that is suggested", 409, send(bench, n));
  await compare.same("a post office box that is chosen", 400, send(bench, n, { ...good, ...suggest }));
  asked(bench, "a post office box that is suggested", 2);
  const cases: readonly (readonly [string, Script, 200 | 400])[] = [
    ["an error", { address: { status: 500, body: "{" } }, 200],
    ["a refusal", { address: { status: 422, body: { error: { message: "No." } } } }, 200],
    ["silence", { address: { hangsUp: true } }, 200],
    ["words", { address: { body: "nothing" } }, 200],
    ["nothing", { address: { body: null } }, 200],
    ["a number", { address: { more: { zip: 62_701 } } }, 200],
    ["doubts", { address: { more: delivery(false, "Try later", " ") } }, 200],
    ["doubts and another way", { address: { more: { zip: "62702", ...delivery(false, " Try later ") } } }, 200],
    ["that it is invalid", { address: { more: delivery(false, "Address is invalid") } }, 400],
    ["that nothing arrives there", { address: { more: delivery(false, "Undeliverable") } }, 400],
  ];
  for (const [name, script, status] of cases) {
    says(bench, script);
    await compare.same(`a carrier that says ${name}`, status, send(bench, n));
  }
  says(bench, { address: { more: { zip: "62702", ...delivery(false) } } });
  for (const decision of [suggest, keep])
    await compare.same(
      `one nobody is sure of, ${decision.addressVerificationDecision}`,
      200,
      send(bench, n, { ...good, ...decision }),
    );
  asked(bench, "whatever it says", cases.length + 2);
  says(bench);
}

/** Checkouts that have come further, or that nobody can read. */
export async function histories(bench: Bench) {
  const { compare, databases } = bench;
  says(bench);
  const offered = fact("offer-submitted", { offerId: id("ofr", 1), recordedAt: "2026-12-01T10:05:00.000Z" });
  const quoted = { fulfillmentPreviewRevision: "rev_1", fulfillmentPreviewSnapshot: {} };
  const states = [
    ["that is ordered", {}, [ordered()], 400],
    ["that is cancelled", {}, [cancelled()], 400],
    ["for an accepted Offer", { sourceType: "offer-intent" }, [], 200],
    ["whose Offer is submitted", { sourceType: "offer-intent" }, [offered], 400],
    ["of another", { buyerAccountId: accounts.stranger }, [], 400],
    ["under another name", { sessionId: sessionId(398) }, [], 400],
    ["with a quote", quoted, [], 200],
  ] as const;
  for (const [index, [name, change, more, status]] of states.entries()) {
    const n = await begin(bench, 331 + index, change, more);
    await compare.same(`the address of a checkout ${name}`, status, send(bench, n));
    const [native, typescript] = [await count(bench, ofSession(n)), await count(bench, ofSession(n), "typescript")];
    expected(bench, `the events of a checkout ${name}`, native, typescript);
  }
  const odder = await begin(bench, 341, {}, [ordered({ orderIds: null })]);
  await compare.same("a checkout nobody can read", 500, send(bench, odder));
  const n = await begin(bench, 342);
  const native = databases.on("native", "checkout");
  await native.query("REVOKE INSERT ON event_store_events FROM platform_api_native");
  await compare.alone("a login that may not write", "native", send(bench, n), "front", 500);
  await native.query("GRANT INSERT ON event_store_events TO platform_api_native");
  await compare.same("a login that may write again", 200, send(bench, n));
  for (const side of sides) bench.carriers![side].asked();
}

/** Nobody checks out before launch, and the carrier isn't asked then. */
export async function closed(bench: Bench) {
  const n = await begin(bench, 351);
  const api = await startTypeScriptApi(bench.databases.urls.typescript, false, false, undefined, false, true);
  try {
    await bench.restart({ CHASE_SETS_CHECKOUT_CLOSED: "true" });
    const { port } = bench.native();
    const compare = new Comparison(
      () => ({ typescript: { front: api.port, back: api.port }, native: { front: port, back: port } }),
      false,
    );
    for (const body of [good, "", "{", "null"])
      await compare.same("an address while it is closed", 503, send(bench, n, body));
    compare.settle();
    expected(bench, "the events while it is closed", await count(bench, ofSession(n)), 1);
    asked(bench, "an address while it is closed", 0);
  } finally {
    await api.close();
    await bench.restart();
  }
}

/** Without an account at the carrier the TypeScript API takes the request, and asks its own. */
export async function relayed(bench: Bench) {
  const { compare } = bench;
  const n = await begin(bench, 361);
  says(bench, corrected);
  await bench.restart({ EASYPOST_API_KEY: "" });
  await compare.same("an address elsewhere", 409, send(bench, n), { relayed: true });
  await compare.same("an address elsewhere, chosen", 200, send(bench, n, { ...good, ...suggest }), { relayed: true });
  asked(bench, "an address elsewhere", 2);
  await bench.restart();
  await compare.same("an address here again", 200, send(bench, n, { ...good, ...keep }));
  asked(bench, "an address here again", 1);
  says(bench);
}

/** Everything stored on both sides, and what the carrier was asked without its key. */
export async function kept(bench: Bench) {
  await keptOfSessions(bench);
  for (const [name, text] of [
    ["the logs", bench.hosts.logs()],
    ["what was exported", bench.hosts.exported()],
  ] as const)
    for (const part of ["Marlow", "Lantern", "62701"])
      bench.compare.note(name, isIn(text, part) ? `hold ${part} of an address` : null);
  for (const side of sides) {
    const { strangers } = bench.carriers![side];
    bench.compare.note(`the carrier of ${side}`, strangers.length ? `was asked without its key: ${strangers}` : null);
  }
}

/** Many at once, half of them at either host: whoever is overtaken is told so, and stores nothing. */
export async function crowds(bench: Bench) {
  says(bench);
  const n = await begin(bench, 371);
  const asks = times((at) => send(bench, n, { shippingAddress: { ...home, line2: `Unit ${at}` } }));
  const answers = await atOnce(bench, "many addresses at once", [200, 400], asks);
  const stored = answers.filter(({ status }) => status === 200).length;
  expected(bench, "an address of many", stored > 0, true);
  expected(bench, "the events of many addresses", await count(bench, ofSession(n)), 1 + stored);
  const codes = answers
    .filter(({ status }) => status === 400)
    .map((answer) => answer.json<Readonly<{ error: Readonly<{ code: string }> }>>().error.code);
  const why = [...new Set(codes)].join() || "concurrency_conflict";
  expected(bench, "why the others are refused", why, "concurrency_conflict");
}

/** The host dies before an address is committed, or as it is, and the buyer sends it again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  says(bench);
  const kind = "checkout.session.shipping-address-set";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} an address is stored`;
    const n = await begin(bench, isStored ? 382 : 381);
    const ask = send(bench, n);
    await strike(bench, "checkout", name, ask, isStored ? committing(kind) : inserted(kind), isStored);
    expected(bench, name, await count(bench, ofSession(n)), 1 + Number(isStored));
    await compare.alone(`${name}, again`, "native", ask, "front", 200);
    expected(bench, `${name}, afterwards`, await count(bench, ofSession(n)), 2 + Number(isStored));
  }
}
