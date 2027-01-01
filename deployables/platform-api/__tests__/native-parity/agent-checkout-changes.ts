import { createHash } from "node:crypto";
import { keysOf } from "./agent-call-logs";
import { profiles } from "./agent-commerce-subject";
import { now, signed, type Signing } from "./agent-signatures";
import { atOnce, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { ends, events, held, holdStream, later, lineOf, over, released, stored, streamOf } from "./checkout-cancels";
import { expected as found, times } from "./checkout-cart-changes";
import { level as positions } from "./checkout-entry";
import { item, lessAt, listing, seller as sellers, wares, type Ware } from "./checkout-entry-fixtures";
import { sessionId } from "./checkout-fixtures";
import { cancelled, fact, ordered } from "./checkout-sessions";
import { strike } from "./collections-failures";
import { Comparison, type Answer, type Answers, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { startTypeScriptApi } from "./hosts";
import { committing, inserted } from "./identity-attempts";
import { until } from "./streams";
import { ago, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Headers = Readonly<Record<string, string>>;
type Told = Readonly<{
  ucp: Readonly<{ status: string }>;
  id?: string;
  status?: string;
  messages?: readonly Readonly<{ code: string; content?: string }>[];
}>;

const checkouts = "/ucp/v1/checkout-sessions";
const acts = {
  begin: { method: "POST", tail: "" },
  say: { method: "PUT", tail: "" },
  complete: { method: "POST", tail: "/complete" },
  cancel: { method: "POST", tail: "/cancel" },
} as const;
type Act = keyof typeof acts;
const doors = ["front", "back"] as const satisfies readonly Door[];
const relay = { relayed: true };

const unpaid = "success,requires_escalation,payment_required";
const canceled = "success,canceled";
const missing = "error,not_found";
const expired = "error,checkout_expired";
const unsigned = "error,signed_request_required";
const conflict = "error,idempotency_key_conflict";
const underWay = "error,idempotency_key_in_progress";
const unknown = "error,idempotency_outcome_unknown";
const often = "error,agent_grant_rate_limited";
const several = "error,multiple_line_items_unsupported";
const fixed = "error,line_items_update_unsupported";

let keys = 0;
/** A key nobody has used. */
export const fresh = () => `agent-key-${(keys += 1)}`;
export const seller: CallerName = "agent that sells";

let grants = 100;
/** The same positions on both sides, and a grant whose changes nobody has counted yet. */
export async function level(bench: Bench) {
  await positions(bench);
  const token = bench.fixture.callers[seller].headers.authorization!.slice("Bearer ".length);
  const values = [id("upa", (grants += 1)), createHash("sha256").update(token).digest("hex")];
  const sql = "UPDATE identity_linked_platform_authorizations SET authorization_id = $1 WHERE access_token_hash = $2";
  for (const side of sides) await bench.databases.on(side, "identity").query(sql, values);
}

export const line = (ware: Ware, quantity: unknown = 1, change: Row = {}): Row => ({
  item: { id: listing(wares[ware]) },
  quantity,
  ...change,
});
export const lines = (...all: readonly unknown[]) => ({ line_items: all });

type Asking = Readonly<{
  /** The checkout, by its number or its name. */
  of?: number | string;
  body?: unknown;
  key?: string | null;
  by?: CallerName;
  from?: string;
  headers?: Headers;
  how?: Signing;
}>;
const bare = (
  bench: Bench,
  act: Act,
  { of = "", body, by = seller, from = profiles.granted, headers }: Asking,
): Ask => {
  const { method, tail } = acts[act];
  const name = typeof of === "number" ? sessionId(of) : of;
  const said = body ?? (act === "begin" || act === "say" ? lines(line("plain")) : undefined);
  return {
    method,
    path: `${checkouts}${name && `/${name}`}${tail}`,
    headers: { ...bench.fixture.callers[by].headers, "ucp-agent": `profile="${from}"`, ...headers },
    ...(said === undefined ? {} : { body: said }),
  };
};
/** What an agent asks for a checkout, signed as it should be unless `how` says otherwise. */
export const asks = (bench: Bench, act: Act, asking: Asking = {}) =>
  signed(bare(bench, act, asking), asking.key === undefined ? fresh() : asking.key, asking.how);

const codes = (answer: Answer) => {
  const { ucp, status, messages = [] } = answer.json<Told>();
  return [ucp.status, status, ...messages.map(({ code }) => code)].filter(Boolean).join();
};
const idOf = (answers: Answers, side: Side = "native") => answers[side].json<Told>().id ?? "";
const words = (answers: Answers) => answers.native.json<Told>().messages?.[0]?.content;

type Options = Readonly<{ door?: Door; relayed?: boolean }>;
/** Both answer the same, which says `wanted`. */
async function same(bench: Bench, name: string, status: number, ask: Ask, wanted: string, options: Options = {}) {
  const answers = await bench.compare.same(name, status, ask, options);
  if (answers.native.status === status) found(bench, name, codes(answers.native), wanted);
  return answers;
}

/** A checkout of the owner that nothing has come of. */
export const open = (bench: Bench, n: number, change: Row = {}) =>
  stored(bench, n, {
    buyerAccountId: accounts.owner,
    lines: [lineOf("plain")],
    handoffExpiresAt: ago(-hour),
    ...change,
  });
/** What a checkout was said to come to, which is told of it once it is over. */
export const quoted = {
  lines: [lineOf("kept")],
  handoffExpiresAt: ago(-hour),
  fulfillmentPreviewSnapshot: {
    revision: "first",
    optimizationGoal: "lowest-total",
    readyLineKeys: ["line_1"],
    unavailableLineKeys: [],
    sellerGroups: [
      {
        lines: [
          {
            lineKey: "line_1",
            listingId: listing(wares.kept),
            sellerAccountId: sellers.usual,
            inventoryItemId: item(wares.kept),
            quantity: 1,
            estimatedUnitPriceAmount: "3.10",
          },
        ],
      },
    ],
    unavailableLines: [],
    totals: { itemSubtotalAmount: "3.10", shippingAmount: "1.25", salesTaxAmount: "0.25", totalAmount: "4.60" },
    materialChangeReasons: [],
  },
};

/** The same, with an amount nobody can tell exactly. */
const untold = {
  ...quoted.fulfillmentPreviewSnapshot,
  totals: { ...quoted.fulfillmentPreviewSnapshot.totals, itemSubtotalAmount: "3.105" },
};

export const keptKeys = async ({ databases }: Bench) => {
  const sql = `SELECT count(*)::int AS count FROM ${keysOf("native")}`;
  return (await databases.control().query<{ count: number }>(sql)).rows[0]!.count;
};
export async function forget({ databases }: Bench) {
  for (const side of sides) await databases.control().query(`DELETE FROM ${keysOf(side)}`);
}
/** What stands under each key is the same on both sides, and is then thrown away. */
export async function sameKeys(bench: Bench, name: string, least = 1) {
  const control = bench.databases.control();
  const on = (side: Side) =>
    ({ query: (text: string) => control.query(text.replaceAll("KEYS", keysOf(side))) }) as never;
  const rows = await bench.compare.rows(
    name,
    on,
    `SELECT (to_jsonb(kept) - 'updated_at' - 'expires_at' || jsonb_build_object('lives', expires_at - updated_at))::text AS row
      FROM KEYS kept ORDER BY created_at, key`,
  );
  bench.compare.note(name, rows >= least ? null : `only ${rows} keys are kept`);
  await forget(bench);
}

/** Every kind of caller begins, repeats, completes and cancels one. */
export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  await level(bench);
  const shared = await open(bench, 401);
  for (const [index, [name, { may }]] of Object.entries(fixture.callers).entries()) {
    const by = name as CallerName;
    const own = await stored(bench, 410 + index, { buyerAccountId: accounts.owner, ...quoted });
    const manages = may?.some((permission) => ["orders.manage", "guest-checkout.manage"].includes(permission));
    const refused = !may ? "error,authentication_required" : manages ? null : "error,authorization_forbidden";
    for (const act of Object.keys(acts) as Act[]) {
      const of = act === "begin" ? "" : act === "cancel" ? own : shared;
      const title = `${act} by ${name}`;
      const answers = await compare.same(title, 200, asks(bench, act, { of, by }));
      const told = codes(answers.native);
      const right = refused ? told === refused : [unpaid, canceled, missing].includes(told);
      compare.note(title, right ? null : `is ${told}`);
      // Whoever is let in under one profile does not come with another.
      const elsewhere = asks(bench, act, { of, by, from: profiles.other, how: { by: "ed25519" } });
      await compare.same(`${title} elsewhere`, name.includes("agent") ? 403 : 200, elsewhere);
    }
    const plain = { ...bare(bench, "begin", { by }), headers: fixture.callers[by].headers };
    await compare.same(`${name} without a platform`, 400, plain);
  }
  await same(bench, "a checkout of its buyer", 200, asks(bench, "say", { of: shared }), unpaid);
  const only = asks(bench, "begin", { by: "owner", from: profiles.searching });
  await same(bench, "a platform that only searches", 200, only, "error,capabilities_incompatible");
  await sameKeys(bench, "the keys of every caller", 20);
}

const forged = "HTTP Message Signature verification failed.";
const undated = "Signature-Input must include a valid created timestamp.";
const unnamed = "Signature-Input must include keyid.";
const unlabelled = "Signature header did not include the declared signature label.";
const otherBody = "Content-Digest did not match the request body.";
const cover = (names: string) => `Signature-Input must cover ${names} for signed UCP writes.`;
const lacks = (names: string) => `Missing required UCP signed request header(s): ${names}.`;

/** What is wrong with a signature, and what is said of it. */
const wrong = (): readonly (readonly [name: string, how: Signing, why: string])[] => [
  ["with another key", { by: "p384", as: "p256" }, forged],
  ["with a key of another kind", { by: "rsa", as: "ed25519" }, forged],
  ["with the second key of a name", { by: "rsa", as: "p256" }, forged],
  ["for another checkout", { sentTo: `${checkouts}/${sessionId(452)}` }, forged],
  ["under another key", { after: { "idempotency-key": "another" } }, forged],
  ["with a header nobody sent", { more: ["x-nothing"] }, forged],
  [
    "with a key nobody has",
    { as: "nobody" },
    "No signing key matched the UCP-Agent profile and Signature-Input keyid.",
  ],
  ["with a key without a name", { as: "" }, unnamed],
  [
    "400 seconds ago",
    { created: now() - 400 },
    "Signature-Input created timestamp is outside the allowed freshness window.",
  ],
  ["in 400 seconds", { created: now() + 400 }, "Signature-Input created timestamp is too far in the future."],
  ["at no time", { created: null }, undated],
  ["some time", { created: "soon" }, undated],
  ["in part of a second", { created: `${now()}.5` }, undated],
  ["at a time beyond counting", { created: "9".repeat(20) }, undated],
  ["without its key", { covers: ["@method", "@path", "content-digest"] }, cover("idempotency-key")],
  ["without its path and method", { covers: ["content-digest", "idempotency-key"] }, cover("@method, @path")],
  ["without anything", { covers: [] }, cover("@method, @path, content-digest, idempotency-key")],
  ["under another label", { under: "sig2" }, unlabelled],
  ["with a signature of nothing", { after: { signature: "sig1=::" } }, unlabelled],
  ["for another body", { body: "{}" }, otherBody],
  ["with another digest", { after: { "content-digest": "sha-512=:AAAA:" } }, otherBody],
  ["in words", { after: { "signature-input": "sig1" } }, unnamed],
  ["without a signature", { without: ["signature"] }, lacks("Signature")],
  ["without saying how", { without: ["signature-input"] }, lacks("Signature-Input")],
  ["without a digest", { without: ["content-digest"] }, lacks("Content-Digest")],
  [
    "without any of it",
    { without: ["signature", "signature-input", "content-digest"] },
    lacks("Signature-Input, Signature, Content-Digest"),
  ],
];

/** Whether the platform signed it is settled first, whatever else there is to say. */
export async function signatures(bench: Bench) {
  const { compare } = bench;
  await level(bench);
  await forget(bench);
  const n = await open(bench, 451);
  await open(bench, 452);
  const say = (how: Signing, more: Asking = {}) => asks(bench, "say", { of: n, how, ...more });
  for (const by of ["p256", "p384", "ed25519", "rsa"] as const)
    await same(bench, `signed with ${by}`, 200, say({ by }), unpaid);
  for (const [name, how] of [
    ["with more than it has to", { more: ["@authority", "@query", "ucp-agent"] }],
    ["200 seconds ago", { created: now() - 200 }],
    ["in 200 seconds", { created: now() + 200 }],
    // Only the path is signed.
    ["for the same path with a query", { sentTo: `${checkouts}/${sessionId(n)}?a=1` }],
  ] as const satisfies readonly (readonly [string, Signing])[])
    await same(bench, `signed ${name}`, 200, say(how), unpaid);
  const plain = bare(bench, "say", { of: n });
  const search = signed({ ...plain, path: `${plain.path}?a=1&b=%20` }, fresh(), { more: ["@query"] });
  await same(bench, "signed with its query", 200, search, unpaid);
  // This host leaves a curve it does not read to the TypeScript API, which does.
  await same(bench, "signed with p521", 200, say({ by: "p521" }), unpaid, relay);
  const right = await keptKeys(bench);

  for (const [name, how, why] of wrong()) {
    const answers = await same(bench, `signed ${name}`, 400, say(how), unsigned);
    found(bench, `signed ${name}`, words(answers), why);
  }
  const own = asks(bench, "say", { of: n, by: "owner", from: profiles.other });
  await same(bench, "signed with the key of another platform", 400, own, unsigned);
  await same(bench, "signed with a key that is none", 400, say({ as: "of another curve" }), unsigned, relay);
  // Each has to be signed, and its key is looked for after that.
  for (const act of Object.keys(acts) as Act[]) {
    const of = act === "begin" ? "" : n;
    const another = asks(bench, act, { of, how: { by: "p384", as: "p256" } });
    await same(bench, `${act}, signed by another`, 400, another, unsigned);
    await same(
      bench,
      `${act} without a key`,
      400,
      asks(bench, act, { of, key: null }),
      "error,idempotency_key_required",
    );
  }
  found(bench, "the keys of what nobody signed", await keptKeys(bench), right);
  // Node reads base64 that is not written as it should be.
  const { headers = {}, ...rest } = say({});
  const odd = { ...rest, headers: { ...headers, signature: headers["signature"]!.replace(/:$/u, "!!:") } };
  await compare.same("signed in odd base64", 200, odd, relay);
  await sameKeys(bench, "the keys of what was signed", 8);
}

/** One checkout for each key, whichever host is asked, and never another under the same one. */
export async function repeats(bench: Bench) {
  const { compare, databases } = bench;
  await level(bench);
  const key = fresh();
  const first = await same(bench, "a checkout", 200, asks(bench, "begin", { key }), unpaid);
  for (const door of [...doors, ...doors]) {
    const again = await same(bench, `it again, ${door}`, 200, asks(bench, "begin", { key }), unpaid, { door });
    found(bench, `it again, ${door}`, idOf(again), idOf(first));
    const other = asks(bench, "begin", { key, body: lines(line("plain", 2)) });
    await same(bench, `another under its key, ${door}`, 409, other, conflict, { door });
    // The same JSON in other text is another body.
    const spaced = asks(bench, "begin", { key, body: `${JSON.stringify(lines(line("plain")))} ` });
    await same(bench, `it in other text, ${door}`, 409, spaced, conflict, { door });
  }
  for (const side of sides) {
    const stream = `checkout.session-${idOf(first, side)}`;
    found(bench, `the beginnings on ${side}`, await events(bench, side, stream, "checkout.session.started"), 1);
  }
  const said = asks(bench, "say", { key, of: idOf(first) });
  found(
    bench,
    "said again under its key",
    idOf(await same(bench, "said again under its key", 200, said, unpaid)),
    idOf(first),
  );
  // Another account has keys of its own.
  const theirs = asks(bench, "begin", { key, by: "stranger" });
  const person = await same(bench, "a key of another account", 200, theirs, unpaid);
  compare.note("a key of another account", idOf(person) === idOf(first) ? "is the same checkout" : null);
  // Another platform has too, but the buyer's own attempt is the same for both.
  const platform = asks(bench, "begin", { key, by: "owner", from: profiles.other, how: { by: "ed25519" } });
  const elsewhere = await same(bench, "a key of another platform", 200, platform, unpaid);
  found(bench, "a key of another platform", idOf(elsewhere), idOf(first));
  // What was refused frees its key.
  const freed = fresh();
  await same(bench, "one that is refused", 200, asks(bench, "begin", { key: freed, body: lines() }), several);
  await same(bench, "one after it", 200, asks(bench, "begin", { key: freed }), unpaid);
  await same(bench, "a long key", 200, asks(bench, "begin", { key: "k".repeat(1_000) }), unpaid);
  await sameKeys(bench, "the keys of repeats", 5);

  // The attempt of its buyer outlives what the platform keeps.
  const once = await same(bench, "it once more, long after", 200, asks(bench, "begin", { key }), unpaid);
  found(bench, "it once more, long after", idOf(once), idOf(first));
  await forget(bench);
  const other = asks(bench, "begin", { key, body: lines(line("other")) });
  const late = await compare.same("another under its key, long after", 200, other);
  found(bench, "another under its key, long after", codes(late.native).startsWith("error"), true);
  await forget(bench);

  const waits = "status = 'pending', response = NULL, updated_at = now() - interval";
  for (const [name, change, wanted] of [
    ["under way", `${waits} '100 seconds'`, underWay],
    ["that never ended", `${waits} '121 seconds'`, unknown],
    ["without an answer", "response = NULL", unknown],
    ["of almost a week ago", "updated_at = now() - interval '167 hours'", null],
    ["of a week ago", "updated_at = now() - interval '7 days'", "error,idempotency_key_too_old"],
  ] as const) {
    const key = fresh();
    await same(bench, `one ${name}, at first`, 200, asks(bench, "begin", { key }), unpaid);
    for (const side of sides) await databases.control().query(`UPDATE ${keysOf(side)} SET ${change}`);
    for (const door of doors) {
      const again = asks(bench, "begin", { key });
      await same(bench, `one ${name}, ${door}`, wanted === null ? 200 : 409, again, wanted ?? unpaid, { door });
      const other = asks(bench, "begin", { key, body: lines(line("other")) });
      await same(bench, `another than one ${name}, ${door}`, 409, other, conflict, { door });
    }
    await forget(bench);
  }
}

/** What an agent may say a checkout is of. */
export async function bodies(bench: Bench) {
  await level(bench);
  const n = await open(bench, 461);
  const shape = "error,invalid_request";
  const count = "error,invalid_quantity";
  const unit = "error,quantity_unit_mismatch";
  const plain = listing(wares.plain);
  for (const [name, body, wanted] of [
    ["nothing", {}, shape],
    ["null", "null", shape],
    ["a list", [], shape],
    ["a text", '"x"', shape],
    ["a checkout by name", { id: sessionId(n), ...lines(line("plain")) }, shape],
    ["lines that are none", { line_items: {} }, shape],
    ["a line that is null", lines(null), shape],
    ["a line of no item", lines({ quantity: 1 }), shape],
    ["an item of spaces", lines(line("plain", 1, { item: { id: " \ufeff" } })), shape],
    ["an item in spaces", lines(line("plain", 1, { item: { id: ` ${plain}\n`, more: 1 } })), unpaid],
    ["more in a line", lines(line("plain", 1, { more: {}, quantity_unit: { unit: "C62", scale: 0 } })), unpaid],
    ["a quantity of 1.0", `{"line_items":[{"item":{"id":"${plain}"},"quantity":1.0}]}`, unpaid],
    ["no quantity", lines(line("plain", null)), count],
    ["nothing of it", lines(line("plain", 0)), count],
    ["less than nothing", lines(line("plain", -1)), count],
    ["half of it", lines(line("plain", 0.5)), count],
    ["a quantity in a text", lines(line("plain", "1")), count],
    ["kilograms", lines(line("plain", 1, { quantity_unit: { unit: "KGM", scale: 0 } })), unit],
    ["tenths", lines(line("plain", 1, { quantity_unit: { unit: "C62", scale: 1 } })), unit],
    ["a unit that is null", lines(line("plain", 1, { quantity_unit: null })), unit],
  ] as const) {
    await same(bench, `one of ${name}`, 200, asks(bench, "begin", { body }), wanted);
    await same(bench, `one said to be of ${name}`, 200, asks(bench, "say", { of: n, body }), wanted);
  }
  for (const [name, body, begun] of [
    ["no line", lines(), several],
    ["the card twice", lines(line("plain"), line("plain")), several],
    ["two of it", lines(line("plain", 2)), unpaid],
    ["another card", lines(line("other")), unpaid],
  ] as const) {
    await same(bench, `one of ${name}`, 200, asks(bench, "begin", { body }), begun);
    await same(bench, `one said to be of ${name}`, 200, asks(bench, "say", { of: n, body }), fixed);
  }
  // What does not read as JSON here is left to the TypeScript API, which may read it.
  for (const [name, body, wanted] of [
    ["no JSON", "{", shape],
    ["no body", "", shape],
    ["half a letter", `{"line_items":[{"item":{"id":"\\ud800"},"quantity":1}]}`, null],
  ] as const) {
    const answers = await bench.compare.same(`one of ${name}`, 200, asks(bench, "begin", { body }), relay);
    if (wanted) found(bench, `one of ${name}`, codes(answers.native), wanted);
  }
  // Nobody reads what comes with the other two.
  await same(bench, "one completed with no JSON", 200, asks(bench, "complete", { of: n, body: "{" }), unpaid);
  await sameKeys(bench, "the keys of bodies", 8);
}

/** What there is of a card decides whether an agent begins with it. */
export async function begun(bench: Bench) {
  const { compare, sync } = bench;
  await level(bench);
  const gone = "error,item_unavailable";
  for (const [name, body, wanted] of [
    ["of a card", lines(line("plain")), unpaid],
    ["of forty", lines(line("plain", 40)), unpaid],
    ["of more than there are", lines(line("plain", 41)), gone],
    ["of another seller", lines(line("other", 3)), unpaid],
    ["of what is cheaper elsewhere", lines(line("cheaper")), unpaid],
    ["of the cheaper one", lines(line("cheaper", 1, { item: { id: listing(lessAt) } })), unpaid],
    ["of what is paused", lines(line("draft")), gone],
    ["of what nobody offers", lines(line("unsold")), gone],
    ["of no Listing", lines(line("plain", 1, { item: { id: "nowhere" } })), gone],
    ["of what costs more by now", lines(line("dearer")), null],
    ["of what is gone by now", lines(line("gone")), null],
    ["of two cards", lines(line("plain"), line("other")), several],
  ] as const) {
    const title = `a checkout ${name}`;
    const answers = await compare.same(title, 200, asks(bench, "begin", { body }));
    if (wanted !== null) found(bench, title, codes(answers.native), wanted);
    const of = idOf(answers);
    if (!of) continue;
    const { headers } = bare(bench, "say", { of });
    await compare.same(`${title}, read`, 200, { path: `${checkouts}/${of}`, headers });
    await compare.same(`${title}, said again`, 200, asks(bench, "say", { of, body }));
    await compare.same(`${title}, completed`, 200, asks(bench, "complete", { of }));
  }
  // Two keys are two checkouts of the same card.
  const one = await same(bench, "one of two", 200, asks(bench, "begin"), unpaid);
  const two = await same(bench, "the other of two", 200, asks(bench, "begin"), unpaid);
  compare.note("the checkouts of two keys", idOf(one) === idOf(two) ? "are one" : null);
  await sync();
  await same(bench, "one whose page is there", 200, asks(bench, "complete", { of: idOf(one) }), unpaid);
  await same(bench, "one that is given up", 200, asks(bench, "cancel", { of: idOf(two) }), canceled);
  await sameKeys(bench, "the keys of beginnings", 10);
}

/** How far a checkout is decides what may still be done with it. */
export async function states(bench: Bench) {
  const { compare, sync } = bench;
  await level(bench);
  const paid = fact("payment-started", { paymentId: id("pay", 601), recordedAt: later });
  const offered = fact("offer-submitted", { offerId: id("ofr", 601), recordedAt: later });
  const past = { handoffExpiresAt: ago(hour) };
  const mine = { caller: accounts.owner };
  // What becomes of each: said again, completed and then cancelled.
  for (const [n, name, change, more, wanted] of [
    [501, "that has holds", {}, [], [unpaid, unpaid, canceled]],
    [502, "that is over", past, [], [expired, expired, canceled]],
    [503, "that is cancelled", {}, [cancelled()], [canceled, canceled, canceled]],
    [504, "that is cancelled and over", past, [cancelled()], [canceled, canceled, canceled]],
    [505, "that is ordered", {}, [ordered()], [null, null, null]],
    [506, "that is ordered and over", past, [ordered()], [null, null, null]],
    [507, "that is paid", {}, [paid], [null, null, null]],
    [508, "whose Offer is made", {}, [offered], [null, null, null]],
    [509, "that cannot be told of", { fulfillmentPreviewSnapshot: untold }, [], [null, null, null]],
  ] as const) {
    await held(bench, n, [{}], { ...mine, change: { ...quoted, ...change }, more });
    for (const [at, act] of (["say", "complete", "cancel", "cancel"] as const).entries()) {
      const title = `${act} of a checkout ${name}${at === 3 ? ", again" : ""}`;
      const right = wanted[Math.min(at, 2)] ?? null;
      const body = act === "say" ? lines(line("kept")) : undefined;
      const answers = await compare.same(title, right === expired ? 400 : 200, asks(bench, act, { of: n, body }));
      if (right !== null) found(bench, title, codes(answers.native), right);
    }
    const [there, here] = await Promise.all(sides.map((side) => events(bench, side, holdStream(n), released)));
    found(bench, `the releases of a checkout ${name}`, here, there);
  }
  await ends(bench, "a checkout that has holds", 501, 1, 1);
  await ends(bench, "a checkout that is ordered", 505, 0, 0);
  // Inventory's list does not show the hold yet, so nothing is let go and the checkout stays.
  await held(bench, 521, [{}], { ...mine, change: quoted, isSeen: false });
  await compare.same("a cancel before the hold is seen", 200, asks(bench, "cancel", { of: 521 }));
  await ends(bench, "a cancel before the hold is seen", 521, 0, 0);
  await sync("inventory");
  await same(bench, "a cancel once the hold is seen", 200, asks(bench, "cancel", { of: 521 }), canceled);
  await ends(bench, "a cancel once the hold is seen", 521, 1, 1);

  const shape = "error,invalid_request";
  await stored(bench, 522, { buyerAccountId: accounts.stranger, ...quoted });
  for (const act of ["say", "complete", "cancel"] as const)
    for (const [name, of, wanted] of [
      ["one nobody began", 599, missing],
      ["one of another", 522, missing],
      ["a name too short", "chk_1", shape],
      ["an odd name", "%F0%9F%90%89", shape],
    ] as const)
      await same(bench, `${act} of ${name}`, 200, asks(bench, act, { of }), wanted);
  await ends(bench, "a cancel by another", 522, 0, 0);
  await sync();
  await sameKeys(bench, "the keys of states", 10);
}

/** An agent let in to manage checkouts may complete and cancel without a signature. Then nothing changes. */
export async function unsignedOnes(bench: Bench) {
  const { compare } = bench;
  await level(bench);
  const n = await held(bench, 531, [{}], { caller: accounts.owner, change: quoted });
  await stored(bench, 532, { buyerAccountId: accounts.owner, ...quoted, handoffExpiresAt: ago(hour) });
  const before = await keptKeys(bench);
  const forbidden = "error,authorization_forbidden";
  for (const act of ["complete", "cancel"] as const) {
    for (const [by, status, wanted] of [
      [seller, 200, unpaid],
      ["agent that sells for one whose email is not verified", 200, null],
      ["agent", 403, forbidden],
      ["owner", 403, forbidden],
      ["checkout guest", 403, forbidden],
      ["nobody", 401, "error,authentication_required"],
    ] as const) {
      const title = `${act} without a signature by ${by}`;
      const answers = await compare.same(title, status, bare(bench, act, { of: n, by }));
      if (wanted) found(bench, title, codes(answers.native), wanted);
      const keyed = bare(bench, act, { of: n, by, headers: { "idempotency-key": "unsigned" } });
      await compare.same(`${title}, with a key`, status, keyed);
      // Whoever says anything of a signature has to have one.
      for (const name of ["signature", "signature-input", "content-digest"]) {
        const tried = bare(bench, act, { of: n, by, headers: { [name]: "x" } });
        await same(bench, `${title}, with ${name}`, 400, tried, unsigned);
      }
    }
    await compare.same(`${act} of one that is over, without a signature`, 200, bare(bench, act, { of: 532 }));
    await same(bench, `${act} of none, without a signature`, 200, bare(bench, act, { of: 599 }), missing);
  }
  await same(bench, "begin without a signature", 400, bare(bench, "begin", {}), unsigned);
  await same(bench, "say without a signature", 400, bare(bench, "say", { of: n }), unsigned);
  await ends(bench, "a cancel without a signature", n, 0, 0);
  found(bench, "the keys of what nobody signed", await keptKeys(bench), before);
}

/** What the host leaves to the TypeScript API. */
export async function relayed(bench: Bench) {
  const { compare } = bench;
  await level(bench);
  const n = await open(bench, 561);
  const paged = asks(bench, "say", { of: n, headers: { origin: "https://shop.example" } });
  await compare.same("one for a page", 200, paged, relay);
  const body = lines(line("plain", 1, { more: "x".repeat(70_000) }));
  await compare.same("one that is long", 200, asks(bench, "say", { of: n, body }), relay);
  const plain = asks(bench, "say", { of: n });
  await compare.same("one with a slash", 404, { ...plain, path: `${plain.path}/` }, relay);
  await compare.same("one that is taken away", 404, { ...plain, method: "DELETE" }, relay);
  await forget(bench);
}

/** While nobody may check out, an agent begins nothing. It may still give up what it had begun. */
export async function closed(bench: Bench) {
  await level(bench);
  const n = await stored(bench, 541, { buyerAccountId: accounts.owner, ...quoted });
  await forget(bench);
  const api = await startTypeScriptApi(bench.databases.urls.typescript, false, false, undefined, false, true);
  try {
    await bench.restart({ CHASE_SETS_CHECKOUT_CLOSED: "true" });
    const { port } = bench.native();
    const compare = new Comparison(
      () => ({ typescript: { front: api.port, back: api.port }, native: { front: port, back: port } }),
      false,
    );
    const shut = "error,checkout_closed";
    for (const [act, wanted] of [
      ["begin", shut],
      ["say", shut],
      ["complete", shut],
      ["cancel", canceled],
    ] as const) {
      const ask = asks(bench, act, { of: act === "begin" ? "" : n });
      await same({ ...bench, compare }, `${act} while it is closed`, 200, ask, wanted);
    }
    compare.settle();
    found(bench, "the keys while it is closed", await keptKeys(bench), 1);
  } finally {
    await api.close();
    await bench.restart();
    await forget(bench);
  }
}

/** Whatever fails on the way may have been stored, so the key stays taken. A hold nobody could let go of is a refusal. */
export async function failures(bench: Bench) {
  const { compare, databases, hosts } = bench;
  await level(bench);
  const n = await held(bench, 571, [{}], { caller: accounts.owner, change: quoted });
  for (const [database, table, act, status] of [
    ["checkout", "event_store_events", "begin", 500],
    ["discovery", "discovery_market_listings", "begin", 500],
    ["checkout", "event_store_events", "cancel", 500],
    ["inventory", "event_store_events", "cancel", 200],
  ] as const) {
    const everywhere = async (sql: string) => {
      for (const side of sides) await databases.on(side, database).query(sql);
    };
    const title = `${act} without ${table} of ${database}`;
    const ask = asks(bench, act, { of: act === "begin" ? "" : n });
    await everywhere(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    const answers = await compare.same(title, status, ask);
    await everywhere(`ALTER TABLE ${table}_away RENAME TO ${table}`);
    const isUnknown = status === 500;
    found(bench, title, codes(answers.native), isUnknown ? unknown : "error,validation_failed");
    await same(bench, `${title}, again`, isUnknown ? 409 : 200, ask, isUnknown ? underWay : canceled);
  }
  await same(bench, "a cancel under another key", 200, asks(bench, "cancel", { of: n }), canceled);
  await ends(bench, "a cancel after failures", n, 1, 1);
  const isTold = hosts.logs().includes("Nobody knows what became of an agent's request.");
  compare.note("the log of what failed", isTold ? null : "says nothing of it");
  await forget(bench);
}

/** Everything stored on both sides. */
export async function kept(bench: Bench) {
  const { compare, databases, sync } = bench;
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
  ] as const) {
    const count = await compare.rows(name, (side) => databases.on(side, context), sql);
    compare.note(`${name} at all`, count > 0 ? null : "none");
  }
}

/** A grant makes so many changes of each kind in a minute. */
export async function limited(bench: Bench) {
  const { restart, compare } = bench;
  const n = await open(bench, 551);
  const ask = (act: Act, by = seller, how: Signing = {}) => asks(bench, act, { of: n, by, how });
  const alone = async (name: string, ask: Ask, status: number, wanted: string) =>
    found(bench, name, codes(await compare.alone(name, "native", ask, "front", status)), wanted);
  await restart({ AGENT_GRANT_WRITE_RATE_LIMIT_MAX: "2" });
  for (const _ of [1, 2, 3]) await alone("one nobody signed", ask("say", seller, { created: 1 }), 400, unsigned);
  for (const _ of [1, 2]) await alone("one under a limit of two", ask("say"), 200, unpaid);
  await alone("one over a limit of two", ask("say"), 429, often);
  await alone("another kind", ask("complete"), 200, unpaid);
  for (const _ of [1, 2, 3]) await alone("a person's", ask("say", "owner"), 200, unpaid);
  await restart({ AGENT_GRANT_WRITE_RATE_LIMIT_DISABLED: "true", AGENT_GRANT_WRITE_RATE_LIMIT_MAX: "1" });
  for (const _ of [1, 2, 3]) await alone("one without a limit", ask("say"), 200, unpaid);
  await restart({ UCP_SIGNATURE_CREATED_FRESHNESS_WINDOW_MS: "10000" });
  await alone("one of 20 seconds ago", ask("say", seller, { created: now() - 20 }), 400, unsigned);
  await restart();
  await forget(bench);
}

/** Many at once, half of them at either host, and hosts that die: each is carried out once. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  const [started, finished] = ["checkout.session.started", "checkout.command-attempt.completed"];
  const native = (name: string, ask: Ask, status: number, door: Door = "front") =>
    compare.alone(name, "native", ask, door, status);
  const one = asks(bench, "begin");
  const crowd = times(() => one);
  const answers = await atOnce(bench, "one key many times", [200, 409], crowd);
  const told = answers.filter(({ status }) => status === 200).map((answer) => answer.json<Told>().id);
  found(bench, "the checkouts of one key", new Set(told).size, 1);
  const stream = `checkout.session-${told[0]}`;
  found(bench, "the beginnings of one key", await events(bench, "native", stream, started), 1);
  const others = answers.filter(({ status }) => status === 409).map(codes);
  found(
    bench,
    "why the others wait",
    others.every((code) => code === underWay),
    true,
  );

  const mine = { caller: accounts.owner, change: quoted };
  const n = await held(bench, 581, [{}], mine);
  const cancels = times(() => asks(bench, "cancel", { of: n }));
  await atOnce(bench, "many cancels under keys of their own", [200], cancels);
  const last = await native("a cancel after many", asks(bench, "cancel", { of: n }), 200);
  found(bench, "a cancel after many", codes(last), canceled);
  found(bench, "the cancels of many", await events(bench, "native", streamOf(n), over), 1);
  found(bench, "the releases of many", await events(bench, "native", holdStream(n), released), 1);

  // The host dies before something is stored or as it is. Its key says that nobody knows, and another goes on.
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a checkout is stored`;
    const ask = asks(bench, "begin");
    await strike(bench, "checkout", name, ask, isStored ? committing(finished) : inserted(started), isStored);
    for (const door of doors)
      found(bench, `${name}, again`, codes(await native(`${name}, again`, ask, 409, door)), underWay);
    await databases
      .control()
      .query(`UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`);
    found(bench, `${name}, later`, codes(await native(`${name}, later`, ask, 409)), unknown);
    // Once the platform has forgotten it, the buyer's attempt finds what was stored.
    await databases.control().query(`DELETE FROM ${keysOf("native")}`);
    const { id: opened } = (await native(`${name}, long after`, ask, 200)).json<Told>();
    const begun = await events(bench, "native", `checkout.session-${opened}`, started);
    found(bench, `${name}, the beginnings`, begun, 1);
  }
  for (const [n, name, where, write, isStored] of [
    [591, "before a hold is let go", "inventory", inserted(released), false],
    [592, "as a cancel is stored", "checkout", committing(over), true],
  ] as const) {
    await held(bench, n, [{}], mine);
    await strike(bench, where, name, asks(bench, "cancel", { of: n }), write, isStored);
    const again = await native(`${name}, again`, asks(bench, "cancel", { of: n }), 200);
    found(bench, `${name}, again`, codes(again), canceled);
    found(bench, `${name}, the releases`, await events(bench, "native", holdStream(n), released), 1);
    found(bench, `${name}, the cancels`, await events(bench, "native", streamOf(n), over), 1);
  }
  await forget(bench);
}

/** No log holds a token, a key nor what somebody buys. */
export async function logs({ compare, fixture, hosts }: Bench) {
  const counted = ["signed_write_rejected", "signature_verification_failed", "idempotency", "operations"];
  const names = counted.map((name) => `chase_sets_ucp_${name}_total`);
  await until(() => names.every((name) => hosts.exported().includes(name)));
  const said = [
    "ucp.signed_write.rejected",
    "ucp.signature_verification.failed",
    "ucp.idempotency.replayed",
    "ucp.idempotency.conflict",
    "ucp.operation.completed",
    "ucp.agent_guardrail.triggered",
  ];
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), said],
    ["what was exported", hosts.exported(), names],
  ] as const) {
    for (const word of told) compare.note(name, text.includes(word) ? null : `does not hold ${word}`);
    for (const secret of [...fixture.secrets, "agent-key-", listing(wares.plain)])
      compare.note(name, text.includes(secret) ? `holds ${secret.slice(0, 6)}` : null);
  }
}
