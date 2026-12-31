import { createHash } from "node:crypto";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { addressWords, seedStreams, type Appended, type Data, type Stored } from "./fulfillment-histories";
import { ago, day, hour } from "./times";

/** Who sends these off. No page of the channels shows the orders, so nobody picks or counts them. */
const seller = accounts.owner;
const tenant = "tnt_identity";
/** The tenant of the worker that accepted the orders, which no session has. */
const worker = "tnt_channels_worker";
const connections = { tcgplayer: id("con", 7), ebay: id("con", 8) } as const;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

export const dispatched = "fulfillment.channel-package.dispatched";
const packed = "fulfillment.channel-package.packed";
const answered = "fulfillment.channel-package.write-back-recorded";
const retried = "fulfillment.channel-package.write-back-retry-queued";

type Order = Readonly<{
  on?: keyof typeof connections;
  /** How many of each line, and what one costs. */
  lines?: readonly (readonly [number, string])[];
  /** What its record says otherwise. */
  record?: Data;
  then?: readonly string[];
  row?: Data;
}>;
type Box = Readonly<{
  /** Its orders, the first of which its label was bought for. */
  orders?: Readonly<Record<string, Order>>;
  letter?: true;
  /** What the package is called, for a label after the order's first. */
  called?: string;
  /** What was bought, besides the usual. Nothing was when it is null. */
  label?: Data | null;
  /** What is stored of the purchase otherwise. No purchase at all when it is null. */
  purchase?: Data | null;
  /** The void of its label, and the purchase that replaces it. */
  voided?: string;
  replaced?: string;
  /** What was done with the package. */
  then?: readonly Stored[];
}>;

const one: readonly (readonly [number, string])[] = [[1, "4.50"]];
/** Two orders in one package. */
const together = { "together 1": { lines: [[2, "4.50"], ...one] }, "together 2": {} } as const;
const letter = (order: Order): Box => ({ letter: true, orders: { "": order } });
const told = (box: string, kind: string, key: string, more: Data): Data => ({
  packageId: recordNamed(box),
  recordId: recordNamed(box),
  labelReference: `label of ${box}`,
  attemptKey: key,
  kind,
  occurredAt: ago(hour),
  ...more,
});
/** A package that left, and what its channel said to it. */
const left = (box: string, kind: string, answers: readonly (readonly [string, string])[] = [], label = box) => {
  const { recordId, labelReference, occurredAt } = told(box, kind, "", {});
  const member = { recordId, kind, attemptKey: "first", state: "pending" };
  const history: Stored[] = [[dispatched, { packageId: recordId, labelReference, occurredAt, members: [member] }]];
  for (const [key, state] of answers)
    history.push(
      state === "queued"
        ? [retried, told(box, kind, key, {})]
        : [answered, { ...told(box, kind, key, { state }), labelReference: `label of ${label}` }],
    );
  return history;
};
const counted = (box: string, ...counts: readonly number[]): Stored => [
  packed,
  {
    packageId: recordNamed(box),
    batchId: batchNamed("usual"),
    mode: "line",
    occurredAt: ago(hour),
    members: [
      {
        recordId: recordNamed(box),
        externalOrderReference: box,
        lines: counts.map((packedQuantity, n) => ({ lineId: `${box}/${n}`, quantity: 2, packedQuantity })),
      },
    ],
  },
];
const two: Readonly<Record<string, Order>> = {
  "": {
    lines: [
      [2, "4.50"],
      [2, "0.5"],
    ],
  },
};
/** Alike, for who come at once and for hosts that die. */
export const plain = Array.from({ length: 40 }, (_, n) => `plain ${n}`);

/** The packages of the batch where most things are tried. Each is named by its first order. */
const usual = {
  "together 1": { orders: together },
  counted: { orders: two },
  "counted by hand": { orders: two },
  cheap: letter({
    lines: [
      [1, "49.9"],
      [9, "0.01"],
    ],
  }),
  dear: letter({ lines: [[2, "25"]] }),
  "in another currency": letter({ record: { currencyCode: "CAD" } }),
  "without a price": letter({ lines: [[1, "4.500"]] }),
  "beyond a price": letter({ lines: [[1, "90071992547409.92"]] }),
  "letter from eBay": letter({ on: "ebay" }),
  "parcel from eBay": { orders: { "": { on: "ebay" } } },
  "without a carrier": { label: { carrierName: "" } },
  "by another carrier": { label: { carrierName: "DHL" } },
  "with a link": { label: { publicTrackingUrl: "https://example.test/track" } },
  "without a number": { label: { trackingIdentifier: null } },
  "with a blank number": { label: { trackingIdentifier: " \ufeff" } },
  "for a test": { purchase: { provider_mode: "test" } },
  "without a reference": { label: { providerLabelId: null } },
  "with a blank reference": { label: { providerLabelId: " " } },
  "without a label": { label: null },
  "never bought": { purchase: null },
  "perhaps bought": { purchase: { status: "ambiguous" } },
  "given up": { purchase: { status: "failed-safe", closed_reason: "label-voided" } },
  "of another key": { purchase: { subject_id: "cfr_other" } },
  "asked back": { voided: "reserved" },
  "asked back in vain": { voided: "failed-safe" },
  replaced: { replaced: "effect-applied" },
  "perhaps replaced": { replaced: "invoking" },
  "replaced in vain": { replaced: "failed-safe" },
  "packed in part": { orders: two, then: [counted("packed in part", 2, 1)] },
  "packed with another label": {
    orders: two,
    then: [[packed, { packageId: "", batchId: "cpb_other", mode: "all", members: [] }]],
  },
  packed: { orders: two, then: [counted("packed", 1, 2), counted("packed", 2, 2)] },
  "packed less": { orders: two, then: [counted("packed less", 2, 2), counted("packed less", 0, 2)] },
  "sent before": { then: left("sent before", "tracking") },
  noted: { then: [["fulfillment.channel-package.parity-noted", {}]] },
  "of an order nobody knows": { orders: { "": { then: ["parity-noted"] } } },
  "of an order that was sent": { orders: { "": { then: ["label-attached", "dispatched"] } } },
  "of an order that was cancelled": { orders: { "": { record: { status: "cancelled" } } } },
  "of two channels": { orders: { "of two channels": {}, "of the other channel": { on: "ebay" } } },
  "refused by its channel": { then: left("refused by its channel", "tracking", [["first", "rejected"]]) },
  "letter refused by its channel": {
    letter: true,
    then: left("letter refused by its channel", "shipped-no-tracking", [["first", "rejected"]]),
  },
  "letter refused by eBay": {
    ...letter({ on: "ebay" }),
    then: left("letter refused by eBay", "shipped-no-tracking", [["first", "rejected"]]),
  },
  "refused without a carrier": {
    label: { carrierName: null },
    then: left("refused without a carrier", "tracking", [["first", "rejected"]]),
  },
  "refused twice": {
    then: left("refused twice", "tracking", [
      ["first", "rejected"],
      ["second", "queued"],
      ["second", "rejected"],
    ]),
  },
  "asked again": {
    then: left("asked again", "tracking", [
      ["first", "rejected"],
      ["second", "queued"],
    ]),
  },
  "told its channel": { then: left("told its channel", "tracking", [["first", "applied"]]) },
  "may have told its channel": { then: left("may have told its channel", "tracking", [["first", "unknown"]]) },
  "answered out of turn": { then: left("answered out of turn", "tracking", [["never", "rejected"]]) },
  "answered for another label": {
    then: left("answered for another label", "tracking", [["first", "rejected"]], "something else"),
  },
  ...Object.fromEntries(plain.map((name) => [name, {}])),
} satisfies Readonly<Record<string, Box>>;
export type Parcel = keyof typeof usual;

/** A batch by what is odd about it. */
type Batch = Readonly<{
  boxes: Readonly<Record<string, Box>>;
  /** How its confirmation is stored. */
  as?: (batch: ReturnType<typeof confirmationOf>) => readonly Stored[];
  account?: string;
  tenant?: string;
}>;
const step = (name: string) => `fulfillment.channel-postage-batch.${name}`;
const inParts =
  (change: (parts: readonly Data[]) => readonly Data[], announced?: unknown) =>
  (batch: ReturnType<typeof confirmationOf>): readonly Stored[] => {
    const { recordIds, packages, ...head } = batch;
    const parts = packages.map((box, part) => ({
      batch: batch.batch,
      part,
      recordIds: [recordIds[part]],
      packages: [box],
    }));
    const [first, ...rest] = parts;
    const { part: _, ...begins } = first!;
    return [
      [step("confirmed-in-parts"), { ...head, parts: announced ?? parts.length, ...begins }],
      ...change(rest.map((part) => ({ separate: [], ...part }))).map((part): Stored => [step("confirmed-part"), part]),
    ];
  };
const three = (name: string) => Object.fromEntries([1, 2, 3].map((n) => [`${name} ${n}`, {}]));
const batches = {
  usual: { boxes: usual },
  "in parts": { boxes: three("in parts"), as: inParts((parts) => [...parts].reverse()) },
  "without a part": { boxes: three("without a part"), as: inParts((parts) => parts.slice(1)) },
  "with a part twice": { boxes: three("with a part twice"), as: inParts(([part]) => [part!, part!]) },
  "of no parts": { boxes: three("of no parts"), as: inParts((parts) => parts, 0) },
  "with parts it does not name": {
    boxes: three("unnamed"),
    as: (batch) => [[step("confirmed"), { ...batch, parts: 1 }]],
  },
  "of long ago": {
    boxes: three("long ago"),
    as: ({ separate: _, ...batch }) => [
      [
        step("confirmed"),
        {
          ...batch,
          packages: batch.packages.map(({ recordId, externalOrderReference, ...box }, n) => ({
            ...box,
            recordId,
            externalOrderReference,
            ...(n === 0 ? {} : { orders: n === 1 ? [] : [{ recordId, externalOrderReference, version: 1 }] }),
          })),
        },
      ],
    ],
  },
  "of another label": {
    boxes: { "another label": { called: "box 2" } },
    as: (batch) => [[step("confirmed-another"), { ...batch, another: { reason: "second-box", basis: "0" } }]],
  },
  "of nothing": { boxes: {}, as: () => [["fulfillment.channel-postage-batch.parity-noted", {}]] },
  "of somebody else": { boxes: { "of somebody else": {} }, account: accounts.stranger },
  "of another tenant": { boxes: { "of another tenant": {} }, tenant: "tnt_other" },
  "with an order that is not ours": {
    boxes: {
      "beside a stranger's": {},
      "a stranger's": { orders: { "": { row: { seller_account_id: accounts.stranger } } } },
    },
  },
  "with an order nobody owns": {
    boxes: {
      "beside nobody's": {},
      "nobody's": { orders: { "": { row: { status: "quarantined", tenant_id: null } } } },
    },
  },
} satisfies Readonly<Record<string, Batch>>;
export type BatchName = keyof typeof batches;
export function attemptOf(name: string) {
  const digits = sha(name);
  return [
    [0, 8],
    [8, 12],
    [12, 16],
    [16, 20],
    [20, 32],
  ]
    .map(([from, to]) => digits.slice(from, to))
    .join("-");
}

/** `postageBatchId` */
function batchNamed(name: string) {
  return `cpb_${sha(`channel-postage-batch/v1\n${seller}\n${attemptOf(name)}`)}`;
}
/** `packageKeyDigest` */
export const keyOf = (batch: string, record: string) => sha(`channel-postage-package/v1\n${batch}\n${record}`);
/** `channelLabelVoidDigest` */
export const voidKeyOf = (purchase: string) => sha(`channel-postage-void/v1\n${purchase}`);

const everyOrder = new Map<string, Order>();
for (const { boxes } of Object.values<Batch>(batches))
  for (const [name, { orders = { "": {} } }] of Object.entries(boxes))
    for (const [order, given] of Object.entries(orders)) everyOrder.set(order || name, given);

/** `channelFulfillmentRecordId` */
export function recordNamed(order: string): string {
  // The channel of an order is looked up late: the histories above name records before the orders are known.
  const on = order.includes("eBay") || order === "of the other channel" ? "ebay" : "tcgplayer";
  return `cfr_${sha(JSON.stringify([connections[on], on, order]))}`;
}
export const purchaseOf = (box: string) => `purchase of ${box}`;
export const packageStream = (box: string) => `fulfillment.channel-package-${box}`;
export const recordStream = (order: string) => `fulfillment.channel-fulfillment-record-${recordNamed(order)}`;

const ordersOf = (name: string, { orders = { "": {} } }: Box) => Object.keys(orders).map((order) => order || name);
function confirmationOf(name: string, boxes: Readonly<Record<string, Box>>) {
  const packages = Object.entries(boxes).map(([box, given]) => {
    const [first, ...others] = ordersOf(box, given).map((order) => ({
      recordId: recordNamed(order),
      externalOrderReference: order,
      version: 1,
    }));
    return {
      ...first!,
      tenantId: worker,
      mailpiece: given.letter ? "letter" : "parcel",
      service: given.letter ? "First" : "GroundAdvantage",
      amountCents: 512,
      currency: "USD",
      parcelReasons: [],
      signature: false,
      ...(others.length ? { others } : {}),
      ...(given.called ? { packageId: given.called } : {}),
    };
  });
  return {
    batch: batchNamed(name),
    attempt: attemptOf(name),
    digest: "0".repeat(64),
    recordIds: Object.entries(boxes).flatMap(([box, given]) => ordersOf(box, given).map(recordNamed)),
    separate: [] as readonly string[],
    totalCents: 512 * packages.length,
    currency: "USD",
    packages,
  };
}

function recordedAs(name: string, { on = "tcgplayer", lines = one, record }: Order) {
  return {
    channelFulfillmentRecordId: recordNamed(name),
    providerKey: on,
    connectionId: connections[on],
    externalOrderReference: name,
    sellerAccountId: seller,
    status: "active",
    orderedAt: ago(3 * day),
    createdAt: ago(2 * day),
    currencyCode: "USD",
    lines: lines.map(([quantity, unitPriceAmount], n) => ({
      lineId: `line-${n}`,
      saleKey: {
        version: "v1",
        providerKey: on,
        sellerEnvironmentLineage: "parity",
        orderLineIdentity: `${name}/${n}`,
      },
      inventoryItemId: null,
      storageLocationId: id("loc", 1),
      catalogItemId: null,
      productId: null,
      itemTitle: "Charizard",
      quantity,
      unitPriceAmount,
    })),
    origins: [],
    shipTo: { name: addressWords },
    exceptions: [],
    packagePlan: { packageCount: 1, packages: [{ packageId: `package of ${name}` }] },
    ...record,
  };
}

const did = (event: string): Stored => [`fulfillment.channel-fulfillment-record.${event}`, {}];
const streams: readonly Appended[] = [
  ...[...everyOrder].map(([name, order]) => ({
    stream: recordStream(name),
    events: [
      [`fulfillment.channel-fulfillment-record.created`, recordedAs(name, order)] as Stored,
      ...(order.then ?? []).map(did),
    ],
    tenant: worker,
    account: seller,
  })),
  ...Object.entries<Batch>(batches).flatMap(([name, { boxes, as, ...by }]) => {
    const batch = confirmationOf(name, boxes);
    const packages = Object.entries(boxes).filter(([, { then }]) => then);
    return [
      {
        stream: `fulfillment.channel-postage-batch-${batch.batch}`,
        events: as ? as(batch) : [[step("confirmed"), batch] as Stored],
        tenant: by.tenant ?? tenant,
        account: by.account ?? seller,
      },
      ...packages.map(([box, { then }]) => ({
        stream: packageStream(recordNamed(box)),
        events: then!,
        tenant,
        account: seller,
      })),
    ];
  }),
];
/** How many events there are of what was bought labels for. */
export const parcelEvents = streams.reduce((sum, { events }) => sum + events.length, 0);

/** Work on a label, as `reservePostageOperation` writes it. */
export const operation = (name: string, record: string, key: string, change: Data): Data => ({
  operation_key: name,
  operation_id: name,
  operation_kind: "purchase-usps-label",
  subject_kind: "channel-fulfillment-record",
  subject_id: record,
  tenant_id: worker,
  seller_account_id: seller,
  key_digest: key,
  target_key: `target of ${name}`,
  provider_name: "easypost",
  provider_mode: "production",
  idempotency_key: name,
  request_json: {},
  status: "effect-applied",
  created_at: ago(hour),
  updated_at: ago(hour),
  ...change,
});

export async function seedParcels(pool: PgTransactionalPool) {
  await seedStreams(pool, streams);
  for (const [name, { row }] of everyOrder)
    await insert(pool, "fulfillment_channel_fulfillment_record_tenant_resolutions", {
      channel_fulfillment_record_id: recordNamed(name),
      tenant_id: worker,
      seller_account_id: seller,
      status: "resolved",
      reason_code: "parity",
      resolved_at: ago(day),
      ...row,
    });
  const work = (row: Data) => insert(pool, "fulfillment_postage_label_operations", row);
  for (const [name, { boxes }] of Object.entries<Batch>(batches))
    for (const [box, { label = {}, purchase = {}, voided, replaced, ...given }] of Object.entries(boxes)) {
      const record = recordNamed(ordersOf(box, given)[0]!);
      const own = purchaseOf(box);
      const bought = {
        providerLabelId: `label of ${box}`,
        trackingIdentifier: `9400 ${box}`,
        carrierName: "USPS",
        postageAmountCents: 498,
        labelDocumentUrl: "https://example.test/label",
      };
      if (purchase)
        await work(
          operation(own, record, keyOf(batchNamed(name), record), {
            provider_result_json: label && { ...bought, ...label },
            ...purchase,
          }),
        );
      if (voided)
        await work(
          operation(`void of ${box}`, record, voidKeyOf(own), { operation_kind: "void-label", status: voided }),
        );
      if (replaced)
        await work(
          operation(`after ${box}`, record, sha(`after ${box}`), { status: replaced, request_json: { replaces: own } }),
        );
    }
}
