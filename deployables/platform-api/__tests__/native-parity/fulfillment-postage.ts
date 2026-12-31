import { createHash } from "node:crypto";
import { atOnce, type Bench } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import { strike, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { everywhere, noObject, refused } from "./fulfillment-choices";
import { seedStreams, type Data, type Stored } from "./fulfillment-histories";
import { attemptOf, keyOf, operation, purchaseOf, voidKeyOf } from "./fulfillment-parcels";
import { recordOf, smallOnes } from "./fulfillment-picked";
import { ago, day, hour, minute } from "./times";
import { crowded, writesIn } from "./writes";

const context = "fulfillment";
/** Whose orders these are. */
const buyer: CallerName = "recovery";
const seller = accounts.recovery;
const tenant = "tnt_identity";
/** The tenant of the worker that accepted the orders. */
const worker = "tnt_channels_worker";
const wallet = `settlement.wallet-${seller}`;
const operations = "fulfillment_postage_label_operations";
const { align } = writesIn(context);
const [view, manage] = ["fulfillment.view", "fulfillment.manage"] as const;
const invalid = "validation_failed";
const gone = "selection_unavailable";

type Step = "ready" | "batch" | "drop";
const post = ({ at }: Bench, step: Step, body: unknown, caller: CallerName = buyer): Ask =>
  at(`/account/sales/channel-postage/${step}`, caller, { method: "POST", body });
const about = (bench: Bench, step: "batch" | "drop", name: string, caller?: CallerName) =>
  post(bench, step, { attempt: attemptOf(name) }, caller);

/** Another purchase that replaces the label of a package, or the void of that label. */
type Later = Data & Readonly<{ batch?: string }>;
export type Box = Readonly<{
  /** The orders it holds. */
  orders: readonly string[];
  /** What is stored of its purchase. None where there is none. */
  purchase?: Data;
  /** What was bought, besides the usual. */
  label?: Data | null;
  voided?: Data;
  later?: readonly Later[];
  /** What the seller confirmed of it otherwise. */
  as?: Data;
}>;
type Batch = Readonly<{
  boxes: Readonly<Record<string, Box>>;
  as?: Data;
  kind?: string;
  /** How long ago it was confirmed. */
  age?: number;
  /** Changes the events it is stored as. */
  events?: (events: readonly Stored[]) => readonly Stored[];
}>;

export const batchIn = (attempt: string) =>
  `cpb_${createHash("sha256").update(`channel-postage-batch/v1\n${seller}\n${attempt}`).digest("hex")}`;
export const batchOf = (name: string) => batchIn(attemptOf(name));
const streamOf = (name: string) => `fulfillment.channel-postage-batch-${batchOf(name)}`;
const step = (name: string) => `fulfillment.channel-postage-batch.${name}`;
const bought = (box: string) => ({
  providerShipmentId: `shipment of ${box}`,
  providerLabelId: `label of ${box}`,
  trackingIdentifier: `9400 ${box}`,
  carrierName: "USPS",
  postageAmountCents: 498,
  labelDocumentUrl: "https://example.test/label",
});
export const target = (order: string, mode = "initial") => `purchase:${recordOf(order)}:${mode}`;

/** A confirmation as it is stored when it is too large for one event. Each package holds one order. */
export const inParts =
  (change: (parts: readonly Data[]) => readonly Data[], size = 1) =>
  ([[, whole]]: readonly Stored[]): readonly Stored[] => {
    const { recordIds, separate, packages, ...head } = whole as unknown as Readonly<
      Record<"recordIds" | "separate" | "packages", readonly unknown[]> & { batch: string }
    >;
    const parts = Array.from({ length: Math.ceil(packages.length / size) }, (_, n) => {
      const of = (all: readonly unknown[]) => all.slice(n * size, (n + 1) * size);
      return { recordIds: of(recordIds), separate: of(separate), packages: of(packages) };
    });
    const rest = change(parts.slice(1).map((part, n) => ({ batch: head.batch, part: n + 1, ...part })));
    return [
      [step("confirmed-in-parts"), { ...head, parts: parts.length, ...parts[0] }],
      ...rest.map((part): Stored => [step("confirmed-part"), part]),
    ];
  };

/** A confirmation as it is stored when it is too large for one event. Each package holds one order. */
export const inParts =
  (change: (parts: readonly Data[]) => readonly Data[], size = 1) =>
  ([[, whole]]: readonly Stored[]): readonly Stored[] => {
    const { recordIds, separate, packages, ...head } = whole as unknown as Readonly<
      Record<"recordIds" | "separate" | "packages", readonly unknown[]> & { batch: string }
    >;
    const parts = Array.from({ length: Math.ceil(packages.length / size) }, (_, n) => {
      const of = (all: readonly unknown[]) => all.slice(n * size, (n + 1) * size);
      return { recordIds: of(recordIds), separate: of(separate), packages: of(packages) };
    });
    const rest = change(parts.slice(1).map((part, n) => ({ batch: head.batch, part: n + 1, ...part })));
    return [
      [step("confirmed-in-parts"), { ...head, parts: parts.length, ...parts[0] }],
      ...rest.map((part): Stored => [step("confirmed-part"), part]),
    ];
  };

/** A batch the seller confirmed, on both sides, with what became of each package. */
export async function confirmed(
  { databases }: Bench,
  name: string,
  { boxes, as, kind = "confirmed", age, events }: Batch,
) {
  const packages = Object.values(boxes).map(({ orders, as: more }, n) => {
    const [first, ...others] = orders.map((order) => ({
      recordId: recordOf(order),
      externalOrderReference: order,
      version: 1,
    }));
    return {
      ...first!,
      tenantId: worker,
      mailpiece: "parcel",
      service: "GroundAdvantage",
      amountCents: 500 + n,
      currency: "USD",
      parcelReasons: [],
      signature: false,
      inputs: `inputs of ${name}`,
      weightOunces: 4.5,
      ...(others.length ? { others } : {}),
      ...more,
    };
  });
  const batch = {
    batch: batchOf(name),
    attempt: attemptOf(name),
    digest: "0".repeat(64),
    recordIds: Object.values(boxes).flatMap(({ orders }) => orders.map(recordOf)),
    separate: [],
    totalCents: 500 * packages.length,
    currency: "USD",
    packages,
    ...as,
  };
  const usual: readonly Stored[] = [[step(kind), batch]];
  const row = (id: string, order: string, key: string, change: Data) =>
    operation(id, recordOf(order), key, { seller_account_id: seller, ...change });
  for (const side of sides) {
    const db = databases.on(side, context);
    await seedStreams(db, [
      { stream: streamOf(name), events: events ? events(usual) : usual, tenant, account: seller },
    ]);
    if (age !== undefined)
      await db.query("UPDATE event_store_events SET occurred_at = $2 WHERE stream_id = $1", [streamOf(name), ago(age)]);
    for (const [box, { orders, purchase, label = {}, voided, later = [] }] of Object.entries(boxes)) {
      const [order, own] = [orders[0]!, purchaseOf(`${name}, ${box}`)];
      if (purchase)
        await insert(
          db,
          operations,
          row(own, order, keyOf(batchOf(name), recordOf(order)), {
            provider_result_json: label && { ...bought(box), ...label },
            request_json: { batch: batchOf(name) },
            ...purchase,
          }),
        );
      if (voided)
        await insert(
          db,
          operations,
          row(`void of ${own}`, order, voidKeyOf(own), { operation_kind: "void-label", ...voided }),
        );
      for (const [n, { batch: other, ...change }] of later.entries())
        await insert(
          db,
          operations,
          row(`${n} after ${own}`, order, keyOf(own, String(n)), {
            request_json: { replaces: own, ...(other === undefined ? {} : { batch: other }) },
            ...change,
          }),
        );
    }
  }
}

/** The answer about a batch is the same at either host. */
async function told(bench: Bench, name: string) {
  await bench.compare.same(`${name}, at the back`, 200, about(bench, "batch", name), { door: "back" });
  return (await bench.compare.same(name, 200, about(bench, "batch", name))).native.json<
    Readonly<{ packages: readonly Readonly<{ state: string }>[]; notices: readonly Readonly<{ code: string }>[] }>
  >();
}

const held = { claim_token: "held", claim_expires_at: ago(-hour) };
const lapsed = { claim_token: "lapsed", claim_expires_at: ago(hour) };
const reasons = [
  "rate-changed",
  "funding-insufficient",
  "funding-unavailable",
  "service-unavailable",
  "active-target-conflict",
  "provider-not-purchased",
  "order-unavailable",
  "order-changed",
  "test-only",
  "label-voided",
  "review-expired",
  "seller-dropped",
  "label-refunded-at-provider",
  "label-uninsured",
  "something else",
  null,
];
const real = { status: "effect-applied" };
const test = { ...real, provider_mode: "test" };
const givenUp = { status: "failed-safe", closed_reason: "label-voided" };

/** Every state of a purchase, of a void, and of what replaces a label. */
export async function standing(bench: Bench) {
  const orders = smallOnes.map((order) => [order]);
  const boxes = (of: Readonly<Record<string, Omit<Box, "orders">>>) =>
    Object.fromEntries(Object.entries(of).map(([box, given], n) => [box, { orders: orders[n]!, ...given }]));

  await confirmed(bench, "purchases", {
    boxes: {
      ...boxes({
        none: {},
        reserved: { purchase: { status: "reserved" } },
        "reserved and held": { purchase: { status: "reserved", ...held } },
        "reserved and closing": { purchase: { status: "reserved", closed_reason: "rate-changed" } },
        invoking: { purchase: { status: "invoking", ...held } },
        "invoking for too long": { purchase: { status: "invoking", ...lapsed } },
        "invoking by nobody": { purchase: { status: "invoking" } },
        ambiguous: { purchase: { status: "ambiguous" } },
        "paid for": { purchase: { status: "provider-succeeded" } },
        bought: { purchase: real },
        "bought for a test": { purchase: test },
        ...Object.fromEntries(
          reasons.map((closed_reason) => [
            `closed for ${closed_reason}`,
            { purchase: { status: "failed-safe", closed_reason } },
          ]),
        ),
      }),
      "one that is labelled": { orders: ["labelled"] },
      "one that was sent": { orders: ["dispatched"] },
      "one without a sale": { orders: ["no sale"] },
      "one of another quantity": { orders: ["another quantity"] },
      "one that was cancelled": { orders: ["cancelled"] },
      "a large one": { orders: ["large"] },
      "two that are ready": { orders: ["linked", "observed"] },
      "one of two that is ready": { orders: ["bare", "shipped"] },
    },
  });
  const { packages, notices } = await told(bench, "purchases");
  const states = [...new Set(packages.map(({ state }) => state))].sort().join();
  const codes = notices.map(({ code }) => code).join();
  bench.compare.note("the states", states === "bought,buying,checking,not-bought,waiting" ? null : states);
  bench.compare.note("the notices", codes === "funding-insufficient,rate-changed,checking" ? null : codes);

  await confirmed(bench, "labels", {
    boxes: {
      ...boxes({
        "without a label": { purchase: real, label: null },
        "without a number": { purchase: real, label: { trackingIdentifier: null } },
        "without anything": {
          purchase: real,
          label: { trackingIdentifier: "", carrierName: "", labelDocumentUrl: "", providerLabelId: "" },
        },
        "with a link": { purchase: real, label: { publicTrackingUrl: "https://example.test/track" } },
        "with no link": { purchase: real, label: { publicTrackingUrl: null } },
        "without a price": { purchase: real, label: { postageAmountCents: null } },
        letter: { purchase: real, as: { mailpiece: "letter", service: "First" } },
      }),
    },
  });
  await told(bench, "labels");

  const voids: Record<string, Omit<Box, "orders">> = {};
  for (const [mode, purchase] of Object.entries({ real, test }))
    for (const status of ["reserved", "invoking", "ambiguous", "provider-succeeded", "effect-applied", "failed-safe"]) {
      const { provider_mode } = purchase as Data;
      const voided = { status, ...(provider_mode ? { provider_mode } : {}) };
      voids[`${mode} and ${status}`] = { purchase, voided };
      voids[`${mode}, given up and ${status}`] = { purchase: { ...purchase, ...givenUp }, voided };
    }
  voids["closed for something else"] = { purchase: { status: "failed-safe" }, voided: { status: "effect-applied" } };
  await confirmed(bench, "voids", { boxes: boxes(voids) });
  await told(bench, "voids");

  const [other, nobody] = [batchOf("voids"), `cpb_${"0".repeat(64)}`];
  await confirmed(bench, "replaced", {
    boxes: boxes({
      ...Object.fromEntries(
        [
          { status: "reserved" },
          { status: "reserved", ...held },
          { status: "reserved", closed_reason: "seller-dropped" },
          { status: "invoking" },
          { status: "ambiguous" },
          { status: "provider-succeeded" },
          { status: "effect-applied" },
          { status: "failed-safe" },
        ].map((later, n) => [`by ${n}`, { purchase: real, later: [{ ...later, batch: other }] }]),
      ),
      "by one of no batch": { purchase: real, later: [{ status: "ambiguous" }] },
      "by one of a batch nobody knows": { purchase: real, later: [{ status: "ambiguous", batch: nobody }] },
      "by one after another": {
        purchase: real,
        later: [
          { status: "ambiguous", batch: nobody },
          { status: "effect-applied", batch: other },
        ],
      },
      "that is not bought itself": { purchase: { status: "ambiguous" }, later: [{ status: "ambiguous" }] },
    }),
  });
  await told(bench, "replaced");
}

/** What a seller confirmed, by how it is kept and what it says. */
export async function kept(bench: Bench) {
  const { compare } = bench;
  const [a, b, c, d] = smallOnes;
  const parcel = (...parcelReasons: readonly string[]): Box => ({ orders: [a!], as: { parcelReasons } });
  const parcels = [
    "declared-value-requires-parcel",
    "value-unverified",
    "shipping-option-requires-parcel",
    "product-type-requires-parcel",
    "weighed-over-letter-limit",
    "channel-requires-tracking",
    "too-heavy-for-letter",
    "too-thick-for-letter",
    "too-many-units-for-letter",
    "something else",
  ];
  await confirmed(bench, "notes", {
    boxes: {
      ...Object.fromEntries(parcels.map((reason) => [reason, parcel(reason)])),
      all: parcel(...parcels, "something else again"),
      "many cards and more": parcel("too-many-units-for-letter", "value-unverified"),
      signed: { orders: [a!, b!, c!], as: { signature: true, chosen: true, packageId: "box 2", weighed: true } },
      "of long ago": { orders: [d!], as: { weightOunces: undefined, packageId: "" } },
    },
    as: { separate: [recordOf(b!)], preferences: { maxLetterCards: 3, expeditedService: "Priority" } },
  });
  await told(bench, "notes");

  const four = Object.fromEntries([a!, b!, c!, d!].map((order) => [order, { orders: [order] }]));
  for (const covered of [0, 1, 3, 4, 9]) {
    const name = `a wallet that covers ${covered}`;
    await confirmed(bench, name, {
      boxes: { ...four, [d!]: { orders: [d!], purchase: { status: "effect-applied" } } },
      as: { covered },
    });
    await told(bench, name);
  }
  for (const [name, change] of [
    ["of today", {}],
    ["of old", { separate: undefined }],
    ["of nothing", { recordIds: [], packages: [] }],
  ] as const) {
    await confirmed(bench, name, { boxes: four, as: change });
    await told(bench, name);
  }

  const apart = { separate: [recordOf(a!), recordOf(b!)] };
  await confirmed(bench, "in parts", { boxes: four, as: apart, events: inParts((parts) => [...parts].reverse()) });
  await told(bench, "in parts");
  await confirmed(bench, "torn", { boxes: four, as: apart, events: inParts((parts) => parts.slice(1)) });
  for (const step of ["batch", "drop"] as const) {
    // They differ in one header: the 500 of the native host is that of every route.
    const [typescript, native] = await Promise.all(
      sides.map((side) => compare.alone(`${step} of a torn one`, side, about(bench, step, "torn"), "front", 500)),
    );
    compare.note(`${step} of a torn one`, typescript!.text === native!.text ? null : native!.text);
  }

  await confirmed(bench, "of a stranger's order", { boxes: { one: { orders: ["of a stranger"] } } });
  await confirmed(bench, "of a quarantined order", { boxes: { one: { orders: ["quarantined"] } } });
  for (const name of ["of a stranger's order", "of a quarantined order", "of nobody"])
    for (const step of ["batch", "drop"] as const)
      await refused(bench, `${step} ${name}`, 404, "not_found", about(bench, step, name));
  await refused(bench, "a batch that is no other label", 409, gone, about(bench, "drop", "of today"));
  await refused(bench, "a batch of nothing", 409, gone, about(bench, "drop", "of nothing"));
}
const box = "the label";
type Told = Readonly<{ notices: readonly Readonly<{ code: string }>[] }>;
type Another = Omit<Box, "orders" | "as"> &
  Readonly<{ age?: number; reason?: string; basis?: string; replaces?: string }>;
/** Another label for an order that had one, as its seller confirmed it. */
const another = (order: string, change: Another = {}): Batch => {
  const { age, reason = "second-box", basis = `basis of ${order}`, replaces, ...own } = change;
  return {
    kind: "confirmed-another",
    age,
    as: { another: { reason, basis, ...(replaces === undefined ? {} : { replaces }) } },
    boxes: { [box]: { orders: [order], as: { packageId: `box 2 of ${order}` }, ...own } },
  };
};
const nameOf = (batch: string) => purchaseOf(`${batch}, ${box}`);
const old = 20 * minute;

const holdOf = (batch: string) => ({
  accountId: seller,
  holdId: `hold_channel_label_${nameOf(batch)}`,
  paymentId: null,
  amount: "5.00",
});
const holds = (batch: string): Stored => [
  "settlement.wallet.spend-hold-placed",
  { ...holdOf(batch), currencyCode: "usd", placedAt: ago(hour), expiresAt: null },
];
const released = "settlement.wallet.spend-hold-released";
const returned = (batch: string): Stored => [
  released,
  { ...holdOf(batch), reason: "released", releasedAt: ago(minute) },
];
/** What the seller's wallet has on both sides. */
export async function pays({ databases }: Bench, events: readonly Stored[]) {
  for (const side of sides) {
    const db = databases.on(side, "settlement");
    const { rows } = await db.query<{ version: string }>(
      "SELECT current_version::text AS version FROM event_store_streams WHERE stream_id = $1",
      [wallet],
    );
    const after = Number(rows[0]?.version ?? 0);
    const opened: Stored = ["settlement.wallet.opened", { accountId: seller, currencyCode: "usd", openedAt: ago(day) }];
    await seedStreams(db, [
      { stream: wallet, events: after ? events : [opened, ...events], tenant, account: seller, after },
    ]);
  }
}

export const doors = ["front", "back", "front"] as const;
/** Drops a label at either host, and looks at what the seller is told of it. */
async function drops(bench: Bench, name: string, isDropped: boolean) {
  await told(bench, name);
  for (const [n, door] of doors.entries()) {
    const which = `drop ${n + 1} of ${name}, at the ${door}`;
    const { native } = await bench.compare.same(which, 200, about(bench, "drop", name), { door });
    const isRefused = native.json<Told>().notices[0]?.code === "drop-refused";
    bench.compare.note(which, isRefused === isDropped ? `was ${isRefused ? "" : "not "}refused` : null);
  }
  await told(bench, name);
}

/** Labels a seller gives up before they are bought, by how far their purchase was, and the money held for them. */
export async function dropped(bench: Bench) {
  const closing = { status: "reserved", closed_reason: "rate-changed" };
  const lapsedOne = { status: "reserved", ...lapsed };
  const without = [
    ["nobody recorded", true, {}],
    ["nobody recorded in time", true, { age: old }],
    ["that replaces one", true, { reason: "replacement", replaces: "purchase of another" }],
    ["recorded without a wallet", true, { purchase: { status: "reserved" } }],
    ["another purchase is as far as", true, "beside"],
    ["somebody is about to buy", false, { purchase: { status: "reserved", ...held } }],
    ["somebody closes", true, { purchase: { ...closing, ...held } }],
    ["being bought", false, { purchase: { status: "invoking", ...held } }],
    ["being bought by nobody", false, { purchase: { status: "invoking", ...lapsed } }],
    ["perhaps bought", false, { purchase: { status: "ambiguous" } }],
    ["paid for", false, { purchase: { status: "provider-succeeded" } }],
    ["bought", false, { purchase: { status: "effect-applied" } }],
    ["closed before", true, { purchase: { status: "failed-safe", closed_reason: "rate-changed" } }],
    ["voided", true, { purchase: givenUp }],
  ] as const satisfies readonly (readonly [string, boolean, Another | "beside"])[];
  const withHold = [
    ["with its money held", { purchase: { status: "reserved" } }],
    ["with its money held for long", { purchase: { status: "reserved" }, age: old }],
    ["somebody was about to buy", { purchase: lapsedOne }],
    ["somebody began to close", { purchase: closing }],
    ["somebody closed in part", { purchase: { ...closing, ...lapsed } }],
    ["recorded for a test", { purchase: { status: "reserved", provider_mode: "test" } }],
    ["with its money returned", { purchase: { status: "reserved" } }],
    ["closed with its money held", { purchase: { status: "failed-safe", closed_reason: "rate-changed" } }],
    ["whose wallet nobody can read", { purchase: { status: "reserved" } }],
  ] as const satisfies readonly (readonly [string, Another])[];

  for (const [n, [name, isDropped, change]] of without.entries()) {
    const order = smallOnes[n]!;
    // One that was confirmed from the same review has the place this one would take.
    const later = [{ status: "invoking", target_key: `${target(order)}:another:basis of ${order}` }];
    await confirmed(bench, name, another(order, change === "beside" ? { later } : change));
    await drops(bench, name, isDropped);
  }
  // Of two that were confirmed from one review, the second is dropped after the first.
  for (const name of ["one of two", "the other of two"]) await confirmed(bench, name, another(smallOnes[20]!));
  for (const name of ["one of two", "the other of two"]) await drops(bench, name, true);

  for (const [n, [name, change]] of withHold.entries())
    await confirmed(bench, name, another(smallOnes[30 + n]!, change));
  await pays(bench, [...withHold.map(([name]) => holds(name)), returned("with its money returned")]);
  for (const [name] of withHold) {
    if (name !== "whose wallet nobody can read") {
      await drops(bench, name, true);
      continue;
    }
    const rename = async (from: string, to: string) => {
      for (const side of sides)
        await bench.databases.on(side, "settlement").query(`ALTER TABLE ${from} RENAME TO ${to}`);
    };
    await rename("event_store_events", "parity_events");
    await drops(bench, name, true);
    await rename("parity_events", "event_store_events");
    await drops(bench, name, true);
  }
  for (const side of sides) {
    const { rows } = await bench.databases.on(side, "settlement").query<{
      count: string;
    }>("SELECT count(*)::text AS count FROM event_store_events WHERE stream_id = $1 AND event_type = $2", [wallet, released]);
    // One was returned before, and one belongs to a purchase that nobody drops.
    const is = rows[0]!.count;
    bench.compare.note(`what was returned on ${side}`, is === String(withHold.length - 1) ? null : `is ${is}`);
  }
}

const steps = ["ready", "batch", "drop"] as const;
/** What a request may say, and who may ask. */
export async function asked(bench: Bench) {
  const { compare, fixture } = bench;
  const attempt = attemptOf("nobody confirmed this");
  for (const step of steps) {
    for (const body of noObject) await refused(bench, `${step} with ${body}`, 400, invalid, post(bench, step, body));
    for (const [name, body] of [
      ["something else", { later: 1 }],
      ["null for a page", { cursor: null }],
      ["an empty page", { cursor: "" }],
      ["a page in capitals", { cursor: "A".repeat(128) }],
      ["a page that is too short", { cursor: "a".repeat(127) }],
      ["a page and more", { cursor: "a".repeat(128), later: 1 }],
      ["null for an attempt", { attempt: null }],
      ["an empty attempt", { attempt: "" }],
      ["an attempt in capitals", { attempt: attempt.toUpperCase() }],
      ["an attempt with a space", { attempt: ` ${attempt}` }],
      ["an attempt without its lines", { attempt: attempt.replaceAll("-", "") }],
      ["an attempt and more", { attempt, later: null }],
      ["an attempt in a list", { attempt: [attempt] }],
    ] as const)
      await refused(bench, `${step} with ${name}`, 400, invalid, post(bench, step, body));
  }
  await refused(bench, "ready with an attempt", 400, invalid, post(bench, "ready", { attempt }));
  for (const step of ["batch", "drop"] as const)
    await refused(bench, `${step} with nothing`, 400, invalid, post(bench, step, {}));
  const nobodys = { cursor: "0".repeat(128) };
  await refused(bench, "a page nobody signed", 409, gone, post(bench, "ready", nobodys));

  for (const [name, caller] of Object.entries(fixture.callers))
    for (const step of steps) {
      const no = refusal(caller, view) ?? (step === "drop" ? refusal(caller, manage) : null);
      const status = no ?? (step === "ready" ? 200 : 404);
      // The pages of an agent are signed with what only the TypeScript API has.
      const relayed = status === 200 && name.includes("agent");
      const body = step === "ready" ? {} : { attempt };
      const ask = post(bench, step, body, name as CallerName);
      await compare.same(`${step} by ${name}`, status, ask, { relayed });
      // Who may not is told so before anybody reads what was sent.
      if (no) await compare.same(`${step} of no JSON by ${name}`, no, post(bench, step, "{", name as CallerName));
    }
}

type Unfinished = Readonly<{ attempt: string; checkingCount: number; toShipCount: number }>;
type Queue = Readonly<{
  orderCount: number;
  items: readonly Readonly<{ externalOrderReference: string }>[];
  nextCursor: string | null;
  unfinished: readonly Unfinished[];
}>;
/** Every order there is to choose, and the batches that are not finished. */
async function chosenFrom(bench: Bench, name: string) {
  const orders: string[] = [];
  let cursor: string | null | undefined;
  let unfinished: readonly Unfinished[] = [];
  for (let n = 1; cursor !== null; n += 1) {
    const ask = post(bench, "ready", cursor === undefined ? {} : { cursor });
    const page = (await bench.compare.same(`${name}, page ${n}`, 200, ask)).native.json<Queue>();
    await bench.compare.same(`${name}, page ${n} at the back`, 200, ask, { door: "back" });
    orders.push(...page.items.map((order) => order.externalOrderReference));
    ({ nextCursor: cursor, unfinished } = page);
    if (cursor === null && orders.length !== page.orderCount)
      bench.compare.note(name, `has ${orders.length} orders of ${page.orderCount}`);
  }
  return { orders, unfinished };
}
/** Work on the label of an order that no batch here names, on these sides. */
export async function works({ databases }: Bench, name: string, order: string, key: string, change: Data, on = sides) {
  const row = operation(name, recordOf(order), key, {
    seller_account_id: seller,
    target_key: target(order),
    ...change,
  });
  for (const side of on) await insert(databases.on(side, context), operations, row);
}
/** The purchase of an order that shares a package, whose label is bought for the package's first order. */
export async function fence(
  bench: Bench,
  name: string,
  order: string,
  lead: string,
  leadIs: Data | null,
  change: Data = {},
) {
  const batch = `package of ${name}`;
  if (leadIs)
    await works(bench, `lead of ${name}`, lead, keyOf(batch, recordOf(lead)), {
      target_key: `target of ${name}`,
      ...leadIs,
    });
  await works(bench, `fence of ${name}`, order, keyOf(batch, recordOf(order)), {
    status: "reserved",
    request_json: { batch, combinedInto: recordOf(lead) },
    ...change,
  });
}

/** Which orders a seller may still choose, by the labels they have. */
export async function choosing(bench: Bench) {
  const { compare } = bench;
  const { orders: before } = await chosenFrom(bench, "before there are labels");
  const small = smallOnes.values();
  const next = () => small.next().value!;
  const left: string[] = [];
  const own = (name: string) => keyOf(`cpb_${name}`, name);
  for (const [name, isLeftOut, change] of [
    ["bought", true, {}],
    ["recorded", true, { status: "reserved" }],
    ["being bought", true, { status: "invoking", ...held }],
    ["perhaps bought", true, { status: "ambiguous" }],
    ["paid for", true, { status: "provider-succeeded" }],
    ["not bought", false, { status: "failed-safe", closed_reason: "rate-changed" }],
    ["void", false, { operation_kind: "void-label" }],
    ["of another seller", false, { seller_account_id: accounts.stranger }],
    ["of another tenant", false, { tenant_id: tenant }],
  ] as const satisfies readonly (readonly [string, boolean, Data])[]) {
    const order = next();
    await works(bench, `an order that is ${name}`, order, own(name), change);
    if (isLeftOut) left.push(order);
  }
  for (const [name, isLeftOut, targeted] of [
    ["another", true, (order: string) => `${target(order)}:another:x`],
    ["a test", false, (order: string) => target(order, "test")],
    ["something longer", false, (order: string) => `${target(order)}ly`],
    ["another order", false, () => target("large")],
  ] as const) {
    const order = next();
    await works(bench, `an order with ${name}`, order, own(name), { target_key: targeted(order) });
    if (isLeftOut) left.push(order);
  }
  for (const [name, isLeftOut, lead, change] of [
    ["one that was bought", true, {}],
    ["one that was not", false, { status: "failed-safe", closed_reason: "rate-changed" }],
    ["one that may be", true, { status: "ambiguous" }],
    ["one nobody knows", true, null],
    ["one that was bought, held", true, {}, held],
    ["one that was not, held", true, { status: "failed-safe" }, held],
    ["one that was not, held for long", false, { status: "failed-safe" }, lapsed],
    ["one that was not, itself bought", true, { status: "failed-safe" }, { status: "effect-applied" }],
    ["one of no batch", true, {}, { request_json: { combinedInto: recordOf("large") } }],
  ] as const satisfies readonly (readonly [string, boolean, Data | null, Data?])[]) {
    const [order, first] = [next(), next()];
    await fence(bench, name, order, first, lead, change);
    if (isLeftOut) left.push(order);
  }
  const { orders: after } = await chosenFrom(bench, "with labels");
  const right = before.filter((order) => !left.includes(order));
  compare.note("the orders with labels", String(after) === String(right) ? null : `leave ${String(after)}`);

  // The last order of a page gets a label before the next page is read.
  const first = await compare.same("a first page", 200, post(bench, "ready", {}));
  const { items, nextCursor } = first.native.json<Queue>();
  const last = items.at(-1)!.externalOrderReference;
  await works(bench, "the last of a page", last, own(last), {});
  const ask = post(bench, "ready", { cursor: nextCursor });
  const { status } = (await compare.ask(ask)).typescript;
  await compare.same("a page after an order with a label", status, ask);
  await chosenFrom(bench, "after that");

  // What an order is told by is made by the TypeScript API alone.
  await everywhere(
    bench,
    `UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions SET pick_summary = NULL
     WHERE channel_fulfillment_record_id = $1`,
    [recordOf("observed")],
  );
  await compare.same("before an order is told", 200, post(bench, "ready", {}), { relayed: true });
  await chosenFrom(bench, "once it is told");
}

/** Which batches a seller is offered to go on with. */
export async function goingOn(bench: Bench) {
  const { compare, databases } = bench;
  const [a, b, c] = smallOnes.slice(-3) as [string, string, string];
  const one = (purchase?: Data, more: Partial<Box> = {}): Batch => ({
    boxes: { [box]: { orders: [a], purchase, ...more } },
  });
  const checking = { status: "ambiguous" };
  for (const [name, isListed, batch] of [
    ["to begin", true, one()],
    ["to ship", true, one(real)],
    ["shipped", false, { boxes: { [box]: { orders: [b], purchase: real } } }],
    ["for a test", false, one(test)],
    ["to check", true, one(checking)],
    ["to buy", true, one({ status: "reserved" })],
    ["not bought", false, one({ status: "failed-safe", closed_reason: "rate-changed" })],
    ["bought long ago", false, one({ ...real, updated_at: ago(15 * day) })],
    ["bought and replaced", false, one(real, { later: [real] })],
    ["bought and perhaps replaced", true, one(real, { later: [checking] })],
    ["another to begin", true, another(a)],
    ["another nobody began in time", false, another(a, { age: old })],
    ["another that began in time", true, another(a, { age: old, purchase: { status: "reserved" } })],
    ["another that was dropped", false, another(a, { purchase: { status: "failed-safe" } })],
    [
      "several",
      true,
      {
        boxes: {
          one: { orders: [a, c], purchase: real },
          two: { orders: [b], purchase: checking },
          three: { orders: ["linked"] },
          four: { orders: ["bare"], purchase: { status: "failed-safe" } },
        },
      },
    ],
  ] as const satisfies readonly (readonly [string, boolean, Batch])[]) {
    await confirmed(bench, name, batch);
    if (name === "shipped")
      for (const side of sides)
        await seedStreams(databases.on(side, context), [
          {
            stream: `fulfillment.channel-package-${recordOf(b)}`,
            events: [["fulfillment.channel-package.dispatched", { packageId: recordOf(b), members: [] }]],
            tenant,
            account: seller,
          },
        ]);
    const ask = post(bench, "ready", {});
    const { unfinished } = (await compare.same(`a batch ${name}`, 200, ask)).native.json<Queue>();
    const isFirst = unfinished[0]?.attempt === attemptOf(name);
    compare.note(`a batch ${name}`, isFirst === isListed ? null : `is ${isFirst ? "" : "not "}listed`);
    compare.note(`a batch ${name}`, unfinished.length <= 5 ? null : `is one of ${unfinished.length}`);
  }
  // Neither of these keeps the others from being told.
  await confirmed(bench, "of a stranger, the newest", { boxes: { one: { orders: ["of a stranger"] } } });
  const newest = attemptOf("several");
  const { unfinished } = (
    await compare.same("a batch behind others", 200, post(bench, "ready", {}))
  ).native.json<Queue>();
  compare.note("a batch behind others", unfinished[0]?.attempt === newest ? null : "is not told");
}

/** Without an account of its own, or with one it cannot read, the host leaves all of it to the TypeScript API. */
export async function withoutAccount(bench: Bench) {
  for (const settings of [{ EASYPOST_API_KEY: "" }, { EASYPOST_MODE: "live" }] as readonly Readonly<
    Record<string, string>
  >[]) {
    await bench.restart(settings);
    const name = `a host with ${JSON.stringify(settings)}`;
    await confirmed(bench, name, another(smallOnes[0]!));
    for (const step of ["batch", "drop"] as const)
      await bench.compare.same(`${step} at ${name}`, 200, about(bench, step, name), { relayed: true });
    await bench.compare.same(`ready at ${name}`, 200, post(bench, "ready", {}), { relayed: true });
  }
  await bench.restart();
}

/** How often a purchase was taken up differs where a host died or many came at once. */
const settled = (bench: Bench, name: string) =>
  everywhere(bench, `UPDATE ${operations} SET lifecycle_generation = 0 WHERE key_digest = $1`, [
    keyOf(batchOf(name), recordOf(smallOnes[0]!)),
  ]);

/** The host dies at each step of a drop. Whoever asks again finishes it, and the money goes back once. */
export async function dropsCut(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  const purchase = { status: "reserved" };
  const change = (when: string): Caught => ({ table: operations, on: `BEFORE UPDATE ON ${operations}`, when });
  const event: Caught = {
    table: "event_store_events",
    on: "BEFORE INSERT ON event_store_events",
    when: `NEW.event_type = '${released}'`,
  };
  const commit: Caught = {
    ...event,
    kind: "CONSTRAINT",
    on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
  };
  for (const [at, where, write, isStored, left] of [
    ["the record", context, { ...change("true"), on: `BEFORE INSERT ON ${operations}` }, false, null],
    ["the reason", context, change("NEW.closed_reason IS NOT NULL AND OLD.closed_reason IS NULL"), false, "reserved"],
    ["the money", "settlement", event, false, "reserved, seller-dropped"],
    ["the commit of the money", "settlement", commit, true, "reserved, seller-dropped"],
    ["the end", context, change("NEW.status = 'failed-safe'"), false, "reserved, seller-dropped"],
  ] as const satisfies readonly (readonly [string, "fulfillment" | "settlement", Caught, boolean, string | null])[]) {
    const name = `a drop cut at ${at}`;
    await confirmed(bench, name, another(smallOnes[0]!, left === null ? {} : { purchase }));
    if (left !== null) await pays(bench, [holds(name)]);
    const ask = about(bench, "drop", name);
    await strike(bench, where, name, ask, write, isStored);
    const key = keyOf(batchOf(name), recordOf(smallOnes[0]!));
    const status = async () => {
      const { rows } = await native.query<{ status: string }>(
        `SELECT concat_ws(', ', status, closed_reason) AS status FROM ${operations} WHERE key_digest = $1`,
        [key],
      );
      return rows[0]?.status ?? null;
    };
    const now = await status();
    compare.note(name, now === left ? null : `is ${now}`);
    // Whoever died has it for a while.
    if (left !== null)
      for (const door of doors) {
        const { text } = await compare.alone(`${name}, too early`, "native", ask, door, 200);
        const isRefused = text.includes('"drop-refused"');
        compare.note(`${name}, too early`, isRefused === (left === "reserved") ? null : text);
      }
    await native.query(`UPDATE ${operations} SET claim_expires_at = $2 WHERE key_digest = $1`, [key, ago(hour)]);
    for (const door of doors) await compare.alone(`${name}, again`, "native", ask, door, 200);
    const then = await status();
    compare.note(`${name}, again`, then === "failed-safe, seller-dropped" ? null : `is ${then}`);
    await compare.alone(`${name}, on the other side`, "typescript", ask, "front", 200);
    await settled(bench, name);
    await told(bench, name);
  }
}

/** Many who drop one label or look at the orders at once, half of them at either host. */
export async function dropsAtOnce(bench: Bench) {
  const { compare, databases } = bench;
  const many = (ask: Ask) => Array.from({ length: crowded }, () => ask);
  for (const round of [1, 2, 3]) {
    for (const [name, purchase] of [
      [`nobody recorded, ${round} at once`, undefined],
      [`with money held, ${round} at once`, { status: "reserved" }],
    ] as const) {
      await confirmed(bench, name, another(smallOnes[0]!, { purchase }));
      if (purchase) await pays(bench, [holds(name)]);
      const ask = about(bench, "drop", name);
      await atOnce(bench, name, [200], many(ask));
      await compare.alone(name, "typescript", ask, "front", 200);
      await settled(bench, name);
      await told(bench, name);
    }
    const [name, order, lead] = [`looked at ${round} times`, smallOnes[50 + round]!, smallOnes[0]!];
    await fence(
      bench,
      name,
      order,
      lead,
      { status: "failed-safe" },
      { target_key: target(order, `initial:another:${round}`) },
    );
    const ask = post(bench, "ready", {});
    await atOnce(bench, name, [200], many(ask));
    await compare.alone(name, "typescript", ask, "front", 200);
    const { rows } = await databases
      .on("native", context)
      .query<{ status: string }>(`SELECT status FROM ${operations} WHERE operation_id = $1`, [`fence of ${name}`]);
    compare.note(name, rows[0]?.status === "failed-safe" ? null : `is ${rows[0]?.status}`);
    await everywhere(bench, `UPDATE ${operations} SET lifecycle_generation = 0 WHERE operation_id = $1`, [
      `fence of ${name}`,
    ]);
  }
}

/** With a test account a label has another place, and no money is held for it. */
export async function droppedForATest(bench: Bench) {
  await confirmed(bench, "nobody recorded for a test", another(smallOnes[0]!));
  const recorded = { status: "reserved", provider_mode: "test" };
  await confirmed(bench, "recorded for a test", another(smallOnes[1]!, { purchase: recorded }));
  for (const name of ["nobody recorded for a test", "recorded for a test"]) await drops(bench, name, true);
  const [real, test] = [smallOnes[2]!, smallOnes[3]!];
  await works(bench, "a real label", real, keyOf("real", real), {});
  await works(bench, "a test label", test, keyOf("test", test), {
    provider_mode: "test",
    target_key: target(test, "test"),
  });
  const { orders } = await chosenFrom(bench, "for a test");
  const is = [real, test].map((order) => orders.includes(order)).join();
  bench.compare.note("the orders for a test", is === "true,false" ? null : is);
}

/** Everything stored is the same on both sides, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts, carriers }: Bench) {
  const events = "to_jsonb(row) - 'global_position'";
  for (const [of, table, order, row] of [
    [
      context,
      operations,
      "tenant_id, key_digest",
      "to_jsonb(row) - '{claim_token,claim_expires_at}'::text[] || jsonb_build_object('is_claimed', claim_token IS NOT NULL)",
    ],
    [context, "event_store_streams", "stream_id", "to_jsonb(row)"],
    [context, "event_store_events", "stream_id, stream_version", events],
    ["settlement", "event_store_streams", "stream_id", "to_jsonb(row)"],
    ["settlement", "event_store_events", "stream_id, stream_version", events],
  ] as const) {
    const sql = `SELECT (${row})::text AS row FROM ${table} row ORDER BY ${order}`;
    const rows = await compare.rows(`${of}: ${table}`, (side: Side) => databases.on(side, of), sql);
    compare.note(`${of}: ${table} at all`, rows > 0 ? null : "none");
  }
  for (const side of sides) {
    const acts = carriers![side].asked().map(({ act }) => act);
    compare.note(`the ${side} carrier`, acts.length ? `was asked ${String(acts)}` : null);
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/sales/channel-postage/drop"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [n, secret] of [...fixture.secrets, seller, "9400 "].entries())
      compare.note(name, text.includes(secret) ? `hold secret ${n}` : null);
  }
}
