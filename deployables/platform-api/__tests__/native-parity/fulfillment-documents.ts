import { createHash } from "node:crypto";
import type { Bench } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { everywhere, noObject, refused } from "./fulfillment-choices";
import { addressWords, seedStreams, type Data, type Stored } from "./fulfillment-histories";
import { attemptOf } from "./fulfillment-parcels";
import { did, places, recordOf, unlinked, type Order } from "./fulfillment-picked";
import { batchOf, confirmed, inParts, type Box } from "./fulfillment-postage";
import { policy } from "./fulfillment-settings";
import { basisOf, connected, fixed, market, order, reads, unaddressed } from "./fulfillment-ship-to";
import { ago, day, hour } from "./times";

const context = "fulfillment";
/** Whose orders these are. */
const buyer: CallerName = "recovery";
const seller = accounts.recovery;
const tenant = "tnt_identity";
const view = "fulfillment.view";
const invalid = "validation_failed";
const path = "/account/sales/channel-postage/documents";
const nowhere = "0".repeat(64);

/** Where the seller ships from, and what an order that was bought says of it. */
export const shop = {
  name: `Shop ${addressWords}`,
  line1: "5 Side St",
  line2: "Unit 2",
  city: "Dallas",
  state: "TX",
  postalCode: "75201",
  country: "US",
  phone: "+1 512 555 0199",
};
const moved = { ...shop, line1: "6 Side St", line2: null };
export const parcel = {
  packageId: "a package",
  mailpieceClass: "parcel",
  serviceLevel: "standard-parcel",
  lengthInches: 9,
  widthInches: 6,
  heightInches: 1,
  weightOunces: 4.5,
};
const recorded = {
  shipTo: market,
  currencyCode: "USD",
  productAmount: "12.00",
  shippingOption: "standard",
  packagePlan: { packageCount: 1, packages: [parcel] },
  origins: [{ storageLocationId: places.ten, shipFrom: shop }],
};
/** An order with all a slip prints, on both sides. */
export const sold = (bench: Bench, name: string, change: Partial<Order> = {}) =>
  order(bench, name, { ...change, record: { ...recorded, ...change.record } });

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Address = Readonly<Record<string, string | null | undefined>>;
/** `senderKey` */
const senderOf = (name: string, { line1, line2, city, state, postalCode, country, ...from }: Address = shop) =>
  sha([recordOf(name), from.name, line1, line2 || null, city, state, postalCode, country]);
/** `shipmentInputs` of the plan these orders are recorded with. */
export const inputsOf = (to: Address, from: Address = shop) => {
  const [sender, recipient] = [from, to].map(({ name, line1, line2, city, state, postalCode, country, phone }) => ({
    name,
    street1: line1,
    street2: line2 ?? null,
    city,
    state,
    postalCode,
    country,
    phone: phone ?? null,
  }));
  const { mailpieceClass, lengthInches, widthInches, heightInches, weightOunces } = parcel;
  const box = { mailpieceClass, lengthInches, widthInches, heightInches, weightOunces };
  return sha([sender, recipient, box, "GroundAdvantage", null, null, "4x6"]);
};

type Line = Readonly<Record<"setName" | "number" | "condition" | "printing" | "language", string | null>>;
type Slip = Readonly<{
  recordId: string;
  state: string;
  shipTo: Data | null;
  shipFrom: Data | null;
  shipFromMissing?: string;
  void?: string;
  orders: readonly Readonly<{ lines: readonly Line[]; channel?: { state: string }; returnRecordId?: string }>[];
}> &
  Data;
type Documents = Readonly<{
  packages: readonly Slip[];
  sheets: readonly Data[];
  omittedCount: number;
  labelCount: number;
  labelsReady: boolean;
  cardDetailsIncomplete?: true;
}>;

const post = ({ at }: Bench, body: unknown, caller: CallerName = buyer): Ask =>
  at(path, caller, { method: "POST", body });
const about = (bench: Bench, name: string, caller?: CallerName) => post(bench, { attempt: attemptOf(name) }, caller);
/** The slips of a batch, the same at either host. */
async function told(bench: Bench, name: string) {
  await bench.compare.same(`${name}, at the back`, 200, about(bench, name), { door: "back" });
  return (await bench.compare.same(name, 200, about(bench, name))).native.json<Documents>();
}
/** The slip of an order. */
const slipOf = (bench: Bench, { packages }: Documents, name: string) => {
  const slip = packages.find(({ recordId }) => recordId === recordOf(name));
  bench.compare.note(`the slip of ${name}`, slip ? null : "is missing");
  return slip;
};
const expects = (bench: Bench, name: string, is: unknown, right: unknown) => {
  const [one, other] = [JSON.stringify(is), JSON.stringify(right)];
  bench.compare.note(name, one === other ? null : `is ${one}, not ${other}`);
};

const real = { status: "effect-applied" };
const test = { ...real, provider_mode: "test" };
export type Bought = Omit<Box, "orders">;
/** A batch with a package for each of these, whose orders are named by it. */
export async function batch(bench: Bench, name: string, boxes: Readonly<Record<string, Bought>>, as?: Data) {
  for (const box of Object.keys(boxes)) await sold(bench, `${name}: ${box}`);
  await confirmed(bench, name, {
    as,
    boxes: Object.fromEntries(
      Object.entries(boxes).map(([box, bought]) => {
        const own = `${name}: ${box}`;
        return [box, { orders: [own], ...bought, as: { sender: senderOf(own), ...bought.as } }];
      }),
    ),
  });
}

/** What can still be done with a package, by how its label stands. */
export async function standing(bench: Bench) {
  await batch(bench, "bought", {
    "for real": { purchase: real },
    "for a test": { purchase: test },
    "as a letter": { purchase: real, as: { mailpiece: "letter", service: "First" } },
    "as a letter for a test": { purchase: test, as: { mailpiece: "letter", service: "First" } },
    "without a label": { purchase: real, label: null },
    "without a number": { purchase: real, label: { trackingIdentifier: null } },
    "without a link": { purchase: real, label: { labelDocumentUrl: "" } },
    "without a shipment": { purchase: real, label: { providerShipmentId: null } },
    "not yet": {},
    perhaps: { purchase: { status: "ambiguous" } },
    "just now": { purchase: { status: "provider-succeeded" } },
    "in vain": { purchase: { status: "failed-safe", closed_reason: "rate-changed" } },
  });
  const { packages, sheets, labelsReady } = await told(bench, "bought");
  const which = (name: string) => packages.filter((slip) => slip[name] === true).length;
  for (const name of ["canShip", "canVoid", "voidWithoutRefund", "canBuyAnother", "testLabel"])
    bench.compare.note(`slips that say ${name}`, which(name) > 0 ? null : "none");
  expects(bench, "the sheets", sheets.length, 4);
  expects(bench, "the labels of a batch that is not finished", labelsReady, false);

  await batch(bench, "ready", { one: { purchase: real }, two: { purchase: real } });
  expects(bench, "the labels of a finished batch", (await told(bench, "ready")).labelsReady, true);

  const statuses = ["reserved", "invoking", "ambiguous", "provider-succeeded", "effect-applied", "failed-safe"];
  const voids: Record<string, Bought> = {};
  for (const [mode, purchase] of Object.entries({ real, test }))
    for (const status of statuses) {
      const voided = { status, ...("provider_mode" in purchase ? { provider_mode: purchase.provider_mode } : {}) };
      const as = { mailpiece: "letter", service: "First" };
      voids[`${mode} and ${status}`] = { purchase, voided };
      voids[`${mode} letter and ${status}`] = { purchase, voided, as };
      const gone = { ...purchase, status: "failed-safe", closed_reason: "label-voided" };
      voids[`${mode}, given up and ${status}`] = { purchase: gone, voided };
    }
  await batch(bench, "voided", voids);
  const seen = new Set((await told(bench, "voided")).packages.map((slip) => slip.void));
  bench.compare.note("the voids", seen.size > 4 ? null : `are ${[...seen].join()}`);

  const other = batchOf("voided");
  await batch(
    bench,
    "replaced",
    Object.fromEntries([
      ...statuses.map((status) => [`by one ${status}`, { purchase: real, later: [{ status, batch: other }] }]),
      ["by one nobody buys", { purchase: real, later: [{ status: "reserved", closed_reason: "seller-dropped" }] }],
      ["by one of no batch", { purchase: real, later: [{ status: "ambiguous" }] }],
      ["for a test", { purchase: test, later: [{ ...test, batch: other }] }],
    ]) as Readonly<Record<string, Bought>>,
  );
  const replaced = (await told(bench, "replaced")).packages;
  for (const name of ["replaced", "replacing", "replacementUnstarted"])
    bench.compare.note(`slips that are ${name}`, replaced.some((slip) => slip[name] === true) ? null : "none");

  for (const reason of ["second-box", "replacement"]) {
    const name = `another: ${reason}`;
    await sold(bench, name);
    await confirmed(bench, name, {
      kind: "confirmed-another",
      as: { another: { reason, basis: "a basis", replaces: "a purchase" } },
      boxes: {
        one: { orders: [name], purchase: real, as: { packageId: `another of ${name}`, sender: senderOf(name) } },
      },
    });
    const lines = slipOf(bench, await told(bench, name), name)?.orders[0]?.lines.length;
    expects(bench, `the lines of ${name}`, lines, reason === "second-box" ? 0 : 1);
  }
}

const step = (name: string) => `fulfillment.channel-package.${name}`;
/** What was done with a package after its label was bought. */
async function handled({ databases }: Bench, id: string, events: readonly (readonly [string, Data])[]) {
  const all = events.map(
    ([name, data], n): Stored => [step(name), { packageId: id, packageVersion: n + 1, occurredAt: ago(hour), ...data }],
  );
  for (const side of sides)
    await seedStreams(databases.on(side, context), [
      { stream: `fulfillment.channel-package-${id}`, events: all, tenant, account: seller },
    ]);
}
const packed = (batch: string, name: string, mode: string, ...counts: readonly number[]) =>
  [
    "packed",
    {
      batchId: batchOf(batch),
      mode,
      purchaseRecordId: recordOf(name),
      sellerAccountId: seller,
      members: [
        {
          recordId: recordOf(name),
          externalOrderReference: name,
          lines: counts.map((packedQuantity, n) => ({ lineId: `line-${n}`, quantity: 2, packedQuantity })),
        },
      ],
    },
  ] as const;
const left = (name: string, state: string, change: Data = {}) =>
  [
    "dispatched",
    {
      labelReference: `label of ${name}`,
      trackingIdentifier: `9400 ${name}`,
      members: [{ recordId: recordOf(name), kind: "tracking", attemptKey: "first", state }],
      ...change,
    },
  ] as const;
const answer = (name: string, attemptKey: string, state: string, reason?: string) =>
  [
    "write-back-recorded",
    {
      recordId: recordOf(name),
      labelReference: `label of ${name}`,
      kind: "tracking",
      attemptKey,
      state,
      ...(reason ? { reason } : {}),
    },
  ] as const;
const again = (name: string, attemptKey: string) =>
  [
    "write-back-retry-queued",
    { recordId: recordOf(name), labelReference: `label of ${name}`, kind: "tracking", attemptKey },
  ] as const;

/** Packages that were packed or sent, and what their channel made of it. */
export async function sent(bench: Bench) {
  const batches = "sent";
  type History = (name: string) => readonly (readonly [string, Data])[];
  const all = (name: string) => packed(batches, name, "all", 2);
  const refusal =
    (reason?: string): History =>
    (name) => [all(name), left(name, "pending"), answer(name, "first", "rejected", reason)];
  const histories = {
    "not packed": [null, () => []],
    packed: [null, (name) => [all(name)]],
    "packed line by line": [null, (name) => [packed(batches, name, "line", 1, 0), packed(batches, name, "line", 2, 2)]],
    "packed in part": [null, (name) => [packed(batches, name, "line", 2, 1)]],
    "packed with another label": [null, (name) => [packed("an older batch", name, "all", 2)]],
    "packed again with this label": [
      null,
      (name) => [packed("an older batch", name, "all", 2), packed(batches, name, "line", 1)],
    ],
    "sent with another label": ["sending", (name) => [packed("an older batch", name, "all", 2), left(name, "pending")]],
    "sent and packed since": [
      "sending",
      (name) => [all(name), left(name, "pending"), packed(batches, name, "line", 1)],
    ],
    sent: ["sending", (name) => [all(name), left(name, "pending")]],
    "sent without a number": ["sending", (name) => [all(name), left(name, "pending", { trackingIdentifier: null })]],
    "sent without its order": [null, (name) => [all(name), left(name, "pending", { members: [] })]],
    told: ["sent", (name) => [all(name), left(name, "pending"), answer(name, "first", "applied")]],
    "told at once": ["sent", (name) => [all(name), left(name, "applied")]],
    "not to be told": ["manual", (name) => [all(name), left(name, "not-sent")]],
    "perhaps told": ["check", (name) => [all(name), left(name, "pending"), answer(name, "first", "unknown")]],
    refused: ["refused", refusal()],
    "refused for a reason": ["refused", refusal("something else")],
    "refused without a permission": ["reconnect", refusal("permission-needed")],
    "refused without a connection": ["manual", refusal("not-connected")],
    "answered for another attempt": [
      "sending",
      (name) => [all(name), left(name, "pending"), answer(name, "second", "applied")],
    ],
    "told again": [
      "sending",
      (name) => [all(name), left(name, "pending"), answer(name, "first", "rejected", "other"), again(name, "second")],
    ],
    "told again in vain": [
      "reconnect",
      (name) => [
        all(name),
        left(name, "pending"),
        answer(name, "first", "rejected", "not-connected"),
        again(name, "second"),
        answer(name, "second", "rejected", "permission-needed"),
      ],
    ],
  } as const satisfies Readonly<Record<string, readonly [string | null, History]>>;
  const boxes = Object.fromEntries(Object.keys(histories).map((box) => [box, { purchase: real }]));
  await batch(bench, batches, {
    ...boxes,
    "sent for a test": { purchase: test },
    "sent, then replaced": { purchase: real, later: [{ ...real, batch: batchOf("ready") }] },
    "sent, though it is asked back": { purchase: real, voided: { status: "failed-safe" } },
  });
  for (const [box, [, history]] of Object.entries(histories)) {
    const name = `${batches}: ${box}`;
    const events = history(name);
    if (events.length > 0) await handled(bench, recordOf(name), events);
  }
  for (const box of ["sent for a test", "sent, then replaced", "sent, though it is asked back"]) {
    const name = `${batches}: ${box}`;
    await handled(bench, recordOf(name), [all(name), left(name, "pending")]);
  }
  const seen = await told(bench, batches);
  for (const [box, [state]] of Object.entries(histories)) {
    const [sold] = slipOf(bench, seen, `${batches}: ${box}`)?.orders ?? [];
    expects(bench, `what its channel knows of one ${box}`, sold?.channel?.state ?? null, state);
  }

  // Two orders in one box, of which the channel took one.
  const [one, two] = ["sent together 1", "sent together 2"] as const;
  for (const name of [one, two]) await sold(bench, name);
  await confirmed(bench, "sent together", {
    boxes: { box: { orders: [one, two], purchase: real, as: { sender: senderOf(one), packageId: "a box of two" } } },
  });
  const lines = [{ lineId: "line-0", quantity: 1, packedQuantity: 1 }];
  const members = [one, two].map((name) => ({ recordId: recordOf(name), externalOrderReference: name, lines }));
  const parts = members.map(({ recordId }) => ({ recordId, kind: "tracking", attemptKey: "first", state: "pending" }));
  await handled(bench, "a box of two", [
    ["packed", { batchId: batchOf("sent together"), mode: "line", members }],
    ["dispatched", { labelReference: "label", trackingIdentifier: "9400", members: parts }],
    answer(two, "first", "applied"),
  ]);
  const together = slipOf(bench, await told(bench, "sent together"), one);
  const states = together?.orders.map(({ channel, returnRecordId }) => [channel?.state, returnRecordId !== undefined]);
  expects(bench, "two orders of one package", states, [
    ["sending", true],
    ["sent", true],
  ]);
}

const table = "fulfillment_channel_ship_to_corrections";
/** Where each label goes and comes from: what was corrected or moved since it was bought, and how it is told. */
export async function addresses(bench: Bench) {
  const { compare, databases } = bench;
  // Without a connection of TCGplayer the channel itself is asked, which only the TypeScript API can.
  await sold(bench, "asked of its channel", { record: { shipTo: null } });
  await confirmed(bench, "asked of its channel", {
    boxes: { one: { orders: ["asked of its channel"], purchase: real } },
  });
  const asked = about(bench, "asked of its channel");
  await compare.same("asked of its channel", 200, asked, { relayed: true });

  await connected(bench);
  const basis = await basisOf(bench);
  const inventory = (sql: string, values: readonly unknown[]) =>
    Promise.all(sides.map((side) => databases.on(side, "inventory").query(sql, [...values])));
  const ships = (from: Data) =>
    inventory("UPDATE inventory_storage_locations SET ship_from_address = $2 WHERE storage_location_id = $1", [
      places.ten,
      JSON.stringify(from),
    ]);

  // The sender by its own name, whatever its places say now.
  const names = {
    "of its order": ["found", {}],
    "of nobody": ["changed", { sender: nowhere }],
    "of its place now": ["found", { from: moved }],
    "by what was asked": ["found", { sender: undefined, inputs: inputsOf(market) }],
    "by what was asked then": ["found", { sender: undefined, inputs: inputsOf(market), from: shop }],
    "by what was asked of another place": ["found", { sender: undefined, inputs: inputsOf(market, moved) }],
    "by what nobody asks": ["changed", { sender: undefined }],
    "by its plan alone": ["found", { sender: undefined, inputs: undefined }],
    "by its plan as it was weighed": [
      "changed",
      { sender: undefined, inputs: inputsOf(market), weighed: true, weightOunces: 9 },
    ],
  } as const satisfies Readonly<Record<string, readonly [string, Data]>>;
  for (const name of Object.keys(names)) await sold(bench, name);
  await confirmed(bench, "senders", {
    boxes: Object.fromEntries(
      Object.entries(names).map(([name, [, { from = shop, ...as }]]: readonly [string, readonly [string, Data]]) => [
        name,
        { orders: [name], purchase: real, as: { sender: senderOf(name, from as Address), ...as } },
      ]),
    ),
  });
  for (const [what, from] of [
    ["somewhere else", moved],
    ["the same place", shop],
    ["a place without a city", { ...shop, city: " " }],
    ["no address", {}],
  ] as const) {
    await ships(from);
    const seen = await told(bench, "senders");
    if (from !== moved) continue;
    for (const [name, [state]] of Object.entries(names)) {
      const slip = slipOf(bench, seen, name);
      expects(bench, `the sender ${name}, from ${what}`, slip?.shipFromMissing ?? "found", state);
    }
  }
  const packs = { envelopeWeightOunces: 0.6, parcelPackingWeightOunces: 2.2, expeditedService: "Priority" };
  for (const [name, preferences] of [
    ["planned again as its seller likes", { maxLetterCards: 3, ...packs }],
    ["planned again as a letter", { maxLetterCards: 30, ...packs }],
  ] as const) {
    await sold(bench, name);
    await confirmed(bench, name, {
      as: { preferences },
      boxes: { one: { orders: [name], purchase: real, as: { inputs: undefined } } },
    });
    await told(bench, name);
  }
  for (const [n, rows] of [[], [policy(1)], [policy(1, {}, { maxLetterUnits: "many" })]].entries()) {
    for (const side of sides) {
      const ordering = databases.on(side, "ordering");
      await ordering.query("DELETE FROM ordering_postage_policy_pages");
      for (const row of rows)
        await ordering.query(
          "INSERT INTO ordering_postage_policy_pages SELECT * FROM jsonb_populate_record(NULL::ordering_postage_policy_pages, $1)",
          [JSON.stringify(row)],
        );
    }
    await compare.same(`planned again with policies ${n}`, 200, about(bench, "planned again as its seller likes"));
  }
  await ships(shop);

  // Two orders of one buyer, and two that are not.
  for (const [name, second] of [
    ["one buyer", market],
    ["two buyers", { ...market, line1: "2 Main St" }],
  ] as const) {
    await sold(bench, `${name} 1`);
    await sold(bench, `${name} 2`, { record: { shipTo: second } });
    const orders = [`${name} 1`, `${name} 2`];
    await confirmed(bench, name, { boxes: { box: { orders, purchase: real, as: { inputs: undefined } } } });
    await told(bench, name);
    await confirmed(bench, `${name}, named`, {
      boxes: { box: { orders, purchase: real, as: { sender: senderOf(orders[0]!) } } },
    });
    await told(bench, `${name}, named`);
  }

  // Where it goes.
  const usual = {
    tenant_id: tenant,
    seller_account_id: seller,
    revision: 1,
    basis,
    ship_to: { ...fixed, country: "US" },
    corrected_by_user_id: "usr_parity",
    corrected_at: ago(2 * day),
    original_received_at: ago(2 * day),
  };
  const other = { basis: nowhere };
  const own = { ship_to: { ...fixed, line1: market.line1, country: "US" } };
  const to = { ...fixed, country: "US" };
  const called = inputsOf({ ...to, phone: market.phone });
  const cases = {
    corrected: [fixed.line1, {}, { purchase: real }],
    "corrected, by what was asked": [fixed.line1, {}, { purchase: real, as: { inputs: called } }],
    "corrected, not bought": [fixed.line1, {}, {}],
    "changed since": [fixed.line1, other, { purchase: real }],
    "changed since, by what was asked": [fixed.line1, other, { purchase: real, as: { inputs: called } }],
    "changed since, asked without a number": [fixed.line1, other, { purchase: real, as: { inputs: inputsOf(to) } }],
    "changed since, not bought": [null, other, {}],
    "the same by now": [market.line1, { ...other, ...own }, { purchase: real }],
    "the same by now, by what was asked": [
      market.line1,
      { ...other, ...own },
      { purchase: real, as: { inputs: inputsOf({ ...own.ship_to, phone: market.phone }) } },
    ],
    "taken back": [market.line1, { ship_to: null }, { purchase: real }],
    lapsed: [null, null, { purchase: real }],
  } as const satisfies Readonly<Record<string, readonly [string | null, Data | null, Bought]>>;
  for (const [name, [, change]] of Object.entries(cases)) {
    await sold(bench, name);
    for (const side of sides) {
      const db = databases.on(side, context);
      if (change) {
        await insert(db, table, { ...usual, record_id: recordOf(name), attempt: attemptOf(name), ...change });
        continue;
      }
      const payload = { channelFulfillmentRecordId: recordOf(name), revision: 1, attempt: attemptOf(name) };
      const events: readonly Stored[] = [["fulfillment.channel-ship-to-correction.corrected", payload]];
      const stream = `fulfillment.channel-ship-to-correction-${recordOf(name)}`;
      await seedStreams(db, [{ stream, events, tenant, account: seller }]);
    }
  }
  await confirmed(bench, "corrections", {
    boxes: Object.fromEntries(
      Object.entries(cases).map(
        ([name, [, , { as, ...bought }]]: readonly [string, readonly [unknown, unknown, Bought]]) => [
          name,
          { orders: [name], ...bought, as: as ?? { sender: senderOf(name) } },
        ],
      ),
    ),
  });
  const seen = await told(bench, "corrections");
  for (const [name, [line]] of Object.entries(cases)) {
    const slip = slipOf(bench, seen, name);
    expects(bench, `where one ${name} goes`, slip?.shipTo?.line1 ?? null, line);
    if (line) expects(bench, `where one ${name} comes from`, slip?.shipFrom?.line1 ?? null, shop.line1);
  }

  // What the seller's connector read of an order whose record has no address.
  for (const name of ["read once", "read since it was corrected", "nobody read"]) {
    await unaddressed(bench, `slip ${name}`);
    if (name !== "nobody read") await reads(bench, `slip ${name}`, 1);
  }
  const renewed = "slip read since it was corrected";
  for (const side of sides)
    await insert(databases.on(side, context), table, {
      ...usual,
      record_id: recordOf(renewed),
      attempt: attemptOf(renewed),
    });
  await confirmed(bench, "read by the connector", {
    boxes: Object.fromEntries(
      ["slip read once", renewed, "slip nobody read"].map((name) => [name, { orders: [name], purchase: real }]),
    ),
  });
  const lines = (await told(bench, "read by the connector")).packages.map(({ shipTo }) => shipTo?.line1 ?? null);
  expects(bench, "the addresses that were read", lines, [market.line1, fixed.line1, null]);
  const { rows } = await databases.on("native", context).query<{
    is_renewed: boolean;
  }>(`SELECT original_received_at > now() - interval '1 day' AS is_renewed FROM ${table} WHERE record_id = $1`, [recordOf(renewed)]);
  expects(bench, "a correction whose address was read again", rows[0]?.is_renewed, true);
}

/** The cards a slip lists, for every kind of line there is. */
export async function cards(bench: Bench) {
  await connected(bench);
  const names = ["linked", "observed", "bare", "unconfirmed", "unknown", "listed", "nameless", "foreign", "no sale"];
  const more = [
    "another quantity",
    "another place",
    "half refused",
    "eBay \u00ab1\u00bb",
    "eBay 2",
    "large",
    "dispatched",
  ];
  await confirmed(bench, "cards", {
    boxes: Object.fromEntries([...names, ...more].map((name) => [name, { orders: [name], purchase: real }])),
  });
  const seen = await told(bench, "cards");
  const lines = seen.packages.flatMap(({ orders }) => orders.flatMap((order) => order.lines));
  for (const what of ["setName", "number", "condition", "printing", "language"] as const)
    for (const isKnown of [true, false])
      bench.compare.note(
        `a line ${isKnown ? "with" : "without"} its ${what}`,
        lines.some((line) => (line[what] !== null) === isKnown) ? null : "is missing",
      );
  expects(bench, "whether something could not be read", seen.cardDetailsIncomplete ?? false, false);
}

/** More packages than a sheet has, and orders nobody can read any longer. */
export async function many(bench: Bench) {
  const boxes: Record<string, Box> = {};
  for (let n = 0; n < 230; n += 1) {
    const name = `of many ${n}`;
    await sold(bench, name);
    const isLetter = n % 7 === 0;
    boxes[name] = {
      orders: [name],
      ...(n % 11 === 0 ? {} : { purchase: n > 100 && n % 5 === 0 ? test : real }),
      as: { sender: senderOf(name), ...(isLetter ? { mailpiece: "letter", service: "First" } : {}) },
    };
  }
  await confirmed(bench, "many", { boxes, events: inParts((parts) => parts, 80) });
  const { sheets, packages } = await told(bench, "many");
  expects(bench, "the packages of many", packages.length, 230);
  bench.compare.note("the sheets of many", sheets.some(({ part }) => part === 3) ? null : JSON.stringify(sheets));

  await sold(bench, "cancelled since", { record: { status: "cancelled" } });
  await sold(bench, "labelled since", { then: [did("label-attached")] });
  await sold(bench, "sent since", { then: [did("label-attached"), did("dispatched")] });
  await sold(bench, "beside a cancelled one");
  await confirmed(bench, "omitted", {
    boxes: {
      gone: { orders: ["cancelled since"], purchase: real },
      labelled: { orders: ["labelled since"], purchase: real },
      sent: { orders: ["sent since"], purchase: real },
      "gone in part": { orders: ["beside a cancelled one", "cancelled since"], purchase: real },
    },
  });
  const { omittedCount } = await told(bench, "omitted");
  expects(bench, "the packages without a slip", omittedCount, 2);
  await confirmed(bench, "of no packages", { boxes: {} });
  await told(bench, "of no packages");
}

/** What is no request, and who may ask. */
export async function asked(bench: Bench) {
  const { compare, fixture } = bench;
  await sold(bench, "to be printed");
  await confirmed(bench, "to be printed", { boxes: { one: { orders: ["to be printed"], purchase: real } } });
  const attempt = attemptOf("to be printed");
  for (const body of noObject) await refused(bench, `documents of ${body}`, 400, invalid, post(bench, body));
  for (const [what, body] of [
    ["nothing", {}],
    ["more", { attempt, size: "4x6" }],
    ["null", { attempt: null }],
    ["a list", { attempt: [attempt] }],
    ["capitals", { attempt: attempt.toUpperCase() }],
    ["a short one", { attempt: attempt.slice(1) }],
  ] as const)
    await refused(bench, `documents with ${what}`, 400, invalid, post(bench, body));
  await refused(bench, "documents of nobody", 404, "not_found", about(bench, "that nobody confirmed"));
  await confirmed(bench, "of a stranger's order", { boxes: { one: { orders: ["of a stranger"] } } });
  await refused(bench, "documents of a stranger's order", 404, "not_found", about(bench, "of a stranger's order"));
  for (const [who, caller] of Object.entries(fixture.callers)) {
    const no = refusal(caller, view);
    const ask = (body: unknown) => post(bench, body, who as CallerName);
    const status = no ?? (await compare.ask(ask({ attempt }))).typescript.status;
    await compare.same(`documents by ${who}`, status, ask({ attempt }));
    if (no) await compare.same(`documents of no JSON by ${who}`, no, ask("{"));
  }
}

/** What cannot be read is left out where the slips can do without it. */
export async function unread(bench: Bench) {
  const { compare, databases } = bench;
  await connected(bench);
  const [name, away] = ["to be read in part", "parity_away"] as const;
  await sold(bench, name);
  await unaddressed(bench, `${name}, from its connector`);
  await reads(bench, `${name}, from its connector`, 1);
  await confirmed(bench, name, {
    boxes: Object.fromEntries(
      [name, `${name}, from its connector`, "linked", "foreign"].map((order) => [
        order,
        { orders: [order], purchase: real, as: { inputs: undefined } },
      ]),
    ),
  });
  const whole = JSON.stringify(await told(bench, name));
  for (const [of, from, changes] of [
    ["catalog", "catalog_items", true],
    ["catalog", "catalog_resolved_product_measures", false],
    ["inventory", "inventory_channel_sku_links", true],
    ["inventory", "inventory_storage_locations", true],
    ["channels", "channel_connector_inbound_payloads", true],
    ["ordering", "ordering_postage_policy_pages", false],
  ] as const) {
    const rename = async (left: string, right: string) => {
      for (const side of sides) await databases.on(side, of).query(`ALTER TABLE ${left} RENAME TO ${right}`);
    };
    await rename(from, away);
    const seen = JSON.stringify(await told(bench, name));
    if (changes) compare.note(`without ${from}`, seen === whole ? "is the same" : null);
    await rename(away, from);
  }
  // A correction is Fulfillment's own. Without it the TypeScript API answers with an address nobody may use.
  await everywhere(bench, `ALTER TABLE ${table} RENAME TO ${away}`);
  await compare.alone("without the corrections", "native", about(bench, name), "front", 500);
  await everywhere(bench, `ALTER TABLE ${away} RENAME TO ${table}`);
  await told(bench, name);
}

/** Without an account of its own the host leaves the slips to the TypeScript API. */
export async function withoutAccount(bench: Bench) {
  const name = "of a host without an account";
  await sold(bench, name);
  await confirmed(bench, name, { boxes: { one: { orders: [name], purchase: real } } });
  await bench.restart({ EASYPOST_API_KEY: "" });
  await bench.compare.same(name, 200, about(bench, name), { relayed: true });
  await bench.restart();
  await told(bench, name);
}

/** Slips store nothing, and no address or number is in what the hosts tell others. */
export async function stored(
  { compare, databases, hosts, carriers, fixture }: Bench,
  at = path,
  { hidden }: Readonly<{ hidden?: readonly string[] }> = {},
) {
  for (const [name, key, row] of [
    // Only slips look at a correction.
    ...(hidden ? [] : [[table, "record_id", "to_jsonb(row)"] as const]),
    // How long a claim holds that nobody needs any more is each side's own.
    [
      "fulfillment_postage_label_operations",
      "tenant_id, key_digest",
      "to_jsonb(row) - '{claim_token,claim_expires_at}'::text[]",
    ],
    ["event_store_events", "stream_id, stream_version", "to_jsonb(row) - 'global_position'"],
  ] as const) {
    const sql = `SELECT (${row})::text AS row FROM ${name} row ORDER BY ${key}`;
    const rows = await compare.rows(name, (side: Side) => databases.on(side, context), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  for (const side of sides) {
    const acts = carriers![side].asked().map(({ act }) => act);
    compare.note(`the ${side} carrier`, acts.length ? `was asked ${String(acts)}` : null);
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), `/api/marketplace${at}`],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [n, secret] of [
      ...fixture.secrets,
      seller,
      addressWords,
      "Side St",
      "Main St",
      "512 555",
      "9400 ",
      ...(hidden ?? []),
    ].entries())
      compare.note(name, text.includes(secret) ? `hold secret ${n}` : null);
  }
}
