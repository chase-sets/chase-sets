import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { keysOf, sameKept, throwAway } from "./agent-call-logs";
import { busy, expected, same, say, told, wrong } from "./agent-calls";
import { forget as forgetKeys, sameKeys } from "./agent-kept-keys";
import { during, minted, throughMemberships } from "./agent-operators";
import {
  content,
  freed,
  internal,
  invalid,
  is,
  nobody,
  statusOf,
  unavailable,
  underSettings,
  without,
} from "./agent-reads";
import { atOnce, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike } from "./collections-failures";
import type { Answer, Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { unlogged as ofChanges } from "./inventory-adjustments";
import { batches, batchId } from "./inventory-files";
import { locations } from "./inventory-fixtures";
import { plain } from "./inventory-import-commits";
import { count } from "./inventory-locations";
import { single } from "./inventory-reads";
import { stockEvents } from "./inventory-receipts";
import { arrive, cardId, streamOf, unlogged as ofCards } from "./inventory-recovered";
import { contextOf, event, stock, stockUp } from "./inventory-stock";
import { card, cards, item, product, raw, type Row } from "./inventory-words";
import { slowly } from "./slow-commits";
import { context as by } from "./user-history";

type Headers = Readonly<Record<string, string>>;

const context = "inventory";
const adjust = "inventory.adjust-item";
const add = "inventory.add-stock";
const create = "inventory.create-import-batch";
const commit = "inventory.commit-import-batch";
const identify = "inventory.identify-recovered-item";
const inspect = "inventory.inspect-recovered-item";
const review = "inventory.require-recovered-item-authenticity-review";
const complete = "inventory.complete-recovered-item-authenticity-review";
const authorize = "inventory.record-recovered-item-disposition-authority";
const decide = "inventory.decide-recovered-item-disposition";
const value = "inventory.record-recovered-item-value";
const correct = "inventory.correct-recovered-item-source";
const merge = "inventory.merge-recovered-item";

/** What somebody agrees to, in the words of each. */
const sentences = {
  [adjust]: "Adjust Inventory Item.",
  [add]: "Add Stock.",
  [create]: "Create Inventory Import Batch.",
  [commit]: "Commit Inventory Import Batch.",
  [identify]: "Identify Recovered Item.",
  [inspect]: "Inspect Recovered Item.",
  [review]: "Require Recovered Item Authenticity Review.",
  [complete]: "Complete Recovered Item Authenticity Review.",
  [authorize]: "Record Recovered Item Disposition Authority.",
  [decide]: "Decide Recovered Item Disposition.",
  [value]: "Record Recovered Item Value.",
  [correct]: "Correct Recovered Item Source.",
  [merge]: "Merge Recovered Item.",
} as const;
type Change = keyof typeof sentences;
const changes = Object.keys(sentences) as readonly Change[];
const ofSellers = [adjust, add, create, commit] as const satisfies readonly Change[];
const ofOperators = changes.filter((tool) => !(ofSellers as readonly Change[]).includes(tool));
/** These are told that somebody agrees beside what they are given, and not in it. */
const besides: ReadonlySet<Change> = new Set([adjust, add, create]);

const operator = "platform admin";
const doors = ["front", "back"] as const satisfies readonly Door[];
const another = "MCP tool accountId must match the authenticated actor account.";
const unknown =
  "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
const inProgress = "A matching MCP tool call is already in progress. Retry later.";
const overtaken = "Expected stream version does not match current version.";
const unnamed = "A caller-created Inventory mutation attempt is required.";
/** Said of a change that answers for its own key, before Inventory looks at it. */
const noKey = "Owner-authoritative tools require a canonical UUIDv4 idempotency key.";
const noSource = "Unsupported inventory import source.";
const otherwise = "Inventory mutation attempt conflicts with its accepted intent.";
const noItem = "Inventory item not found.";
const noPlace = "Storage location not found.";
const noBatch = "Import batch not found.";
const noCard = "Recovered item must exist first.";

const [reason, note] = ofChanges;
const [photo, signed] = ofCards;
const of = (n: number, quantityDelta: number, more: Row = {}): Row => ({
  inventoryItemId: item(n),
  quantityDelta,
  reason,
  ...more,
});
/** A sale the orders give way to. */
const honors = { collisionMode: "honor-offline", confirmSellerCannotFulfill: true };
const line = (n: number, quantity: number, more: Row = {}): Row => ({
  catalogItemId: card(n),
  selectedOptions: n === cards.whole || n === cards.awaiting ? raw : [],
  quantity,
  ...more,
});
const inOne = (lines: readonly Row[], more: Row = {}): Row => ({
  storageLocationId: id("loc", locations.side),
  lines,
  ...more,
});
const total = (totalAmount: string) => ({ kind: "actual", currencyCode: "USD", totalAmount });

const known = {
  catalogItemId: card(cards.plain),
  productId: product(cards.plain),
  selectedOptions: [{ dimensionId: " form ", optionId: "raw" }],
};
const proceeds = {
  recoveryId: "rec_1",
  recoveryType: "resale-proceeds",
  grossAmount: " 12.5",
  costAmount: "0",
  currencyCode: "usd",
  policyVersion: "v1",
};
/** What each action takes beside the card and its evidence. */
const actions: Readonly<Partial<Record<Change, Row>>> = {
  [identify]: known,
  [inspect]: { conditionGrade: "nm" },
  [review]: { policyVersion: "v1", reasonCode: "high-value" },
  [complete]: { outcome: "authentic", reviewReference: "rev_1" },
  [authorize]: {
    legalOwner: "platform",
    authorityKind: "terms-acceptance",
    allowedDispositions: ["platform-resale", "platform-resale", "return-to-buyer"],
    policyVersion: "v1",
  },
  [decide]: { disposition: "lost-unresolved", policyVersion: "v1", reasonCode: "high-value" },
  [value]: proceeds,
  [correct]: { correctedReturnShipmentId: "rsh_1", reason: signed },
  [merge]: { canonicalRecoveredItemId: cardId(1), reason: signed },
};
const about = (tool: Change, n: number | string, more: Row = {}): Row => ({
  id: typeof n === "string" ? n : cardId(n),
  evidenceReferences: [` ${photo} `, photo, "", signed],
  ...actions[tool],
  ...more,
});
/** Each with arguments that fit, about nothing that is there. */
const ofNothing = Object.fromEntries(changes.map((tool) => [tool, about(tool, "rcv_nobody")])) as unknown as Record<
  Change,
  Row
>;
ofNothing[adjust] = of(9_999, -1);
ofNothing[add] = { ...inOne([line(cards.plain, 1)]), storageLocationId: id("loc", 9_999) };
ofNothing[create] = { sourceKey: "other", quantityMode: "add", csvText: "sellerSku\nA-1" };
ofNothing[commit] = { batchId: batchId(9_999), reason };
const nothingThere = (tool: Change) =>
  ({ [adjust]: noItem, [add]: noPlace, [create]: noSource, [commit]: noBatch })[tool as string] ?? noCard;

let last = 0;
const next = () => `7b3f0c52-6d1e-4f8a-9b47-${String((last += 1)).padStart(12, "0")}`;

/** All that is sent for a change under this name. What is given stands over what would be said for it. */
const whole = (tool: Change, name: string, accountId: string, given: Row): Row => ({
  ...(ofOperators.includes(tool) ? {} : { accountId }),
  idempotencyKey: name,
  ...(besides.has(tool) ? {} : { confirmed: true }),
  confirmationText: sentences[tool],
  ...given,
});
const send = (tool: Change, args: Row, headers: Headers, confirmed = true): Ask =>
  say(
    "tools/call",
    {
      name: tool,
      arguments: args,
      ...(besides.has(tool) ? { confirmation: { confirmed, text: sentences[tool] } } : {}),
    },
    headers,
  );
const accountOf = (name: CallerName) =>
  name === "stranger" ? accounts.stranger : name === operator ? accounts.platform : accounts.owner;
const whoseIs = (tool: Change): CallerName => (ofOperators.includes(tool) ? operator : "owner");
type Sent = Readonly<{ name?: string; caller?: CallerName }>;
/** One change under a name of its own. */
function asks({ fixture }: Bench, tool: Change, given: Row, { name = next(), caller = whoseIs(tool) }: Sent = {}) {
  return send(tool, whole(tool, name, accountOf(caller), given), fixture.callers[caller].headers);
}

let asked = 0;
/**
 * Asks for a change, and again at the other host. `wanted` is what it tells, the words it is refused in, or null for a
 * refusal in whatever words both have. As many events are `stored`, or null for some. The second answer is the first,
 * and nothing more is stored.
 */
async function change(
  bench: Bench,
  name: string,
  tool: Change,
  given: Row,
  wanted: Row | string | null,
  stored: number | null = wanted === null || typeof wanted === "string" ? 0 : 1,
  sent: Sent = {},
) {
  const ask = asks(bench, tool, given, sent);
  const here = doors[(asked += 1) % 2]!;
  const before = await count(bench);
  const answers = await same(bench.compare, name, 200, ask, { door: here });
  const after = await count(bench);
  if (stored !== null) is(bench, `${name}: its events`, after - before, stored);
  else if (after === before) bench.compare.note(`${name}: its events`, "are none");
  const words = wrong(answers);
  if (wanted === null) {
    if (words === null || words.startsWith(internal)) bench.compare.note(name, `is told ${words}`);
  } else expected(bench, name, answers, typeof wanted === "string" ? wanted : null);
  if (typeof wanted === "object" && wanted !== null) {
    const says = content(answers) ?? {};
    for (const [part, its] of Object.entries(wanted)) is(bench, `${name}: its ${part}`, says[part], its);
  }
  const again = await same(bench.compare, `${name}, again`, 200, ask, { door: here === "front" ? "back" : "front" });
  is(bench, `${name}, again: what is told`, told(again.native), told(answers.native));
  is(bench, `${name}, again: its events`, (await count(bench)) - after, 0);
  // What was not stored took a place all the same.
  await held.align(bench, context);
  return answers;
}

/** Compares and throws away what both sides kept of the calls and, for what is not under a seller's name, of its keys. */
async function kept(bench: Bench, name: string, calls: number, keys: number) {
  await sameKept(bench, `what was kept of ${name}`, calls);
  await sameKeys(bench, `the keys of ${name}`, keys);
}

async function granted({ databases }: Bench) {
  const [membershipId, userId, accountId] = [id("mbr", 9), id("usr", 9), accounts.platform];
  const payload = { membershipId, userId, accountId, roleKey: "platform-admin" };
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.membership-${membershipId}`,
      expectedVersion: "any",
      context: by(userId),
      events: [{ eventType: "identity.membership.granted", payload }],
    });
}

/** Who may not is told so before anything is looked for, and nothing is there for who may. */
export async function everybody(bench: Bench) {
  await stockUp(bench);
  await arrive(bench);
  const before = await count(bench);
  for (const name of Object.keys(bench.fixture.callers) as CallerName[])
    for (const [what, tool, given] of [
      ...changes.map((tool) => [tool, tool, ofNothing[tool]] as const),
      ["a sale that orders give way to", adjust, { ...ofNothing[adjust], ...honors }],
    ] as const) {
      const its = `${what} for ${name}`;
      const isNobody = bench.fixture.callers[name].may === null;
      const isOperators = ofOperators.includes(tool);
      const status = isNobody ? 401 : isOperators ? 200 : statusOf(bench, name, "inventory.manage", "inventory:write");
      const answers = await same(bench.compare, its, status, asks(bench, tool, given, { caller: name }));
      if (isNobody) expected(bench, its, answers, nobody);
      else if (isOperators) expected(bench, its, answers, unavailable);
      else if (name === "owner") expected(bench, its, answers, nothingThere(tool));
      else if (wrong(answers) === null || wrong(answers)?.startsWith(internal))
        bench.compare.note(its, `says ${wrong(answers)}`);
    }
  is(bench, "the events of all of them", await count(bench), before);
  await held.align(bench, context);
  await kept(bench, "every caller", 200, 3);
  await granted(bench);
}

/** What does not fit a schema, what is not agreed to, and what an account may not. */
export async function misfits(bench: Bench) {
  for (const tool of changes) {
    const caller = whoseIs(tool);
    const { headers } = bench.fixture.callers[caller];
    const fits = whole(tool, next(), accountOf(caller), ofNothing[tool]);
    const needed = Object.keys(fits).filter((name) => !["selectedOptions", "confirmed", "csvText"].includes(name));
    for (const [name, given] of [
      ["more than it takes", { ...fits, more: 1 }],
      ["nothing", {}],
      ...needed.map((left) => [`no ${left}`, { ...fits, [left]: undefined }] as const),
      ...Object.keys(fits).map(
        (odd) => [`another kind of ${odd}`, { ...fits, [odd]: typeof fits[odd] === "number" ? "5" : 5 }] as const,
      ),
      ...Object.keys(fits).map((none) => [`null for its ${none}`, { ...fits, [none]: null }] as const),
    ] as const) {
      const its = `${tool} given ${name}`;
      const answers = await same(bench.compare, its, 200, send(tool, given, headers));
      if (!wrong(answers)?.startsWith(invalid)) bench.compare.note(its, `says ${wrong(answers)}`);
    }
    await change(bench, `${tool} with other words`, tool, { ...ofNothing[tool], confirmationText: "Yes." }, null);
    if (besides.has(tool)) {
      const its = `${tool} with no yes`;
      const answers = await same(
        bench.compare,
        its,
        200,
        send(tool, { ...fits, idempotencyKey: next() }, headers, false),
      );
      if (wrong(answers) === null) bench.compare.note(its, "is done");
      const said = { ...ofNothing[tool], confirmed: true };
      await change(bench, `${tool} with a yes in what it is given`, tool, said, nothingThere(tool));
    } else await change(bench, `${tool} with no yes`, tool, { ...ofNothing[tool], confirmed: false }, null);
    if (ofOperators.includes(tool)) continue;
    await change(bench, `${tool} of another`, tool, { ...ofNothing[tool], accountId: accounts.stranger }, another);
  }
  for (const [tool, name, given] of [
    [adjust, "half a card", { quantityDelta: 1.5 }],
    [adjust, "a reason nobody may choose", { reasonCode: "sold-external-channel" }],
    [adjust, "a choice nobody knows", { collisionMode: "both" }],
    [add, "a try", { dryRun: true }],
    [add, "a card that says more", { lines: [line(cards.plain, 1, { more: 1 })] }],
    [add, "half a card", { lines: [line(cards.plain, 0.5)] }],
    [add, "a cost of another kind", { cost: { kind: "free" } }],
    [create, "another way to count", { quantityMode: "subtract" }],
    [create, "no way to count", { quantityMode: "" }],
    [create, "rows that are an object", { parsedRows: {} }],
    [create, "a row that is null", { parsedRows: [null] }],
    [create, "a row without its number", { parsedRows: [{ values: {} }] }],
    [create, "half a row", { parsedRows: [{ rowNumber: 2.5, values: {} }] }],
    [create, "a row that says more", { parsedRows: [{ rowNumber: 2, values: {}, more: 1 }] }],
    [create, "a row with a list", { parsedRows: [{ rowNumber: 2, values: ["a"] }] }],
    [complete, "an outcome nobody knows", { outcome: "maybe" }],
    [authorize, "an owner nobody knows", { legalOwner: "me" }],
    [authorize, "what nobody can allow", { allowedDispositions: ["keep"] }],
    [decide, "what nobody can do", { disposition: "keep" }],
    [value, "a value nobody knows", { recoveryType: "found" }],
    [identify, "an option that says more", { selectedOptions: [{ dimensionId: "a", optionId: "b", more: 1 }] }],
    [identify, "evidence that is a number", { evidenceReferences: [5] }],
  ] as const) {
    const its = `${tool} given ${name}`;
    const answers = await same(bench.compare, its, 200, asks(bench, tool, { ...ofNothing[tool], ...given }));
    if (!wrong(answers)?.startsWith(invalid)) bench.compare.note(its, `says ${wrong(answers)}`);
  }
  const noTry = (what: string) => `dryRun is not supported for ${what} MCP writes yet.`;
  const isTry = { dryRun: true };
  await change(bench, "a change that is a try", adjust, { ...ofNothing[adjust], ...isTry }, noTry("inventory item"));
  const ofBatch = { ...ofNothing[commit], ...isTry };
  await change(bench, "a file that is a try", commit, ofBatch, noTry("inventory import batch"));
  const ofFile = { ...ofNothing[create], ...isTry, confirmed: true };
  await change(bench, "a new file that is a try", create, ofFile, noTry("inventory import batch"));
  await held.align(bench, context);
  await kept(bench, "misfits", 250, 1);
}

const toldOf = (n: number, version: number, quantityDelta: number, status = "adjusted"): Row => ({
  accountId: accounts.owner,
  id: item(n),
  inventoryItemId: item(n),
  version,
  status,
  resourceUri: `chase-sets://inventory/${accounts.owner}/items/${item(n)}`,
  quantityDelta,
});

/** More and less of an item, whether nobody waits for it or orders do. */
export async function adjusted(bench: Bench) {
  await stockUp(bench);
  let version = 1;
  for (const [name, delta, more] of [
    ["more", 3, {}],
    ["more that was found", 1, { reasonCode: "found", note: ` ${note}\u00a0` }],
    ["more with a blank note", 1, { note: " ", reasonCode: "intake" }],
    ["more that was bought on a day", 1, { acquisitionOccurredAt: "2026-02-01T10:00:00.120-05:30" }],
    ["more that was bought nobody knows when", 1, { acquisitionOccurredAt: "" }],
    ["less, and somebody agrees", -1, { confirmed: true }],
    ["less that is lost", -1, { reasonCode: "lost", note }],
    ["less, and orders are kept", -1, { collisionMode: "protect-orders", confirmSellerCannotFulfill: false }],
    ["less, to a sale", -2, honors],
    ["less, to a sale with its reason", -1, { ...honors, reasonCode: "sold-offline" }],
    ["less of an item beside spaces", -1, { inventoryItemId: ` ${item(stock.free)} `, reason: ` ${reason} ` }],
  ] as const)
    await change(bench, name, adjust, of(stock.free, delta, more), toldOf(stock.free, (version += 1), delta));

  const needsReason = "reason is required.";
  for (const [name, given, words] of [
    ["nothing", of(stock.free, 0), "quantityDelta must be a non-zero integer."],
    ["more than can be counted", of(stock.free, 1e300), "Inventory mutation quantity must be a safe integer."],
    [
      "a day for less",
      of(stock.free, -1, { acquisitionOccurredAt: "" }),
      "Stock reductions cannot claim an acquisition occurrence.",
    ],
    ["another kind of id", of(stock.free, 1, { inventoryItemId: "itm_1" }), "inventoryItemId must start with inv_."],
    ["no id", of(stock.free, 1, { inventoryItemId: " ", reason: " " }), "inventoryItemId must start with inv_."],
    ["a sale of more", of(stock.free, 1, honors), "Honor offline is only valid for stock reductions."],
    [
      "a sale nobody confirmed",
      of(stock.free, -1, { ...honors, confirmSellerCannotFulfill: false, reasonCode: "lost" }),
      "Honor offline requires explicit seller-cannot-fulfill confirmation.",
    ],
    [
      "a sale for another reason",
      of(stock.free, -1, { ...honors, reasonCode: "lost", reason: " " }),
      "Honor offline requires reasonCode sold-offline.",
    ],
    ["no reason", of(stock.free, -1, { reason: "\ufeff " }), needsReason],
    ["no reason for more", of(stock.free, 1, { reason: "" }), needsReason],
    ["a day nobody can read", of(stock.free, 1, { acquisitionOccurredAt: "yesterday" }), null],
    ["a day that is to come", of(stock.free, 1, { acquisitionOccurredAt: "2099-01-01T00:00:00Z" }), null],
    ["a reason only a return has", of(stock.free, 1, { reason: "return-restocked" }), null],
    ["more than there is", of(stock.free, -100), null],
    ["more than an item holds", of(stock.free, 2_147_483_647), null],
    ["an item nobody has", of(999, 1), noItem],
    ["an item of another", of(stock.ofStranger, 1), noItem],
    ["less of an item of another", of(stock.ofStranger, -1), noItem],
    ["an item with a hold nobody can read", of(stock.oddHold, 1), null],
    ["an item that keeps more than there is", of(stock.tooMuchHeld, -1), null],
    ["a card another item has in stock", of(stock.soldOut, 1), null],
  ] as const)
    await change(bench, `a change of ${name}`, adjust, given, words);
  for (const [name, words] of [
    [" ", null],
    ["once", noKey],
    ["0f8fad5b-d9cb-1a3b-8c1d-7072656d6961", noKey],
  ] as const)
    await change(bench, `a change named ${name}`, adjust, of(stock.free, 1), words, 0, { name });

  const collided = "hold-collision-recorded";
  version = 1;
  for (const [name, delta, more, status] of [
    ["less than is free", -1, {}, "adjusted"],
    ["more than is free", -5, {}, collided],
    ["to a sale, and the newest gives way", -1, honors, collided],
    ["to a sale of two", -2, { ...honors, note }, collided],
  ] as const) {
    const title = `less ${name}`;
    const wanted = toldOf(stock.promised, (version += 1), delta, status);
    const answers = await change(bench, title, adjust, of(stock.promised, delta, more), wanted, null);
    const hasPlan = content(answers)?.collision !== undefined;
    is(bench, `${title}: what is told of orders`, hasPlan, status === collided);
  }
  await change(
    bench,
    "all of it to a sale",
    adjust,
    of(stock.kept, -3, honors),
    toldOf(stock.kept, 2, -3, collided),
    null,
  );

  // One name is of one change, whoever asks for it and wherever.
  const name = next();
  const one = of(stock.held, 1, { note });
  await change(bench, "a change with a name", adjust, one, toldOf(stock.held, 2, 1), 1, { name });
  const spaced = { ...one, note: ` ${note}`, collisionMode: "protect-orders", confirmed: true };
  await change(bench, "the same in other words", adjust, spaced, toldOf(stock.held, 2, 1), 0, { name });
  const notTheirs = "Inventory mutation is not authorized.";
  for (const [what, tool, given, words, caller] of [
    ["for one more", adjust, of(stock.held, 2, { note }), otherwise, "owner"],
    ["for less", adjust, of(stock.held, -1, { note }), otherwise, "owner"],
    ["without its note", adjust, of(stock.held, 1), otherwise, "owner"],
    ["of another item", adjust, of(stock.free, 1, { note }), otherwise, "owner"],
    ["by a colleague", adjust, one, notTheirs, "manager"],
    ["by a stranger", adjust, one, notTheirs, "stranger"],
    ["for cards that are counted in", add, inOne([line(cards.plain, 1)]), otherwise, "owner"],
  ] as const)
    await change(bench, `the same name ${what}`, tool, given, words, 0, { name, caller });
  const before = await count(bench);
  const body = { quantityDelta: 1, reason, note };
  const route = bench.at(`${single(stock.held)}/adjustments`, "owner", {
    method: "POST",
    body,
    headers: { "Inventory-Mutation-Attempt": name },
  });
  for (const door of doors) await bench.compare.same(`the same name at its route, ${door}`, 200, route, { door });
  is(bench, "the same name at its route: its events", await count(bench), before);
  await bench.compare.same("what became of the name", 200, bench.at(`/mutation-attempts/${name}`, "owner"));
  await held.align(bench, context);
  await sameKept(bench, "what was kept of changes", 98);
}

type Line = Readonly<{ created: boolean }>;

/** Cards that are counted in, which begin an item or add to one. */
export async function countedIn(bench: Bench) {
  await stockUp(bench);
  const begins = async (name: string, given: Row, began: readonly boolean[] | string | null) => {
    const wanted = Array.isArray(began) ? { accountId: accounts.owner } : (began as string | null);
    const answers = await change(bench, `counting in ${name}`, add, given, wanted, Array.isArray(began) ? null : 0);
    if (!Array.isArray(began)) return;
    const lines = content(answers)?.lines as readonly Line[] | undefined;
    is(
      bench,
      `counting in ${name}: what is new`,
      lines?.map(({ created }) => created),
      began,
    );
  };
  const worth = (marketUnitAmount: string | null) => ({ marketUnitAmount });
  const each = { acquisitionCostAmount: " 12.5 ", acquisitionCostCurrencyCode: "USD" };
  const rate = { kind: "market-rate-v2", rateBps: 5_000, deductionCents: 30 };
  const one = line(cards.plain, 1);
  const place = (n: number) => id("loc", n);
  for (const [name, given, began] of [
    ["a card nobody has there", inOne([line(cards.plain, 2)]), [true]],
    ["the same before the worker saw it", inOne([line(cards.plain, 3)]), [false]],
    ["one card twice", inOne([line(cards.unnamed, 1), line(cards.unnamed, 2)]), [true, false]],
    ["cards for what each cost", inOne([line(cards.whole, 2), one], each), [false, false]],
    [
      "cards for a total by their value",
      inOne([line(cards.awaiting, 2, worth("1.50")), line(cards.plain, 1, worth(" 3 "))], { cost: total("10") }),
      [true, false],
    ],
    [
      "cards for a rate",
      inOne([line(cards.plain, 1, worth("2")), line(cards.unnamed, 1, worth(null))], { cost: rate }),
      [false, false],
    ],
    ["a card in a place beside spaces", inOne([one], { storageLocationId: ` ${place(locations.side)} ` }), [false]],
    ["no card", inOne([]), "Count in at least one card."],
    ["too many cards", inOne(Array.from({ length: 101 }, () => one)), "Count in at most 100 cards at a time."],
    [
      "a card nobody knows after one",
      inOne([one, line(999, 1)]),
      `Line 2 (${card(999)}): Catalog item not found. Nothing was added.`,
    ],
    ["none of a card", inOne([line(cards.plain, 0)]), null],
    ["a card without its options", inOne([line(cards.whole, 1, { selectedOptions: [] })]), null],
    ["cards at two costs", inOne([one], { ...each, cost: total("1") }), null],
    ["a cost below zero", inOne([one], { cost: total("-1") }), null],
    ["a value and no cost", inOne([line(cards.plain, 1, worth("1"))]), null],
    ["a rate of nobody knows what", inOne([one], { cost: rate }), null],
    ["an amount in no currency", inOne([one], { acquisitionCostAmount: "1" }), null],
    ["another kind of place", inOne([one], { storageLocationId: "shelf" }), "storageLocationId must start with loc_."],
    ["no card in no place", inOne([], { storageLocationId: "shelf" }), null],
    ["a place nobody has", inOne([one], { storageLocationId: place(999) }), noPlace],
    ["a place of another", inOne([one], { storageLocationId: place(locations.ofStranger) }), noPlace],
    ["a place that was put away", inOne([one], { storageLocationId: place(locations.left) }), null],
  ] as const)
    await begins(name, given, began);
  for (const [name, given, words] of [
    ["once", inOne([one]), noKey],
    [" ", inOne([one]), null],
    ["once", inOne([one], { storageLocationId: "shelf" }), null],
  ] as const)
    await change(bench, `counting in under ${JSON.stringify(name)}`, add, given, words, 0, { name });

  const name = next();
  const two = inOne([line(cards.plain, 2), line(cards.unnamed, 1)], { cost: total("5") });
  await change(bench, "cards with a name", add, two, { accountId: accounts.owner }, null, { name });
  for (const [what, tool, given, caller, words] of [
    ["in other words", add, { ...two, cost: total("5.0"), confirmed: true }, "owner", {}],
    ["for another cost", add, { ...two, cost: total("6") }, "owner", otherwise],
    ["for less of them", add, inOne([line(cards.plain, 2)], { cost: total("5") }), "owner", otherwise],
    ["by a colleague", add, two, "manager", "Inventory mutation is not authorized."],
    ["of an item", adjust, of(stock.free, 1), "owner", otherwise],
  ] as const)
    await change(bench, `the same name ${what}`, tool, given, words, 0, { name, caller });
  await bench.compare.same("what became of cards with a name", 200, bench.at(`/mutation-attempts/${name}`, "owner"));
  await held.align(bench, context);
  await sameKept(bench, "what was kept of cards", 60);
}

/** The platform keeps the name of a file that is put into stock, and Inventory keeps it too. */
const csv = "sellerSku,totalQuantity,Condition\nA-1,1,Near Mint\nB-2,2,";
const isNative = { sourceKey: "native-csv", quantityMode: "add" };
const aFile: Row = { ...isNative, csvText: csv };
const row = (rowNumber: number, values: Row = { sellerSku: "A-1", totalQuantity: "1" }) => ({ rowNumber, values });
const notRead = "Import source snapshot is invalid; reselect the source or reconcile this attempt.";
/** More columns than a row may have. */
const wide = Array.from({ length: 2_001 }, (_, n) => `c${n}`);
const noRow = "Import CSV must include at least one row.";
const live = "TCGplayer Id,Product Name,Condition,Total Quantity,Add to Quantity\n5001,Pikachu,Near Mint,3,0";
const ofLive = { sourceKey: "tcgplayer-csv", quantityMode: "replace" };
const ofEbay = (rows: string): Row => ({
  sourceKey: "ebay-csv",
  quantityMode: "add",
  csvText: `Item number,Variation details,Available quantity,ebayGrader,ebayCertificate\n${rows}`,
});

/** New files, whatever they are of and wherever their stock goes. */
export async function sentIn(bench: Bench) {
  const jobs = () => count(bench, "inventory_import_batch_jobs");
  const isTaken = { receiptVersion: 1, status: "accepted" };
  const name = next();
  let before = await jobs();
  const first = await change(bench, "a new file", create, aFile, isTaken, 0, { name });
  is(bench, "the work of a new file", (await jobs()) - before, 1);
  const crlf = { ...aFile, csvText: `\n${csv.replaceAll("\n", "\r\n")} `, sourceFilename: "b.csv", confirmed: true };
  const alike = await change(bench, "the same rows again", create, crlf, isTaken, 0, { name });
  is(bench, "the work of the same rows", content(alike)?.jobId, content(first)?.jobId);
  for (const [what, given, words, caller] of [
    ["with other rows", { ...aFile, csvText: `${csv}x` }, otherwise, "owner"],
    ["for another place", { ...aFile, defaultStorageLocationName: "main" }, otherwise, "owner"],
    ["by a colleague", aFile, null, "manager"],
    ["by a stranger", aFile, null, "stranger"],
  ] as const)
    await change(bench, `the name of a file ${what}`, create, given, words, 0, { name, caller });
  is(bench, "the work of one name", (await jobs()) - before, 1);

  before = await jobs();
  const files = [
    ["with spaces around what it says", { ...aFile, sourceKey: " native-csv ", sourceFilename: " " }],
    ["of no source", { ...aFile, sourceKey: " " }],
    ["that sets stock", { ...aFile, quantityMode: "replace" }],
    [
      "in rows",
      { ...isNative, parsedRows: [row(9), row(2, { a: "1", condition: "Played", "Seller SKU": "x" }), row(4, {})] },
    ],
    [
      "in rows, one with too many columns",
      { ...isNative, parsedRows: [row(2, Object.fromEntries(wide.map((it) => [it, ""])))] },
    ],
    ["in rows beside a text", { ...isNative, csvText: "a,b\n1", parsedRows: [row(1)] }],
    ["for a place", { ...aFile, defaultStorageLocationId: ` ${id("loc", locations.side)} ` }],
    ["for a place nobody has", { ...aFile, defaultStorageLocationId: id("loc", 999) }],
    ["for a place by its name", { ...aFile, defaultStorageLocationName: " \u00c1NGEL\u00a0" }],
    [
      "for a place that is named twice",
      { ...aFile, defaultStorageLocationId: id("loc", 1), defaultStorageLocationName: "x" },
    ],
    ["of a Live export", { ...ofLive, csvText: `${live}\nC-12,Own,Near Mint,1,0` }],
    ["of eBay", ofEbay("101,,1,PSA,0012\n102,Size:L,3,,\n102,Size:M,3,,")],
    ["of a list", { sourceKey: "saved-list", quantityMode: "add", csvText: "catalogItemId,totalQuantity\nitm_1,1" }],
    ["for a place with a link in it", { ...aFile, defaultStorageLocationId: "loc_https://example.test" }],
  ] as const satisfies readonly (readonly [string, Row])[];
  for (const [what, given] of files) await change(bench, `a file ${what}`, create, given, isTaken, 0);
  await change(bench, "a file of a colleague", create, aFile, isTaken, 0, { caller: "manager" });
  is(bench, "the work of each file", (await jobs()) - before, files.length + 1);

  before = await jobs();
  const noActive = (called: string) => `No active storage location named "${called}" was found for this account.`;
  for (const [what, given, words, key] of [
    ["without anything", isNative, noRow],
    ["with nothing in it", { ...isNative, csvText: " \n " }, noRow],
    ["with names alone", { ...isNative, csvText: "sellerSku,totalQuantity\r\n\r\n , " }, noRow],
    ["without a row", { ...aFile, parsedRows: [] }, noRow],
    [
      "with a letter nobody can read",
      { ...isNative, csvText: "a,b\n1,\ufffd" },
      "Import CSV contains invalid text encoding.",
    ],
    ["with a torn text", { ...isNative, csvText: "a,b\n1,\u0000x" }, "Import CSV contains invalid text encoding."],
    [
      "with too many columns",
      { ...isNative, csvText: `${wide.join()}\n1` },
      "Import CSV has too many or too long headers.",
    ],
    [
      "with a column without a name",
      { ...isNative, csvText: "a,,b\n1,2,3" },
      "Import CSV headers must be nonempty and unique.",
    ],
    [
      "with a name twice",
      { ...isNative, csvText: "Seller SKU,sellerSku\n1" },
      "Import CSV headers must be nonempty and unique.",
    ],
    ["with a row that is short", { ...isNative, csvText: "a,b\n1" }, "Import CSV row does not match its headers."],
    ["with an open quote", { ...isNative, csvText: 'a,,b\n1\n"2' }, "Import CSV has an unclosed quoted cell."],
    [
      "with a quote in a value",
      { ...isNative, csvText: 'a,b\n1,x"y"' },
      "Import CSV has a quote outside a quoted cell.",
    ],
    [
      "with more after a quote",
      { ...isNative, csvText: 'a,b\n1,"y" x' },
      "Import CSV has text after a closed quoted cell.",
    ],
    ["with a bell", { ...isNative, csvText: "a,b\n1,\u0007" }, notRead],
    ["with a link", { ...isNative, csvText: "sellerSku,b\nhttps://example.test,2" }, notRead],
    ["with a long text", { ...isNative, csvText: `sellerSku,b\n${"x".repeat(1025)},2` }, notRead],
    ["with two rows of one number", { ...isNative, parsedRows: [row(2), row(2)] }, notRead],
    ["with a torn cell", { ...isNative, parsedRows: [row(2, { a: "\u0000" })] }, notRead],
    ["with a row numbered zero", { ...isNative, parsedRows: [row(0, { a: 1 })] }, "Invalid parsed import row."],
    ["with a row beyond counting", { ...isNative, parsedRows: [row(1e300)] }, "Invalid parsed import row."],
    ["with a cell that is a number", { ...isNative, parsedRows: [row(2, { a: 1 })] }, "Import cells must be text."],
    ["of a source nobody knows", { ...isNative, sourceKey: "other", csvText: "a,b\n1" }, noSource],
    [
      "of a Live export that is added",
      { ...ofLive, quantityMode: "add", csvText: live },
      "TCGplayer Live snapshots require a separate replace import.",
    ],
    [
      "of a Live export without a SKU",
      { ...ofLive, csvText: `${live}\n,Eevee,Near Mint,1,0\n,Mew,Near Mint,1,0` },
      "Invalid TCGplayer Live stock row 3: invalid-input.",
    ],
    ["of a Live export with a count that is none", { ...ofLive, csvText: `${live}\n5002,Eevee,Near Mint,x,0` }, null],
    [
      "of a Live export with a bell far down",
      { ...ofLive, csvText: `${live}\n,Eevee,Near Mint,1,0\n5003,\u0007,Near Mint,1,0` },
      notRead,
    ],
    ["of eBay with a listing twice", ofEbay("101,,1,,\n\n101,,1,,"), "Conflicting eBay import rows."],
    ["of eBay with a bell after that", ofEbay("101,,1,,\n101,,1,,\n102,\u0007,1,,"), notRead],
    [
      "for another kind of place",
      { ...aFile, defaultStorageLocationId: "main" },
      "defaultStorageLocationId must start with loc_.",
    ],
    ["for a place nobody knows", { ...aFile, defaultStorageLocationName: "Attic" }, noActive("Attic")],
    ["for a place that is archived", { ...aFile, defaultStorageLocationName: " another " }, noActive("another")],
    [
      "whose rows are wrong, and its place",
      { ...isNative, parsedRows: [row(0)], defaultStorageLocationName: "Attic" },
      "Invalid parsed import row.",
    ],
    ["whose name is wrong, and its rows", { ...isNative, csvText: "" }, noKey, "once"],
  ] as const satisfies readonly (readonly [string, Row, string | null, string?])[])
    await change(bench, `a file ${what}`, create, given, words, 0, key === undefined ? {} : { name: key });
  const renamed = (to: string) =>
    Promise.all(
      sides.map((side) =>
        bench.databases
          .on(side, context)
          .query("UPDATE inventory_storage_locations SET name = $1 WHERE storage_location_id = $2", [
            to,
            id("loc", locations.bare),
          ]),
      ),
    );
  await renamed(" MAIN");
  const answers = await change(
    bench,
    "a file for either of two places",
    create,
    { ...aFile, defaultStorageLocationName: "main" },
    null,
  );
  const says = wrong(answers) ?? "";
  const isChoice = says.startsWith('Multiple storage locations are named "main": loc_');
  is(
    bench,
    "what is told of two places",
    isChoice && says.endsWith(" Provide defaultStorageLocationId to disambiguate."),
    true,
  );
  await renamed("bare");
  is(bench, "the work of files that are not taken", (await jobs()) - before, 0);
  await kept(bench, "new files", 92, 0);
}

export async function committed(bench: Bench) {
  const jobs = () => count(bench, "inventory_import_batch_jobs");
  const { batch } = await plain(bench);
  const before = await jobs();
  const name = next();
  const given = { batchId: ` ${batch} `, reason };
  const wanted = { receiptVersion: 1, batchId: batch, status: "accepted" };
  const first = await change(bench, "a file that is put into stock", commit, given, wanted, 0, { name });
  is(bench, "the work of a file", (await jobs()) - before, 1);
  await kept(bench, "a file", 2, 1);
  const anew = await change(bench, "a file whose key was forgotten", commit, given, wanted, 0, { name });
  is(bench, "the work that is told anew", content(anew)?.jobId, content(first)?.jobId);
  is(bench, "the work of a file, anew", (await jobs()) - before, 1);
  const colleague = await plain(bench);
  const theirs = { batchId: colleague.batch, reason: " " };
  await change(bench, "a file by a stranger", commit, theirs, noBatch, 0, { caller: "stranger" });
  await change(bench, "a file by a colleague", commit, theirs, { status: "accepted" }, 0, { caller: "manager" });
  for (const [what, n, words] of [
    ["there is not", 999, noBatch],
    ["of a stranger", batches.ofStranger, noBatch],
    ["that expired", batches.expired, "Import batch expired; create a new import from the source."],
    ["that is still read", batches.validating, "Import validation must finish before committing rows."],
    ["that is being put into stock", batches.committing, "Import commit is already running."],
    ["that is in stock", batches.committed, "Import batch has no accepted rows waiting to commit."],
    ["a connector sent", batches.shadow, null],
  ] as const)
    await change(bench, `a file ${what}`, commit, { batchId: batchId(n), reason }, words);
  const { batch: waits } = await plain(bench);
  for (const [what, of, key, words] of [
    ["of another kind", "file_1", "once", "batchId must start with imb_."],
    ["under a short name", waits, "once too", unnamed],
    ["under a name for a change of stock", waits, "0f8fad5b-d9cb-1a3b-8c1d-7072656d6961", unnamed],
  ] as const)
    await change(bench, `a file ${what}`, commit, { batchId: of, reason }, words, 0, { name: key });
  await kept(bench, "files", 24, 12);
}

/** The texts that each action needs, in the order they are looked at. */
const texts: readonly (readonly [tool: Change, names: readonly string[]])[] = [
  [identify, ["catalogItemId", "productId"]],
  [inspect, ["conditionGrade"]],
  [review, ["policyVersion", "reasonCode"]],
  [complete, ["reviewReference"]],
  [authorize, ["policyVersion"]],
  [decide, ["policyVersion", "reasonCode"]],
  [value, ["recoveryId", "grossAmount", "costAmount", "currencyCode", "policyVersion"]],
  [correct, ["correctedReturnShipmentId", "reason"]],
  [merge, ["canonicalRecoveredItemId", "reason"]],
];

/** Every way a card that came back may go. */
export async function cameBack(bench: Bench) {
  await arrive(bench);
  let n = 2;
  let version = 1;
  const step = (tool: Change, more: Row, status: string, events = 1) => {
    version += events;
    const wanted = { recoveredItemId: cardId(n), version, status };
    return change(bench, `card ${n} at ${version}: ${tool}`, tool, about(tool, n, more), wanted, events);
  };
  const refuse = (name: string, tool: Change, more: Row, words: string | null) =>
    change(bench, `card ${n} ${name}`, tool, about(tool, n, more), words);
  const sell = { disposition: "platform-resale", storageLocationId: id("loc", locations.main) };
  const unsure = "Authenticity review must be complete and authentic before resale.";

  await refuse("for sale too early", decide, sell, null);
  await refuse("graded too early", inspect, {}, null);
  await step(identify, { occurredAt: "2026-12-20 10:00" }, "quarantined");
  await step(inspect, { id: ` ${cardId(n)} ` }, "inspection-complete");
  await step(review, {}, "authenticity-review");
  await step(authorize, {}, "authenticity-review");
  await refuse("before anybody looked closer", decide, sell, unsure);
  await step(complete, { outcome: "inconclusive" }, "inspection-complete");
  await refuse("when nobody is sure", decide, sell, unsure);
  await step(complete, {}, "inspection-complete");
  await step(authorize, {}, "ready-for-disposition");
  await refuse("in no place", decide, { disposition: "platform-resale" }, null);
  await step(decide, sell, "sellable", 2);
  await refuse("once it is for sale", decide, sell, null);
  await step(value, {}, "sellable");
  await step(value, { grossAmount: "0012.50", currencyCode: "USD", evidenceReferences: [] }, "sellable", 0);
  await refuse("sold otherwise", value, { costAmount: "0.01" }, "Recovery id was reused with different value terms.");
  await refuse("sold for much", value, { recoveryId: "rec_x", grossAmount: "much" }, null);

  [n, version] = [4, 1];
  await step(authorize, { legalOwner: "buyer" }, "awaiting-identification");
  const back = { disposition: "return-to-buyer" };
  await refuse("to nobody", decide, back, null);
  await step(decide, { ...back, targetAccountId: " acc_1 " }, "transferred", 2);
  [n, version] = [6, 1];
  await step(decide, {}, "disposed", 2);
  [n, version] = [8, 1];
  await step(correct, { correctedReturnShipmentId: " rsh_8 " }, "awaiting-identification");
  await refuse("that is itself", merge, { canonicalRecoveredItemId: cardId(n) }, null);
  await step(merge, { canonicalRecoveredItemId: cardId(2) }, "merged");
  await refuse("which is another by now", identify, {}, "A merged recovered item cannot be changed.");

  n = 1;
  for (const [tool, names] of texts) {
    for (const [index, name] of names.entries()) {
      const blank = Object.fromEntries(names.slice(index).map((left) => [left, " "]));
      await refuse(`with a blank ${name} for ${tool}`, tool, blank, `${name} is required.`);
    }
    await change(bench, `${tool} of no card`, tool, about(tool, " ", { [names[0]!]: " " }), "id is required.");
    await change(bench, `${tool} of a card nobody has`, tool, about(tool, "rcv_nobody"), noCard);
  }
  for (const [name, options, words] of [
    ["dimension", [{ dimensionId: " ", optionId: " " }], "dimensionId is required."],
    ["option", [{ dimensionId: "form", optionId: "" }], "optionId is required."],
  ] as const)
    await refuse(`with a blank ${name}`, identify, { selectedOptions: options }, words);
  await refuse(
    "with a blank option and no card",
    identify,
    { productId: "", selectedOptions: [{ dimensionId: "", optionId: "" }] },
    "productId is required.",
  );
  for (const evidenceReferences of [[], [" "]])
    await refuse("without evidence", identify, { evidenceReferences }, "Recovered item actions require evidence.");
  for (const occurredAt of ["2026", "2026-02-30", "Dec 20, 2026"])
    await refuse(`in ${occurredAt}`, identify, { occurredAt }, "Identification must record a timestamp.");
  await refuse("that allows nothing", authorize, { allowedDispositions: [] }, null);
  await bench.sync();
  await held.align(bench, context);
  await kept(bench, "cards that came back", 110, 55);
}

/** Where a database fails, a seller's change is asked for again, and nobody knows what came of another. */
export async function failures(bench: Bench) {
  await stockUp(bench);
  await arrive(bench);
  const { batch } = await plain(bench);
  const { compare } = bench;
  const tell = async (name: string, ask: Ask, words: string | null, door: Door = "front") =>
    expected(bench, name, await same(compare, name, 200, ask, { door }), words);
  const receipts = "inventory_mutation_attempts";
  const moves = asks(bench, adjust, of(stock.receipted, 1));
  const counts = asks(bench, add, inOne([line(cards.plain, 1)]));
  const checks = asks(bench, create, aFile);
  const puts = asks(bench, commit, { batchId: batch, reason });
  await without(bench, context, receipts, async () => {
    for (const [name, ask] of [
      ["a change", moves],
      ["cards", counts],
      ["a new file", checks],
    ] as const)
      for (const door of doors) await tell(`${name} without receipts, ${door}`, ask, internal, door);
    await tell("a file without receipts", puts, `${internal} ${unknown}`);
  });
  await held.align(bench, context);
  await tell("a change once there are receipts", moves, null);
  await tell("cards once there are receipts", counts, null);
  await tell("a new file once there are receipts", checks, null);
  for (const door of doors) await tell(`a file once there are receipts, ${door}`, puts, inProgress, door);
  const found = asks(bench, identify, about(identify, 10));
  await without(bench, context, "event_store_streams", () =>
    tell("a card without streams", found, `${internal} ${unknown}`),
  );
  for (const door of doors) await tell(`a card once there are streams, ${door}`, found, inProgress, door);
  const torn = "a\u0000b";
  for (const [name, tool, given, words] of [
    ["a reason", adjust, of(stock.receipted, 1, { reason: torn }), internal],
    ["the name of a card", add, inOne([line(cards.plain, 1, { catalogItemId: torn })]), internal],
    ["the id of a file", commit, { batchId: `imb_${torn}`, reason }, `${internal} ${unknown}`],
    ["a product", identify, about(identify, 10, { productId: torn }), `${internal} ${unknown}`],
  ] as const)
    await tell(`${name} that no database takes`, asks(bench, tool, given), words);
  await held.align(bench, context);
  await kept(bench, "failures", 15, 4);
}

/** Another change is stored while this one is made. */
export async function heldUp(bench: Bench) {
  await stockUp(bench);
  await arrive(bench);
  const first =
    (streamId: string, version: number, one: ReturnType<typeof event>, account: string) =>
    (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: bench.databases.on(side, context) }).appendToStreamsInTransaction(client, [
        { streamId, expectedVersion: version, context: contextOf(account), events: [one] },
      ]);
  const behind = async (name: string, hold: ReturnType<typeof first>, ask: Ask, words: string | null) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = same(bench.compare, name, 200, ask);
        await held.waiting(bench, context);
        await release();
        expected(bench, name, await answer, words);
      },
      context,
    );
    await held.align(bench, context);
  };
  const inspected = {
    conditionGrade: "lp",
    inspectedByUserId: id("usr", 9),
    evidenceReferences: [photo],
    inspectedAt: "2026-12-20T10:00:00.000Z",
  };
  const isGraded = event("inventory.recovered-item.inspection-completed.v1", inspected);
  const graded = first(streamOf(11), 1, isGraded, accounts.platform);
  await behind("a card somebody else is ahead of", graded, asks(bench, identify, about(identify, 11)), overtaken);
  await change(bench, "a card after somebody else", identify, about(identify, 11), {
    version: 3,
    status: "quarantined",
  });

  const n = stock.decided;
  const isCounted = event("inventory.item.adjusted", { itemId: item(n), quantityDelta: 1, reason: "Counted" });
  // Less is taken from what there is then, and more is asked for again.
  const ahead = (version: number) => first(stockEvents(n), version, isCounted, accounts.owner);
  await behind("less of an item somebody else changes first", ahead(1), asks(bench, adjust, of(n, -1)), null);
  const more = asks(bench, adjust, of(n, 1));
  await behind("more of an item somebody else changes first", ahead(3), more, overtaken);
  expected(bench, "more of it, again", await same(bench.compare, "more of it, again", 200, more), null);
  await held.align(bench, context);
  await kept(bench, "who was not first", 6, 2);
}

/** A change whose COMMIT takes longer than a host waits for it. It is stored, and nobody is told that it was refused. */
export async function unanswered(bench: Bench) {
  await arrive(bench);
  const { compare, databases } = bench;
  const tell = async (name: string, ask: Ask, words: string | null, door: Door = "front") =>
    expected(bench, name, await same(compare, name, 200, ask, { door }), words);

  const found = asks(bench, identify, about(identify, 10));
  await slowly(bench, context, "inventory.recovered-item.identified.v1", () =>
    tell("a card without an answer", found, `${internal} ${unknown}`),
  );
  const moved = asks(bench, adjust, of(stock.receipted, 1));
  await slowly(bench, context, "inventory.item.adjusted", () => tell("a change without an answer", moved, internal));
  const after = await count(bench);
  for (const wanted of [inProgress, unknown]) {
    for (const door of doors) await tell(`a card without an answer, again, ${door}`, found, wanted, door);
    for (const side of sides)
      await databases
        .control()
        .query(`UPDATE ${keysOf(side)} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`);
  }
  // Inventory itself knows what it made under this key.
  for (const door of doors) await tell(`a change without an answer, again, ${door}`, moved, null, door);
  is(bench, "the events of both, again", await count(bench), after);
  await held.align(bench, context);
  // Who meets a call that is under way is turned away before anything is kept.
  await kept(bench, "what had no answer", 6, 1);
}

/** Both sides have stored the same, in every column. */
export async function stored(bench: Bench) {
  const { compare, databases, sync } = bench;
  await sync();
  const ofJob = "(SELECT created_at FROM inventory_import_batch_jobs job WHERE job.job_id = row.job_id)";
  const ofInput =
    "(SELECT created_at FROM inventory_import_batch_job_inputs input WHERE input.input_id = row.input_id)";
  for (const [table, key, minted = []] of [
    ["event_store_events", "global_position"],
    ["inventory_holds", "hold_id"],
    ["inventory_reservation_pages", "reservation_request_id"],
    ["inventory_recovered_items", "recovered_item_id"],
    ["inventory_recovered_item_audit", "recovered_item_id, stream_version, action, event_id"],
    ["inventory_recovered_item_values", "recovery_id"],
    // A digest is also of the ids that each side made.
    ["inventory_mutation_attempts", "attempt_key", ["intent_hash", "result_hash"]],
    ["inventory_import_batches", "created_at, batch_id"],
    ["inventory_import_batch_job_inputs", "created_at, input_id"],
    ["inventory_import_snapshot_rows", `${ofInput}, input_id, row_number`],
    ["inventory_import_batch_jobs", "created_at, job_id"],
    ["inventory_import_batch_job_events", `${ofJob}, job_id, sequence`],
    ["inventory_import_batch_work_units", `${ofJob}, job_id, unit_id`],
    ["inventory_import_commit_inputs", "batch_id, created_at"],
  ] as readonly (readonly [string, string, (readonly string[])?])[]) {
    const less = minted.map((column) => ` - '${column}'`).join("");
    const rows = await compare.rows(
      table,
      (side) => databases.on(side, context),
      `SELECT (to_jsonb(row)${less})::text AS row FROM ${table} row ORDER BY ${key}`,
    );
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // The id of an item is another one on each side. Where its first event stands is not.
  const begun = (stream: string) =>
    `(SELECT min(global_position) FROM event_store_events first WHERE first.stream_id = ${stream})`;
  for (const [table, key] of [
    ["event_store_streams", begun("row.stream_id")],
    ["inventory_items", begun("'inventory.item-' || row.item_id")],
    ["inventory_item_ledger", `${begun("row.stream_id")}, stream_version, ledger_entry_id`],
  ] as const)
    await compare.rows(
      table,
      (side) => databases.on(side, context),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}, 1`,
    );
}

async function alone({ compare }: Bench, name: string, ask: Ask, door: Door = "front"): Promise<Answers> {
  const native = await compare.alone(name, "native", ask, door, 200);
  return { native, typescript: native };
}

/** One name changes something once, however many ask at once and whoever dies. */
export async function crowds(bench: Bench) {
  await stockUp(bench);
  await arrive(bench);
  const words = (answer: Answer) => wrong({ native: answer, typescript: answer });
  const crowd = async (name: string, ask: () => Ask) => {
    await freed(bench);
    return atOnce(bench, name, [200], Array.from({ length: 8 }, ask));
  };
  const n = stock.crowded;

  let before = await count(bench);
  const once = asks(bench, adjust, of(n, 1));
  const answers = await crowd("one name many times", () => once);
  const odd = answers.map(words).filter((it) => it !== null && it !== overtaken && it !== busy);
  is(bench, "what else is told of one name", odd, []);
  const right = answers.filter((it) => words(it) === null).map(told);
  is(bench, "what is told of one name", new Set(right).size, 1);
  is(bench, "the events of one name", await count(bench), before + 1);

  before = await count(bench);
  const sold = await crowd("many buyers", () => asks(bench, adjust, of(n, -1)));
  const made = sold.filter((it) => words(it) === null).length;
  is(
    bench,
    "what many buyers are told",
    sold.map(words).filter((it) => it !== null && it !== overtaken && it !== busy),
    [],
  );
  is(bench, "the events of many buyers", await count(bench), before + made);

  const isChanged = "inventory.item.adjusted";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a change is stored`;
    const dies = asks(bench, adjust, of(stock.cut, 1));
    before = await count(bench);
    const at = isStored ? held.committing(isChanged) : held.inserted(isChanged);
    await strike(bench, context, name, dies, at, isStored);
    await freed(bench);
    is(bench, name, await count(bench), before + Number(isStored));
    for (const door of doors)
      expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, dies, door), null);
    is(bench, `${name}, in the end`, await count(bench), before + 1);
  }

  const isFound = "inventory.recovered-item.identified.v1";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a card is known`;
    const dies = asks(bench, identify, about(identify, 12));
    before = await count(bench);
    const at = isStored ? held.committing(isFound) : held.inserted(isFound);
    await strike(bench, context, name, dies, at, isStored);
    await freed(bench);
    for (const wanted of [inProgress, unknown]) {
      for (const door of doors)
        expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, dies, door), wanted);
      await bench.databases
        .control()
        .query(
          `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
        );
    }
    is(bench, `${name}, in the end`, await count(bench), before + Number(isStored));
  }

  before = await count(bench, "inventory_import_batches");
  const upload = asks(bench, create, aFile);
  const uploads = await crowd("one file many times", () => upload);
  is(
    bench,
    "what else is told of one file",
    uploads.map(words).filter((it) => it !== null && it !== busy),
    [],
  );
  is(bench, "what is told of one file", new Set(uploads.filter((it) => words(it) === null).map(told)).size, 1);
  is(bench, "the files of one name", await count(bench, "inventory_import_batches"), before + 1);
  // What no list of cards has is refused here before it is kept.
  const beyond = asks(bench, create, { ...isNative, parsedRows: [row(3e9)] });
  const many = "a row beyond what is kept";
  expected(bench, many, await alone(bench, many, beyond), notRead);
  is(bench, "the files of none", await count(bench, "inventory_import_batches"), before + 1);

  before = await count(bench);
  const ends = await crowd("one card that many give up", () => asks(bench, decide, about(decide, 13)));
  is(bench, "who gives a card up", ends.filter((it) => words(it) === null).length, 1);
  is(
    bench,
    "who fails to",
    ends.map(words).filter((it) => it?.startsWith(internal)),
    [],
  );
  is(bench, "the events of its end", await count(bench), before + 2);
  await throwAway(bench);
  await forgetKeys(bench);
}

/** A tool is answered here only while the route that does the same is. */
export async function settings(bench: Bench) {
  const api = "/api/inventory";
  const left = (route: string) => ({ PLATFORM_API_NATIVE_EXCEPT: `POST ${api}/${route}` });
  await underSettings(bench, Object.fromEntries(changes.map((tool) => [tool, asks(bench, tool, ofNothing[tool])])), [
    ["without Inventory", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, changes],
    ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "inventory:writes" }, changes],
    ["with changes of an item left", left("items/{id}/adjustments"), [adjust]],
    ["with cards that are counted in left", left("stock-intake"), [add]],
    ["with new files left", left("import-batches"), [create]],
    ["with the list of places left", { PLATFORM_API_NATIVE_EXCEPT: `GET ${api}/storage-locations` }, [create]],
    ["with files left", left("import-batches/{id}/commit"), [commit]],
    ["with cards that came back left", left("recovered-items/{id}/actions"), ofOperators],
  ]);
  await throwAway(bench);
  await forgetKeys(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  for (const side of sides)
    for (const table of ["event_store_events", "event_store_streams"])
      await bench.databases
        .on(side, "identity")
        .query(`DELETE FROM ${table} WHERE stream_id = $1`, [`identity.membership-${id("mbr", 9)}`]);
  await throughMemberships(bench, async (when, callers, isOperator) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? ofOperators : ([identify] as const)) {
        const what = `${tool} for the ${name} ${when}`;
        const may = isOperator && name !== "agent without operations" && name !== "agent that reads";
        const ask = send(tool, whole(tool, next(), accounts.owner, ofNothing[tool]), headers);
        const answers = await same(bench.compare, what, 200, ask);
        bench.compare.note(what, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      }
  });
  await throwAway(bench);
  await forgetKeys(bench);
}

/** No log says who somebody is, or why stock changed in the words of whoever changed it. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted, ...ofChanges, ...ofCards])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
