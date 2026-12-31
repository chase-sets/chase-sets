import { atOnce, type Bench } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import { strike, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { everywhere, noObject, refused } from "./fulfillment-choices";
import { addressWords, seedStreams, type Data } from "./fulfillment-histories";
import { attemptOf, keyOf } from "./fulfillment-parcels";
import { channels, did, recordOf, seedOrder, unlinked, type Order } from "./fulfillment-picked";
import { doors, fence, target, works } from "./fulfillment-postage";
import { ago, day, hour } from "./times";
import { crowded, writesIn } from "./writes";

const context = "fulfillment";
/** Whose orders these are. */
const buyer: CallerName = "recovery";
const seller = accounts.recovery;
const tenant = "tnt_identity";
const { align } = writesIn(context);
const table = "fulfillment_channel_ship_to_corrections";
const [view, manage] = ["fulfillment.view", "fulfillment.manage"] as const;
const [invalid, gone] = ["validation_failed", "selection_unavailable"] as const;
const [locked, stale] = ["address_locked", "address_stale"] as const;
export const path = "/account/sales/channel-postage/ship-to";

/** What the marketplace says, and what a seller makes of it. */
const short = { name: `Ada ${addressWords}`, line1: "1 Main St", city: "Austin", state: "TX", postalCode: "78701" };
const printed = { ...short, line2: "Apt 4" };
export const market = { ...printed, country: "US", phone: "+1 512 555 0100" };
export const fixed = { ...printed, line1: "12 Corrected Ave" };
const abroad = { ...market, country: "CA" };
const nowhere = "0".repeat(64);

type View = Readonly<{
  state: string;
  revision: number;
  basis: string | null;
  canCorrect: boolean;
  blocked?: Readonly<{ code: string }>;
  marketplace: Data | null;
  correction?: Readonly<{ shipTo: Data }>;
}>;
type Refused = Readonly<{ error: Readonly<{ code: string }>; shipTo: View }>;

const post = ({ at }: Bench, step: "" | "/correct", body: unknown, caller: CallerName = buyer): Ask =>
  at(`${path}${step}`, caller, { method: "POST", body });
const where = (bench: Bench, order: string, caller?: CallerName) =>
  post(bench, "", { recordId: recordOf(order) }, caller);
/** A change of where an order ships. `attempt` is a name for it. */
const saying = (name: string, attempt: string, revision: number, basis: string | null, shipTo: unknown) => ({
  recordId: recordOf(name),
  attempt: attemptOf(attempt),
  revision,
  basis,
  shipTo,
});

let numbers = 20_000;
/** One more order on both sides, with a card nobody linked to stock. */
export async function order({ databases }: Bench, name: string, change: Partial<Order> = {}) {
  numbers += 1;
  const whole = { lines: [unlinked(numbers)], ...change, record: { shipTo: market, ...change.record } };
  for (const side of sides) {
    const pools = { channels: databases.on(side, "channels"), fulfillment: databases.on(side, context) };
    await seedOrder(pools, name, whole);
  }
}
/** One whose own record has no address, so that the seller's reads of it are asked. */
export const unaddressed = (bench: Bench, name: string) => order(bench, name, { record: { shipTo: null } });

type Read = Readonly<{ shipTo?: Data | null; variant?: string; state?: string; received?: string }>;
/** A read of an order as the seller's connector sent it. A later one has a higher `sequence`. */
export async function reads({ databases }: Bench, name: string, sequence: number, read: Read = {}) {
  const { shipTo = market, variant = "full", state = "accepted", received = ago(hour) } = read;
  const { connection } = channels.tcgplayer;
  const kind = "channel-order-fulfillment-observation/v1";
  const reference = `${name} ${sequence}`;
  const provider_event_id = JSON.stringify([connection, kind, reference]);
  for (const side of sides) {
    const db = databases.on(side, "channels");
    await insert(db, "channel_connector_inbound_events", {
      provider_event_id,
      provider_name: "tcgplayer",
      event_kind: kind,
      provider_object_reference: reference,
      received_at: received,
    });
    await insert(db, "channel_connector_inbound_payloads", {
      provider_event_id,
      inbound_kind: kind,
      received_at: received,
      payload: { records: [{ variant, shipTo }] },
    });
    await insert(db, "channel_fulfillment_observations", {
      provider_event_id,
      connection_id: connection,
      account_id: seller,
      order_reference: name,
      digest: nowhere,
      sequence,
      state,
      received_at: received,
      changed_at: received,
    });
  }
}
/** The connection whose reads are kept here, not asked of the channel. */
export async function connected({ databases }: Bench) {
  for (const side of sides)
    await databases.on(side, "channels").query(
      `INSERT INTO channel_connections (connection_id, account_id, provider_key, environment, status, created_at,
         created_at_instant, projection_updated_at, last_stream_version)
       VALUES ($1, $2, 'tcgplayer', 'sandbox', 'active', $3::text, $3::text::timestamptz, $3::text::timestamptz, 1)
       ON CONFLICT (connection_id) DO NOTHING`,
      [channels.tcgplayer.connection, seller, ago(day)],
    );
}

/** What a seller is told of an order. The native host is asked first, so that it does the work. */
async function told(bench: Bench, name: string, state: string, blocked: string | null = null) {
  const { native } = await bench.compare.same(name, 200, where(bench, name));
  await bench.compare.same(`${name}, at the back`, 200, where(bench, name), { door: "back" });
  const seen = native.json<View>();
  const is = `${seen.state}, ${seen.blocked?.code ?? null}`;
  bench.compare.note(name, is === `${state}, ${blocked}` ? null : `is ${is}`);
  return seen;
}

/** The basis of `market`, as an order that has it tells. */
export async function basisOf(bench: Bench) {
  const name = "whose basis is known";
  const { rows } = await bench.databases
    .on("native", context)
    .query(
      `SELECT 1 FROM fulfillment_channel_fulfillment_record_tenant_resolutions WHERE channel_fulfillment_record_id = $1`,
      [recordOf(name)],
    );
  if (rows.length === 0) await order(bench, name);
  return (await told(bench, name, "marketplace")).basis!;
}

/** What each order ships to before anybody corrects it, or why nobody can. */
export async function shown(bench: Bench) {
  const { compare } = bench;
  // Without a connection of TCGplayer the channel itself is asked.
  await unaddressed(bench, "of no connection");
  const { status } = (await compare.ask(where(bench, "of no connection"))).typescript;
  await compare.same("of no connection", status, where(bench, "of no connection"), { relayed: true });
  await connected(bench);

  for (const [name, shipTo] of [
    ["with an address", market],
    ["without a second line", { ...short, country: "US" }],
    ["with no second line", { ...market, line2: null }],
    ["with an empty second line", { ...market, line2: "" }],
    [
      "with other spellings",
      { ...market, name: `  \uff21da\t ${addressWords}  `, city: "Sa\u0303o Paulo", state: "tx" },
    ],
    ["abroad", abroad],
  ] as const) {
    await order(bench, name, { record: { shipTo } });
    const { canCorrect } = await told(bench, name, "marketplace");
    compare.note(name, canCorrect ? null : "cannot be corrected");
  }

  await unaddressed(bench, "nobody read");
  await told(bench, "nobody read", "marketplace", "on-hold");
  for (const [name, isKept, all] of [
    ["read once", true, [{}]],
    ["read twice", true, [{ shipTo: { ...market, line1: "0 Before St" } }, {}]],
    ["read in part", true, [{}, { variant: "summary", shipTo: null }]],
    ["read and refused", true, [{}, { state: "refused", shipTo: fixed }]],
    ["read abroad", false, [{}, { shipTo: abroad }]],
    ["read without an address", false, [{}, { shipTo: null }]],
    ["only refused", false, [{ state: "refused" }]],
    ["read long ago", true, [{ received: ago(80 * day) }]],
  ] as const satisfies readonly (readonly [string, boolean, readonly Read[]])[]) {
    await unaddressed(bench, name);
    for (const [n, read] of all.entries()) await reads(bench, name, n + 1, read);
    const { marketplace } = await told(bench, name, "marketplace", isKept ? null : "on-hold");
    const line = marketplace?.line1 ?? null;
    compare.note(name, line === (isKept ? market.line1 : null) ? null : `is ${String(line)}`);
  }

  await order(bench, "with a label of its channel", { record: { shipTo: null, label: "channel" } });
  await told(bench, "with a label of its channel", "marketplace", "channel-label");
  await told(bench, "eBay 2", "marketplace", "channel-address");
  await order(bench, "with a label", { then: [did("label-attached")] });
  await told(bench, "with a label", "marketplace", "labeled");

  for (const [name, blocked, change] of [
    ["bought", "labeled", {}],
    ["paid for", "busy", { status: "provider-succeeded" }],
    ["perhaps bought", "busy", { status: "ambiguous" }],
    ["being bought", "busy", { status: "invoking" }],
    ["recorded", "busy", { status: "reserved" }],
    ["not bought", null, { status: "failed-safe" }],
    ["bought for a test", null, { target_key: target("bought for a test", "test") }],
    ["bought as another", "labeled", { target_key: `${target("bought as another")}:another:x` }],
    ["voided", null, { operation_kind: "void-label" }],
  ] as const satisfies readonly (readonly [string, string | null, Data])[]) {
    await order(bench, name);
    await works(bench, name, name, keyOf(`cpb_${name}`, name), change);
    await told(bench, name, "marketplace", blocked);
  }
  // Bought for the first order of a package it shares.
  for (const [name, lead] of [
    ["beside one that was bought", {}],
    ["beside one that may be", { status: "ambiguous" }],
    ["beside one that was not", { status: "failed-safe" }],
    ["beside one nobody knows", null],
  ] as const satisfies readonly (readonly [string, Data | null])[]) {
    await order(bench, name);
    await fence(bench, name, name, "with an address", lead);
    for (const door of doors) await compare.same(`${name}, at the ${door}`, 200, where(bench, name), { door });
  }

  await order(bench, "that was sent", { then: [did("label-attached"), did("dispatched")] });
  await order(bench, "that was cancelled", { record: { status: "cancelled" } });
  await order(bench, "shown as shipped", { shown: "Shipped" });
  await order(bench, "of a quarantined row", { row: { status: "quarantined" } });
  for (const name of [
    "that was sent",
    "that was cancelled",
    "shown as shipped",
    "of a quarantined row",
    "no sale",
    "another quantity",
    "of a stranger",
    "that nobody has",
  ]) {
    await refused(bench, `an order ${name}`, 409, gone, where(bench, name));
    const change = saying(name, "too late", 0, nowhere, fixed);
    await refused(bench, `a change of an order ${name}`, 409, gone, post(bench, "/correct", change));
  }
  await refused(bench, "somebody else's order", 409, gone, where(bench, "with an address", "owner"));
}

/** Corrections that are there already, beside the marketplace's address of today. */
export async function standing(bench: Bench) {
  const { compare, databases } = bench;
  await connected(bench);
  const basis = await basisOf(bench);
  const usual = {
    tenant_id: tenant,
    seller_account_id: seller,
    revision: 3,
    basis,
    ship_to: { ...short, line1: "12 Corrected Ave", country: "US" },
    corrected_by_user_id: "usr_parity",
    corrected_at: ago(2 * day),
    original_received_at: ago(2 * day),
  };
  const isCorrected = async (name: string, change: Data = {}) => {
    const row = { ...usual, record_id: recordOf(name), attempt: attemptOf(name), ...change };
    for (const side of sides) await insert(databases.on(side, context), table, row);
  };
  const own = { ship_to: { ...printed, name: `ADA  ${addressWords.toUpperCase()}`, country: "US" } };
  const back = { ship_to: null };
  const other = { basis: nowhere };
  for (const [name, state, change, isShown] of [
    ["corrected", "corrected", {}, true],
    ["changed since", "marketplace-changed", other, true],
    ["changed to the same", "marketplace", { ...other, ...own }, false],
    ["taken back", "marketplace", back, false],
    ["taken back before a change", "marketplace", { ...other, ...back }, false],
    ["of another seller", "marketplace", { seller_account_id: accounts.stranger }, false],
  ] as const satisfies readonly (readonly [string, string, Data, boolean])[]) {
    await order(bench, name);
    await isCorrected(name, change);
    const { correction } = await told(bench, name, state);
    compare.note(name, Boolean(correction) === isShown ? null : `is ${isShown ? "not " : ""}shown`);
  }

  // The time of a correction moves on with the marketplace's latest read of the address beside it.
  const received = async (side: Side, name: string) => {
    const sql = `SELECT original_received_at::text AS at FROM ${table} WHERE record_id = $1`;
    return (await databases.on(side, context).query<{ at: string }>(sql, [recordOf(name)])).rows[0]!.at;
  };
  for (const [name, isRenewed, change, read] of [
    ["renewed", true, {}, {}],
    ["renewed as it became the same", true, { ...other, ...own }, {}],
    ["of a read of yesterday", false, { original_received_at: ago(23 * hour) }, {}],
    ["read before", false, {}, { received: ago(3 * day) }],
    ["changed when it was read", false, other, {}],
    ["taken back and read", false, back, {}],
  ] as const satisfies readonly (readonly [string, boolean, Data, Read])[]) {
    await unaddressed(bench, name);
    await reads(bench, name, 1, read);
    await isCorrected(name, change);
    const before = await received("native", name);
    await compare.same(name, 200, where(bench, name));
    for (const side of sides) {
      const isMoved = (await received(side, name)) !== before;
      compare.note(`${name}, ${side}`, isMoved === isRenewed ? null : `was ${isMoved ? "" : "not "}renewed`);
    }
    await compare.same(`${name}, again`, 200, where(bench, name));
  }
  await unaddressed(bench, "without its address");
  await isCorrected("without its address");
  await told(bench, "without its address", "marketplace", "on-hold");

  // Its time ran out: only the record of the change is left.
  for (const [name, state, kinds, account] of [
    ["lapsed", "correction-expired", ["corrected"], seller],
    ["lapsed after it was taken back", "correction-expired", ["removed", "corrected"], seller],
    ["taken back at last", "marketplace", ["corrected", "removed"], seller],
    ["lapsed of another seller", "marketplace", ["corrected"], accounts.stranger],
  ] as const) {
    await order(bench, name);
    const payload = { channelFulfillmentRecordId: recordOf(name), revision: 1, attempt: attemptOf(name) };
    const events = kinds.map((kind) => [`fulfillment.channel-ship-to-correction.${kind}`, payload] as const);
    const stream = `fulfillment.channel-ship-to-correction-${recordOf(name)}`;
    for (const side of sides) await seedStreams(databases.on(side, context), [{ stream, events, tenant, account }]);
    await told(bench, name, state);
  }
}

/** A change is told the same by both sides, and what the seller sees after it. */
async function changes(bench: Bench, name: string, change: Data, status = 200, code: string | null = null) {
  const { native } = await bench.compare.same(name, status, post(bench, "/correct", change));
  await align(bench);
  if (code === null) return native.json<View>();
  const { error, shipTo } = native.json<Refused>();
  bench.compare.note(name, error.code === code ? null : `is ${error.code}`);
  return shipTo;
}

/** What a seller changes, and what of it is refused. */
export async function corrected(bench: Bench) {
  const { compare, databases } = bench;
  await connected(bench);
  const basis = await basisOf(bench);
  const dallas = { ...fixed, city: "Dallas" };

  for (const isKept of [false, true]) {
    const name = isKept ? "that is read" : "that has its address";
    if (isKept) {
      await unaddressed(bench, name);
      await reads(bench, name, 1);
    } else await order(bench, name);
    const say = (attempt: string, revision: number, shipTo: unknown, seen = basis) =>
      saying(name, `${attempt} ${name}`, revision, seen, shipTo);
    /** One that is saved or needs no saving, after which the order is as `right` has it. */
    const saves = async (what: string, change: Data, right: string) => {
      const { state, revision } = await changes(bench, `${what}, ${name}`, change);
      compare.note(`${what}, ${name}`, `${state} ${revision}` === right ? null : `is ${state} ${revision}`);
    };
    const isStale = (what: string, change: Data) => changes(bench, `${what}, ${name}`, change, 409, stale);

    await saves("nothing to take back", say("none", 0, null), "marketplace 0");
    const same = { ...printed, name: ` ada  ${addressWords.toUpperCase()} `, state: "tx" };
    await saves("the marketplace's own", say("same", 0, same), "marketplace 0");
    const first = say("first", 0, fixed);
    await saves("a first one", first, "corrected 1");
    for (const door of doors)
      await compare.same(`a first one again at the ${door}, ${name}`, 200, post(bench, "/correct", first), { door });
    await isStale("one attempt with another", say("first", 0, { ...fixed, line1: "14 Other Ave" }));
    await isStale("one attempt with none", say("first", 0, null));
    await isStale("one attempt in capitals", say("first", 0, { ...fixed, line1: "12 CORRECTED AVE" }));
    for (const revision of [0, 2, 2 ** 31, Number.MAX_SAFE_INTEGER])
      await isStale(`one of revision ${revision}`, say(`of ${revision}`, revision, dallas));
    await isStale("one of another basis", say("other basis", 1, dallas, nowhere));
    const second = {
      name: `  Bo\u0301 \n ${addressWords}`,
      line1: "3 Side St",
      city: "El Paso",
      state: "nm",
      postalCode: "87501-1234",
      later: 1,
    };
    await saves("a second one", say("second", 1, second), "corrected 2");
    await saves("taken back", say("back", 2, null), "marketplace 3");
    await saves("taken back again", say("back", 2, null), "marketplace 3");
    await saves("taken back once more", say("back once more", 3, null), "marketplace 3");
    await saves("chosen after that", say("after", 3, fixed), "corrected 4");
    await saves("the marketplace's at last", say("last", 4, printed), "marketplace 5");
    await told(bench, name, "marketplace");
    if (!isKept) continue;

    // The marketplace has another address while the seller looks at the old one.
    await saves("before a move", say("before a move", 5, fixed), "corrected 6");
    await reads(bench, name, 2, { shipTo: { ...market, line1: "9 Moved St" } });
    const seen = await told(bench, name, "marketplace-changed");
    await isStale("after a move", say("after a move", 6, dallas));
    await saves("against the new one", say("new", 6, fixed, seen.basis!), "corrected 7");
    await reads(bench, name, 3, { shipTo: { ...fixed, country: "US" } });
    const settled = await told(bench, name, "marketplace");
    compare.note("one that became the marketplace's", settled.correction ? "is shown" : null);
    await saves("none left to take back", say("settled", 7, null, settled.basis!), "marketplace 7");
  }

  for (const [name, isLocked, change] of [
    ["while it is recorded", true, { status: "reserved" }],
    ["while it may be bought", true, { status: "ambiguous" }],
    ["once it is bought", true, {}],
    ["once another is bought", true, { target_key: `${target("once another is bought")}:another:x` }],
    ["once it was not bought", false, { status: "failed-safe" }],
  ] as const satisfies readonly (readonly [string, boolean, Data])[]) {
    await order(bench, name);
    const before = saying(name, `${name}, before`, 0, basis, fixed);
    await changes(bench, `${name}, before`, before);
    await works(bench, name, name, keyOf(`cpb_${name}`, name), change);
    const next = saying(name, name, 1, basis, dallas);
    await (isLocked ? changes(bench, name, next, 409, locked) : changes(bench, name, next));
    // What was saved before is told as saved, whatever became of the label.
    if (isLocked) await changes(bench, `${name}, the one before`, before);
  }
  await unaddressed(bench, "nobody read, to change");
  for (const name of ["nobody read, to change", "eBay 2"])
    await changes(bench, `a change of ${name}`, saying(name, `of ${name}`, 0, basis, fixed), 409, locked);

  // Its time ran out, and the seller chooses again.
  for (const [name, shipTo, right] of [
    ["chosen again", fixed, "corrected 1"],
    ["the marketplace's after all", null, "marketplace 1"],
  ] as const) {
    await order(bench, name);
    await changes(bench, `${name}, before`, saying(name, `${name}, before`, 0, basis, fixed));
    await everywhere(bench, `DELETE FROM ${table} WHERE record_id = $1`, [recordOf(name)]);
    await told(bench, name, "correction-expired");
    const { state, revision } = await changes(bench, name, saying(name, name, 0, basis, shipTo));
    compare.note(name, `${state} ${revision}` === right ? null : `is ${state} ${revision}`);
  }

  // Another seller's row of this order is neither read nor replaced.
  const foreign = "somebody else changed";
  await order(bench, foreign);
  for (const side of sides)
    await insert(databases.on(side, context), table, {
      record_id: recordOf(foreign),
      tenant_id: tenant,
      seller_account_id: accounts.stranger,
      revision: 1,
      basis,
      ship_to: { ...printed, country: "US" },
      attempt: attemptOf("somebody else"),
      corrected_by_user_id: "usr_parity",
      corrected_at: ago(hour),
      original_received_at: ago(hour),
    });
  for (const revision of [0, 1])
    await changes(
      bench,
      `${foreign}, ${revision}`,
      saying(foreign, `mine ${revision}`, revision, basis, fixed),
      409,
      stale,
    );
}

/** What is no request, which parts of an address no label prints, and who may ask. */
export async function asked(bench: Bench) {
  const { compare, fixture } = bench;
  await connected(bench);
  const basis = await basisOf(bench);
  const name = "to be asked about";
  await order(bench, name);
  const recordId = recordOf(name);
  for (const body of noObject) {
    await refused(bench, `where is ${body}`, 400, invalid, post(bench, "", body));
    // What Rust does not read as JSON may be an address with half of a surrogate pair.
    const relayed = !["null", "[]", '"x"', "7"].includes(body);
    await compare.same(`a change that is ${body}`, 400, post(bench, "/correct", body), { relayed });
  }
  for (const [what, body] of [
    ["nothing", {}],
    ["more", { recordId, later: 1 }],
    ["null", { recordId: null }],
    ["a list", { recordId: [recordId] }],
    ["another name", { recordId: recordId.replace("cfr", "cfx") }],
    ["capitals", { recordId: `cfr_${"A".repeat(64)}` }],
    ["a shorter one", { recordId: recordId.slice(0, -1) }],
    ["a longer one", { recordId: `${recordId}0` }],
  ] as const)
    await refused(bench, `where with ${what}`, 400, invalid, post(bench, "", body));

  const whole = saying(name, "asked", 0, basis, fixed);
  const wrong = (what: string, code: string, change: Data) =>
    refused(bench, `a change with ${what}`, 400, code, post(bench, "/correct", { ...whole, ...change }));
  for (const [what, change] of [
    ["another record", { recordId: "cfr_1" }],
    ["an attempt in capitals", { attempt: whole.attempt.toUpperCase() }],
    ["no attempt", { attempt: null }],
    ["a revision below none", { revision: -1 }],
    ["half a revision", { revision: 0.5 }],
    ["a revision in words", { revision: "0" }],
    ["a revision too large", { revision: 2 ** 53 }],
    ["no basis", { basis: null }],
    ["a basis in capitals", { basis: "A".repeat(64) }],
    ["a short basis", { basis: basis.slice(1) }],
    ["more", { later: 1 }],
    ["no address", { shipTo: undefined }],
  ] as const)
    await wrong(what, invalid, change);
  for (const [what, shipTo] of [
    ["words", "12 Corrected Ave"],
    ["a list", [fixed]],
    ["nothing", {}],
    ["no name", { ...fixed, name: " \u00a0\t " }],
    ["a number for a street", { ...fixed, line1: 12 }],
    ["a number for a second line", { ...fixed, line2: 4 }],
    ["a bell", { ...fixed, line2: "Apt \u0007" }],
    ["a control that is no space", { ...fixed, name: "Ada\u0085Buyer" }],
    ["a long name", { ...fixed, name: "a".repeat(81) }],
    ["a long name of pairs", { ...fixed, name: "\u{1f600}".repeat(41) }],
    ["a long city", { ...fixed, city: "a".repeat(51) }],
    ["no state there is", { ...fixed, state: "ZZ" }],
    ["a state in full", { ...fixed, state: "Texas" }],
    ["half a code", { ...fixed, postalCode: "7870" }],
    ["a code and a half", { ...fixed, postalCode: "78701-12" }],
    ["other digits", { ...fixed, postalCode: "\uff17\uff18\uff17\uff10\uff11" }],
    ["everything wrong", { name: 1, line1: 1, line2: 1, city: 1, state: 1, postalCode: 1 }],
  ] as const)
    await wrong(`an address of ${what}`, "address_invalid", { shipTo });
  // An address that is wrong is told before the order is looked up, and one that is right after it.
  const nobody = { ...whole, recordId: `cfr_${nowhere}` };
  await wrong("a wrong address for nobody", "address_invalid", { ...nobody, shipTo: 1 });
  await refused(bench, "a right one for nobody", 409, gone, post(bench, "/correct", nobody));
  const longest = { ...fixed, name: "\u{1f600}".repeat(40), line1: "e\u0301".repeat(80), city: "a".repeat(50) };
  await changes(bench, "the longest there is", { ...whole, shipTo: longest });

  for (const [who, caller] of Object.entries(fixture.callers))
    for (const step of ["", "/correct"] as const) {
      const ask = (body: unknown) => post(bench, step, body, who as CallerName);
      const no = refusal(caller, view) ?? (step ? refusal(caller, manage) : null);
      const body = step ? saying(name, `by ${who}`, 0, basis, fixed) : { recordId };
      // Only the seller sees the order. Nobody changes it, because it was changed since.
      const status = no ?? (await compare.ask(ask(body))).typescript.status;
      await compare.same(`${step || "where"} by ${who}`, status, ask(body));
      // Who may not is told so before anybody reads what was sent.
      if (no) await compare.same(`${step || "where"} of no JSON by ${who}`, no, ask("{"));
    }
}

/** Where the address or a correction cannot be read, nobody is told that there is none. */
export async function unread(bench: Bench) {
  const { databases } = bench;
  await connected(bench);
  const basis = await basisOf(bench);
  const [kept, known] = ["that is read later", "that is known"] as const;
  await unaddressed(bench, kept);
  await reads(bench, kept, 1);
  await order(bench, known);
  for (const [of, from, names] of [
    ["channels", "channel_connector_inbound_payloads", [kept]],
    [context, table, [kept, known]],
  ] as const) {
    const rename = async (left: string, right: string) => {
      for (const side of sides) await databases.on(side, of).query(`ALTER TABLE ${left} RENAME TO ${right}`);
    };
    await rename(from, "parity_away");
    for (const name of names) {
      const what = `${name}, without ${from}`;
      await refused(bench, what, 503, "address_unavailable", where(bench, name));
      const change = post(bench, "/correct", saying(name, what, 0, basis, fixed));
      await refused(bench, `a change of one ${what}`, 503, "address_unavailable", change);
    }
    await rename("parity_away", from);
  }
  for (const name of [kept, known]) await told(bench, name, "marketplace");
}

/** Without an account of its own, or with one it cannot read, the host leaves both to the TypeScript API. */
export async function withoutAccount(bench: Bench) {
  await connected(bench);
  const basis = await basisOf(bench);
  const name = "of a host without an account";
  await order(bench, name);
  for (const [n, settings] of ([{ EASYPOST_API_KEY: "" }, { EASYPOST_MODE: "live" }] as const).entries()) {
    await bench.restart(settings as Readonly<Record<string, string>>);
    const what = `a host with ${JSON.stringify(settings)}`;
    await bench.compare.same(`where at ${what}`, 200, where(bench, name), { relayed: true });
    const change = saying(name, what, n, basis, { ...fixed, line1: `${n + 1} Corrected Ave` });
    await bench.compare.same(`a change at ${what}`, 200, post(bench, "/correct", change), { relayed: true });
    await align(bench);
  }
  await bench.restart();
  await told(bench, name, "corrected");
}

/** The host dies at each step of a change. Whoever asks again finishes it, and it is saved once. */
export async function cut(bench: Bench) {
  const { compare, databases } = bench;
  await connected(bench);
  const basis = await basisOf(bench);
  const event: Caught = {
    table: "event_store_events",
    on: "BEFORE INSERT ON event_store_events",
    when: "NEW.event_type LIKE 'fulfillment.channel-ship-to-correction.%'",
  };
  const commit: Caught = {
    ...event,
    kind: "CONSTRAINT",
    on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
  };
  for (const [at, write, isStored] of [
    ["the address", { table, on: `BEFORE INSERT ON ${table}`, when: "true" }, false],
    ["the event", event, false],
    ["the commit", commit, true],
  ] as const satisfies readonly (readonly [string, Caught, boolean])[])
    for (const shipTo of [fixed, null]) {
      const name = `cut at ${at}${shipTo ? "" : " as it is taken back"}`;
      await order(bench, name);
      if (!shipTo) await changes(bench, `${name}, before`, saying(name, `${name}, before`, 0, basis, fixed));
      const change = saying(name, name, shipTo ? 0 : 1, basis, shipTo);
      await strike(bench, context, name, post(bench, "/correct", change), write, isStored);
      const { rows } = await databases
        .on("native", context)
        .query<{ attempt: string }>(`SELECT attempt FROM ${table} WHERE record_id = $1`, [recordOf(name)]);
      const isThere = rows[0]?.attempt === change.attempt;
      compare.note(name, isThere === isStored ? null : `is ${isThere ? "" : "not "}stored`);
      await align(bench);
      const { state, revision } = await changes(bench, `${name}, again`, change);
      const right = shipTo ? "corrected 1" : "marketplace 2";
      compare.note(name, `${state} ${revision}` === right ? null : `is ${state} ${revision}`);
      await told(bench, name, state);
    }
}

/** Many changes of one order at once, half of them at either host. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  await connected(bench);
  const basis = await basisOf(bench);
  for (const round of [1, 2, 3]) {
    const one = `sent many times, ${round}`;
    await order(bench, one);
    const ask = post(bench, "/correct", saying(one, one, 0, basis, fixed));
    await atOnce(
      bench,
      one,
      [200],
      Array.from({ length: crowded }, () => ask),
    );
    await compare.alone(one, "typescript", ask, "front", 200);
    await align(bench);
    await told(bench, one, "corrected");

    const many = `changed by many, ${round}`;
    await order(bench, many);
    const each = Array.from({ length: crowded }, (_, n) =>
      post(bench, "/correct", saying(many, `${many}: ${n}`, 0, basis, { ...fixed, line1: `${n} Corrected Ave` })),
    );
    const answers = await atOnce(bench, many, [200, 409], each);
    const saved = answers.flatMap(({ status }, n) => (status === 200 ? [n] : []));
    compare.note(many, saved.length === 1 ? null : `was saved ${saved.length} times`);
    for (const { status, text } of answers)
      if (status === 409) compare.note(many, text.includes(`"${stale}"`) ? null : text);
    // The other side saves the one that won, so that both have the same.
    await compare.alone(many, "typescript", each[saved[0] ?? 0]!, "front", 200);
    await align(bench);
    await told(bench, many, "corrected");
    const { rows } = await databases
      .on("native", context)
      .query<{
        events: string;
      }>("SELECT count(*)::text AS events FROM event_store_events WHERE stream_id = $1", [`fulfillment.channel-ship-to-correction-${recordOf(many)}`]);
    compare.note(many, rows[0]?.events === "1" ? null : `has ${rows[0]?.events} events`);
  }
}

/** Everything stored is the same on both sides, and no address is in an event or in what the hosts tell others. */
export async function stored({ compare, databases, hosts, fixture }: Bench) {
  for (const [name, order, row] of [
    [table, "record_id", "to_jsonb(row)"],
    ["event_store_streams", "stream_id", "to_jsonb(row)"],
    ["event_store_events", "stream_id, stream_version", "to_jsonb(row) - 'global_position'"],
  ] as const) {
    const sql = `SELECT (${row})::text AS row FROM ${name} row ORDER BY ${order}`;
    const rows = await compare.rows(name, (side: Side) => databases.on(side, context), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  const words = [addressWords, "Corrected Ave", "Main St", "Side St", "512 555"];
  for (const side of sides) {
    const { rows } = await databases
      .on(side, context)
      .query<{
        row: string;
      }>("SELECT to_jsonb(row)::text AS row FROM event_store_events row WHERE event_type LIKE 'fulfillment.channel-ship-to-correction.%'");
    compare.note(`the changes of ${side}`, rows.length > 0 ? null : "none");
    for (const word of words)
      compare.note(`the changes of ${side}`, rows.some(({ row }) => row.includes(word)) ? `hold ${word}` : null);
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/sales/channel-postage/ship-to/correct"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const address of words) compare.note(name, text.includes(address) ? `hold ${address}` : null);
    for (const [n, secret] of fixture.secrets.entries())
      compare.note(name, text.includes(secret) ? `hold secret ${n}` : null);
  }
}
