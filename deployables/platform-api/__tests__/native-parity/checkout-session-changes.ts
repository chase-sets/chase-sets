import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { count, expected, odd, post, times } from "./checkout-cart-changes";
import { append, type Fact } from "./checkout-cart-fixtures";
import { sessionId } from "./checkout-fixtures";
import { session } from "./checkout-reads";
import { cancelled, fact, ordered, started } from "./checkout-sessions";
import { Comparison } from "./compare";
import { sides } from "./databases";
import { startTypeScriptApi } from "./hosts";
import { committing, inserted } from "./identity-attempts";
import { strike } from "./collections-failures";

type Row = Readonly<Record<string, unknown>>;
const ways = ["shipping-option", "authenticity-check-opt-in", "optimization-goal"] as const;
type Way = (typeof ways)[number];

const good: Readonly<Record<Way, Row>> = {
  "shipping-option": { shippingOption: "priority" },
  "authenticity-check-opt-in": { selected: true, quoteFingerprint: "quote-é" },
  "optimization-goal": { optimizationGoal: "fewest-shipments" },
};
const route = (n: number, way: Way) => `${session(n)}/${way}`;
const choose = (bench: Bench, n: number, way: Way, body: unknown = good[way], caller: CallerName = "checkout guest") =>
  post(bench, route(n, way), body, caller);
const ofSession = (n: number) => `stream_id = 'checkout.session-${sessionId(n)}'`;

/** Stores a session on both sides, begun by the guest unless it says otherwise. */
export async function begin({ databases }: Bench, n: number, change: Row = {}, more: readonly Fact[] = []) {
  for (const side of sides)
    await append(databases.on(side, "checkout"), `checkout.session-${sessionId(n)}`, [started(n, change), ...more]);
  return n;
}

/** Every kind of caller on every choice. */
export async function writers(bench: Bench) {
  const { compare } = bench;
  await everyCaller(
    bench,
    "a caller",
    ways.map((way) => ["POST", route(299, way), 400, { body: good[way] }]),
  );
  const ofOwner = await begin(bench, 201, { buyerAccountId: accounts.owner });
  const ofGuest = await begin(bench, 202);
  for (const way of ways) {
    for (const [caller, status] of [
      ["owner", 200],
      ["owner by bearer", 200],
      ["manager", 200],
      ["viewer", 200],
      ["stranger", 400],
      ["checkout guest", 400],
      ["nobody", 401],
    ] as const)
      await compare.same(`${way} of the owner, by ${caller}`, status, choose(bench, ofOwner, way, good[way], caller));
    await compare.same(`${way} of a guest, by the owner`, 400, choose(bench, ofGuest, way, good[way], "owner"));
    await compare.same(`${way} of a guest, by itself`, 200, choose(bench, ofGuest, way));
    for (const name of ["%20", "a%C3%A9", "%25"])
      await compare.same(`${way} of ${name}`, 400, post(bench, `/account/checkout-sessions/${name}/${way}`, good[way]));
  }
}

/** What each choice is read as. */
export async function choices(bench: Bench) {
  const { compare, sync, at } = bench;
  const unread = [
    ["no body", 500, ""],
    ["no JSON", 500, "{"],
    ["null", 500, "null"],
  ] as const;
  const shipped = [
    ["a list", 200, []],
    ["a text", 200, '"priority"'],
    ["a number", 200, "7"],
    ["nothing", 200, {}],
    ["an option of null", 200, { shippingOption: null }],
    ["an option in spaces", 200, { shippingOption: "\u00a0expedited\n" }],
    ["an option in a list", 200, { shippingOption: ["priority"] }],
    ["the same once more", 200, { shippingOption: "priority" }],
    ["an option in capitals", 400, { shippingOption: "Priority" }],
    ["an empty option", 400, { shippingOption: "" }],
    ["an option that is false", 400, { shippingOption: false }],
    ["an option nobody offers", 400, { shippingOption: "drone" }],
    ["an option that is an object", 400, { shippingOption: {} }],
    ["an option that is no text", 500, { shippingOption: odd }],
  ] as const;
  const checked = [
    ["nothing", 200, {}],
    ["a list", 200, []],
    ["yes without a quote", 400, { selected: true }],
    ["yes with an empty quote", 400, { selected: true, quoteFingerprint: " " }],
    ["yes with a quote that is a number", 400, { selected: true, quoteFingerprint: 7 }],
    ["yes with a quote in spaces", 200, { selected: true, quoteFingerprint: "\t quote 🐉 " }],
    ["yes as a text", 200, { selected: "true", quoteFingerprint: "quote" }],
    ["yes as a number", 200, { selected: 1, quoteFingerprint: "quote" }],
    ["no with a quote", 200, { selected: false, quoteFingerprint: "quote" }],
  ] as const;
  const optimized = [
    ["nothing", 200, {}],
    ["a goal", 200, { optimizationGoal: "fewest-shipments" }],
    ["a goal in spaces", 200, { optimizationGoal: "fewest-shipments " }],
    ["a goal in a list", 200, { optimizationGoal: ["fewest-shipments"] }],
    ["a goal nobody knows", 200, { optimizationGoal: "fastest" }],
    ["a goal that is no text", 200, { optimizationGoal: odd }],
  ] as const;
  const all: readonly (readonly [Way, readonly (readonly [string, number, unknown])[]])[] = [
    ["shipping-option", [...unread, ...shipped]],
    ["authenticity-check-opt-in", [...unread, ...checked]],
    ["optimization-goal", [...unread, ...optimized]],
  ];
  for (const [index, [way, cases]] of all.entries()) {
    const n = await begin(bench, 211 + index);
    let stored = 1;
    for (const [name, status, body] of cases) {
      await compare.same(`${way}: ${name}`, status, choose(bench, n, way, body));
      stored += Number(status === 200);
      expected(bench, `the events after ${way}: ${name}`, await count(bench, ofSession(n)), stored);
    }
    await compare.same(`the checkout after ${way}`, 200, at(session(n), "checkout guest"));
  }
  await sync();
  for (const n of [211, 212, 213])
    await compare.same(`the page of the checkout ${n}`, 200, at(session(n), "checkout guest"));
}

/** Sessions that have come further, or that nobody can read. */
export async function histories(bench: Bench) {
  const { compare, databases } = bench;
  const offered = fact("offer-submitted", { offerId: id("ofr", 1), recordedAt: "2026-12-01T10:05:00.000Z" });
  const plan = { buyerAccountId: "acc_other", sourceOwnerKeys: [], lineIds: [] };
  const states: readonly (readonly [name: string, change: Row, more: readonly Fact[], status: readonly number[]])[] = [
    ["that is ordered", {}, [ordered()], [400, 400, 400]],
    ["that is ordered with a plan of another", {}, [ordered({ orderCartCleanupPlan: plan })], [400, 400, 400]],
    ["that is cancelled", {}, [cancelled()], [400, 400, 400]],
    ["that is ordered and cancelled", {}, [ordered(), cancelled()], [400, 400, 400]],
    ["for an accepted Offer", { sourceType: "offer-intent" }, [], [400, 400, 200]],
    ["whose Offer is submitted", { sourceType: "offer-intent" }, [offered], [400, 400, 200]],
    ["of another", { buyerAccountId: accounts.stranger }, [], [400, 400, 400]],
    ["under another name", { sessionId: sessionId(298) }, [], [400, 400, 400]],
    // It is stored, and then there is nothing to tell of it.
    ["that began at no time", { createdAt: "" }, [], [400, 400, 400]],
    ["with a quote", { fulfillmentPreviewRevision: "rev_1", fulfillmentPreviewSnapshot: {} }, [], [200, 200, 200]],
  ];
  for (const [index, [name, change, more, status]] of states.entries()) {
    const n = await begin(bench, 221 + index, change, more);
    for (const [at, way] of ways.entries())
      await compare.same(`${way} of a checkout ${name}`, status[at]!, choose(bench, n, way));
    for (const shippingOption of ["standard", "drone"])
      await compare.same(
        `${shippingOption} for a checkout ${name}`,
        shippingOption === "standard" && status[2] === 200 && name !== "whose Offer is submitted" ? 200 : 400,
        choose(bench, n, "shipping-option", { shippingOption }),
      );
    expected(
      bench,
      `the events of a checkout ${name}`,
      await count(bench, ofSession(n)),
      await count(bench, ofSession(n), "typescript"),
    );
  }

  // What nobody can read is not changed, and both say that they failed.
  const odder = await begin(bench, 241, {}, [ordered({ orderIds: null })]);
  for (const way of ways) await compare.same(`${way} of a checkout nobody can read`, 500, choose(bench, odder, way));
  expected(bench, "the events of a checkout nobody can read", await count(bench, ofSession(odder)), 2);
  const n = await begin(bench, 242);
  const native = databases.on("native", "checkout");
  await native.query("REVOKE INSERT ON event_store_events FROM platform_api_native");
  await compare.alone("a login that may not write", "native", choose(bench, n, "shipping-option"), "front", 500);
  await native.query("GRANT INSERT ON event_store_events TO platform_api_native");
  await compare.same("a login that may write again", 200, choose(bench, n, "shipping-option"));
}

/** Nobody checks out before launch, whatever is asked and whoever asks. */
export async function closed(bench: Bench) {
  const { databases, at } = bench;
  const n = await begin(bench, 251);
  const api = await startTypeScriptApi(databases.urls.typescript, false, false, undefined, false, true);
  try {
    await bench.restart({ CHASE_SETS_CHECKOUT_CLOSED: "true" });
    const { port } = bench.native();
    const compare = new Comparison(
      () => ({ typescript: { front: api.port, back: api.port }, native: { front: port, back: port } }),
      false,
    );
    await everyCaller(
      { ...bench, compare },
      "a caller",
      ways.map((way) => ["POST", route(n, way), 503]),
    );
    for (const way of ways)
      for (const body of ["", "{", "null"])
        await compare.same(`${way} with ${body || "no body"}`, 503, choose(bench, n, way, body));
    await compare.same("a checkout is read all the same", 200, at(session(n), "checkout guest"));
    compare.settle();
    const log = bench.native().log();
    for (const said of ["checkout_closed_refusal", `/api/marketplace${route(n, "shipping-option")}`, "guest-buyer"])
      bench.compare.note("the refusals that are logged", log.includes(said) ? null : `do not say ${said}`);
    expected(bench, "the events while it is closed", await count(bench, ofSession(n)), 1);
  } finally {
    await api.close();
    await bench.restart();
  }
  await bench.compare.same("a choice once it is open", 200, choose(bench, n, "shipping-option"));
}

/** Everything stored on both sides. */
export async function kept(bench: Bench) {
  const { compare, databases, fixture, hosts, sync } = bench;
  await sync();
  for (const [name, sql] of [
    ["events", "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position"],
    ["checkouts", "SELECT to_jsonb(row)::text AS row FROM checkout_session_pages row ORDER BY session_id"],
  ] as const) {
    const rows = await compare.rows(name, (side) => databases.on(side, "checkout"), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...fixture.secrets, "quote-é"])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
}

/** Many at once, half of them at either host: whoever is overtaken is told so, and stores nothing. */
export async function crowds(bench: Bench) {
  const n = await begin(bench, 261);
  const asks = times((at) => choose(bench, n, ways[at % ways.length]!));
  const answers = await atOnce(bench, "many choices at once", [200, 400], asks);
  const stored = answers.filter(({ status }) => status === 200).length;
  expected(bench, "a choice of many", stored > 0, true);
  expected(bench, "the events of many choices", await count(bench, ofSession(n)), 1 + stored);
  const codes = answers
    .filter(({ status }) => status === 400)
    .map((answer) => answer.json<Readonly<{ error: Readonly<{ code: string; message: string }> }>>().error)
    .map(({ code, message }) => `${code}: ${message}`);
  const overtaken = "concurrency_conflict: Your checkout changed at the same time. Check it, then try again.";
  expected(bench, "why the others are refused", [...new Set(codes)].join() || overtaken, overtaken);
}

/** The host dies before a choice is committed, or as it is, and the buyer chooses again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const selected = "checkout.session.shipping-option-selected";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a choice is stored`;
    const n = await begin(bench, isStored ? 272 : 271);
    const ask = choose(bench, n, "shipping-option");
    await strike(bench, "checkout", name, ask, isStored ? committing(selected) : inserted(selected), isStored);
    expected(bench, name, await count(bench, ofSession(n)), 1 + Number(isStored));
    await compare.alone(`${name}, again`, "native", ask, "front", 200);
    expected(bench, `${name}, afterwards`, await count(bench, ofSession(n)), 2 + Number(isStored));
  }
}
