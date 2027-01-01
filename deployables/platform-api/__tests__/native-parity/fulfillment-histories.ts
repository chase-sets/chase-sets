import { createHash } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { ago, day, hour, minute } from "./times";

export type Data = Readonly<Record<string, unknown>>;
export type Stored = readonly [type: string, payload: Data];
/** What is stored at the end of a stream, by whom. */
export type Appended = Readonly<{
  stream: string;
  events: readonly Stored[];
  tenant?: string;
  account?: string;
  /** How many events the stream has already that are not among these. */
  after?: number;
}>;

/** Of an address or of what an answer says of a change. No log holds it. */
export const addressWords = "parity-address-words";

const tenant = "tnt_identity";
export const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const digest = (n: number, seller: string) =>
  createHash("sha256")
    .update(`shipment-mutation-key/v1\n${tenant}\n${seller}\n${key(n)}`)
    .digest("hex");

export const created = (shipment: string, change: Data = {}): Stored => [
  "fulfillment.shipment.created",
  {
    shipmentId: shipment,
    orderId: id("ord", 1),
    buyerAccountId: accounts.recovery,
    sellerAccountId: accounts.owner,
    shippingOption: "standard",
    shippingDestinationSnapshot: { name: addressWords, line1: "1 Main St" },
    shippingOriginSnapshot: { name: addressWords, line1: "2 Side St" },
    shippingPlanSnapshot: null,
    lines: [
      {
        lineId: id("spl", 1),
        orderLineId: id("oln", 1),
        catalogItemId: id("cit", 1),
        productId: "product_1",
        itemTitle: "Charizard",
        itemSubtitle: null,
        productSummary: null,
        quantity: 1,
      },
    ],
    createdAt: ago(9 * day),
    ...change,
  },
];
export const did = (step: string, data: Data = {}): Stored => [`fulfillment.shipment.${step}`, data];

/** Each step leaves a shipment in another status. */
const steps = [
  did("packing-started", { startedAt: ago(8 * day) }),
  did("package-prepared", { packageCount: 1, preparedAt: ago(7 * day) }),
  did("label-attached", { postageProviderLabelId: "label-1", attachedAt: ago(6 * day) }),
  did("dispatched", { dispatchedAt: ago(5 * day) }),
  did("delivered", { deliveredAt: ago(4 * day) }),
  did("returned", { returnedAt: ago(3 * day), reason: null }),
  did("exception-raised", { exceptionType: "other", notes: null, raisedAt: ago(2 * day) }),
];
const labelled = steps.slice(0, 3);
const refund = (refundStatus: string, label = "label-1") =>
  did("label-refund-status-recorded", { postageProviderLabelId: label, refundStatus, refundReference: null });

/** Shipments of the owner by number, or by name, and what happened to each. */
const told: readonly (readonly [number | string, readonly Stored[]])[] = [
  ...Array.from({ length: steps.length + 1 }, (_, n) => [101 + n, steps.slice(0, n)] as const),
  [109, [did("cancelled", { cancelledAt: ago(day) })]],
  [110, [...labelled, did("label-voided", { refundStatus: "submitted", voidedAt: ago(day) })]],
  [111, [...labelled, did("label-voided", { refundStatus: "rejected", voidedAt: ago(day) })]],
  [112, [...labelled, refund("refunded", "label-2")]],
  [113, [...labelled, refund("refunded")]],
  [114, [did("cancellation-conflict-recorded", { orderId: id("ord", 1), origin: "order-cancelled", reason: "x" })]],
  [115, [steps[0]!, did("packing-line-confirmed", { lineId: id("spl", 1), confirmedAt: ago(day) })]],
  // It stays with who sold it first.
  [116, [created(id("shp", 116), { sellerAccountId: accounts.stranger })]],
  ["shp_é", []],
  ["shp_a b", [steps[0]!]],
  ["shp_a/b?c", []],
];
const named = (shipment: number | string) => (typeof shipment === "number" ? id("shp", shipment) : shipment);
export const withHistory = told.map(([shipment]) => shipment);

/** Shipments whose history is not the owner's to read, or is none. */
export const notTheirs = { tenant: 121, tenants: 122, seller: 123, sellerNow: 124, none: 125 } as const;
/** Shipments with something stored that nobody writes. */
export const unreadable = { type: 131, lines: 132, another: 133 } as const;
export const ofStream = (shipment: number | string) => `fulfillment.shipment-${named(shipment)}`;
const shipments: readonly Appended[] = [
  ...told.map(([shipment, events]) => ({
    stream: ofStream(shipment),
    events: [created(named(shipment)), ...events],
  })),
  { stream: ofStream(notTheirs.tenant), events: [created(named(notTheirs.tenant))], tenant: "tnt_other" },
  { stream: ofStream(notTheirs.tenants), events: [created(named(notTheirs.tenants))] },
  { stream: ofStream(notTheirs.tenants), events: [steps[0]!], tenant: "tnt_other" },
  {
    stream: ofStream(notTheirs.seller),
    events: [created(named(notTheirs.seller), { sellerAccountId: accounts.stranger })],
  },
  {
    stream: ofStream(notTheirs.sellerNow),
    events: [
      created(named(notTheirs.sellerNow), { sellerAccountId: accounts.stranger }),
      created(named(notTheirs.sellerNow)),
    ],
  },
  { stream: ofStream(unreadable.type), events: [created(named(unreadable.type)), did("parity-noted")] },
  { stream: ofStream(unreadable.lines), events: [created(named(unreadable.lines), { lines: [] })] },
  {
    stream: ofStream(unreadable.another),
    events: [created(named(unreadable.another), { sellerAccountId: accounts.stranger }), did("parity-noted")],
  },
];

const response = { shipmentId: id("shp", 101), version: 2, status: "packing", words: addressWords, part: 1.5 };
const receipt = (change: Data = {}): Data => ({
  schemaVersion: 1,
  receiptKind: "fulfillment-attempt",
  commandKind: "start-packing",
  subjectKind: "shipment",
  subjectId: id("shp", 101),
  target: null,
  requestHash: "hash",
  resultClass: "succeeded",
  reason: "applied",
  subjectVersion: 2,
  response,
  ...change,
});
const closed = "fulfillment.mutation-attempt-closed.v1";
const closedBefore = "fulfillment.shipment.mutation-attempt-closed.v1";
const before = (change: Data = {}): Data => {
  const { subjectKind: _, subjectId, subjectVersion, ...rest } = receipt();
  return {
    ...rest,
    receiptKind: "shipment-attempt",
    shipmentId: subjectId,
    shipmentVersion: subjectVersion,
    ...change,
  };
};
type Attempt = Readonly<{ name: string; events: readonly Stored[]; status: 200 | 409; tenant?: string }>;
/** What each key of a change to the first shipment came to, by its place in this list. */
export const attempts: readonly Attempt[] = [
  { name: "one that was made", events: [[closed, receipt()]], status: 200 },
  { name: "one that changed nothing", events: [[closed, receipt({ resultClass: "unchanged" })]], status: 200 },
  { name: "one that was refused", events: [[closed, receipt({ resultClass: "failed-safe" })]], status: 200 },
  { name: "one of another class", events: [[closed, receipt({ resultClass: "other" })]], status: 200 },
  { name: "one stored as before", events: [[closedBefore, before()]], status: 200 },
  { name: "one stored as before and refused", events: [[closed, before({ resultClass: "failed-safe" })]], status: 200 },
  { name: "one of another shipment", events: [[closed, receipt({ subjectId: id("shp", 102) })]], status: 409 },
  { name: "one of another shipment before", events: [[closedBefore, before({ shipmentId: "x" })]], status: 409 },
  { name: "one of something else", events: [[closed, receipt({ subjectKind: "return-shipment" })]], status: 409 },
  { name: "one of a later form", events: [[closed, receipt({ schemaVersion: 2 })]], status: 409 },
  { name: "one of another kind", events: [[closed, receipt({ receiptKind: "other" })]], status: 409 },
  { name: "one stored twice", events: [1, 2].map(() => [closed, receipt()] as const), status: 409 },
  { name: "one that is no attempt", events: [did("packing-started")], status: 409 },
  { name: "one of another tenant", events: [[closed, receipt()]], status: 409, tenant: "tnt_other" },
];

const work = (n: number, change: Data) => ({
  operation_key: `recovery-${n}`,
  operation_id: id("plo", n),
  operation_kind: "purchase-usps-label",
  subject_kind: "shipment",
  subject_id: id("shp", 101),
  tenant_id: tenant,
  seller_account_id: accounts.owner,
  key_digest: digest(n, accounts.owner),
  target_key: `target-${n}`,
  provider_name: "easypost",
  provider_mode: "test",
  idempotency_key: `recovery-key-${n}`,
  request_json: {},
  created_at: ago(2 * hour + n * minute),
  updated_at: ago(hour),
  ...change,
});
const claimed = { claim_token: "claim", claim_expires_at: ago(-hour) };
/** Work on a label by the key it was asked with, and what that key is told. */
export const labelWork = [
  [201, "provider-pending", { status: "reserved" }],
  [202, "provider-pending", { status: "provider-succeeded", operation_kind: "void-label" }],
  [203, "provider-pending", { status: "invoking", ...claimed }],
  [204, "ambiguous", { status: "invoking", ...claimed, claim_expires_at: ago(minute) }],
  [205, "ambiguous", { status: "invoking", ...claimed, claim_token: "" }],
  [206, "ambiguous", { status: "invoking", ...claimed, claim_token: null }],
  [207, "ambiguous", { status: "invoking", ...claimed, claim_expires_at: null }],
  [208, "ambiguous", { status: "ambiguous", ...claimed }],
  [209, "succeeded", { status: "effect-applied" }],
  [210, "failed-safe", { status: "failed-safe" }],
  [211, "failed-safe", { status: "failed-safe", closed_reason: "carrier-refused" }],
  [212, "conflict", { status: "failed-safe", closed_reason: "active-target-conflict" }],
  // Of something else, or of a shipment nobody is known to own.
  [213, "confirming", { status: "effect-applied", subject_id: id("shp", 102) }],
  [214, "confirming", { status: "effect-applied", subject_kind: "return-shipment" }],
  [215, "confirming", { status: "effect-applied", tenant_id: "tnt_other" }],
  [216, "confirming", { status: "effect-applied", seller_account_id: accounts.stranger }],
] as const satisfies readonly (readonly [number, string, Data])[];
/** Work on the labels of shipments that are not known to be the owner's: what is known, by key. */
export const unknownWork = [
  [221, 102, { status: "quarantined", tenant_id: null, seller_account_id: null }],
  [222, 103, { status: "resolved", tenant_id: tenant, seller_account_id: accounts.stranger }],
  [223, 104, { status: "resolved", tenant_id: "tnt_other", seller_account_id: accounts.owner }],
  [224, 105, null],
] as const satisfies readonly (readonly [number, number, Data | null])[];
export const known = (shipment: number, change: Data) => ({
  shipment_id: id("shp", shipment),
  tenant_id: tenant,
  seller_account_id: accounts.owner,
  status: "resolved",
  reason_code: "parity",
  resolved_at: ago(day),
  ...change,
});

const preference = (account: string, preferences: Data): Appended => ({
  stream: `fulfillment.channel-shipping-preferences-${account}`,
  events: [["fulfillment.channel-shipping-preferences.set", { preferences }]],
  account,
});
export const savedPreferences = {
  maxLetterCards: 12,
  envelopeWeightOunces: 0.7,
  parcelPackingWeightOunces: 3,
  expeditedService: "GroundAdvantage",
};

const launch = "fulfillment.seller-shipping-support.launch.v1";
const support = (prepaid: string, later: string) => ({
  launchPolicyId: launch,
  "prepaid-label": prepaid,
  "seller-label-later": later,
});
export const asked = {
  origin: {
    name: ` ${addressWords} `,
    line1: "2 Side St",
    line2: " ",
    city: "Austin",
    state: "TX",
    postalCode: "78701",
    country: "us",
  },
  labelPreference: "seller-label-later",
};
export const kept = {
  origin: { ...asked.origin, name: addressWords, line2: null, country: "US" },
  labelPreference: asked.labelPreference,
  shipFromLocationId: "sfl_parity",
};
type Owner = Readonly<{ kind: "account"; accountId: string } | { kind: "anonymous"; anonymousSellListId: string }>;
export const guest = (name: string): Owner => ({ kind: "anonymous", anonymousSellListId: `anon_${name}` });
export const seller = (accountId: string): Owner => ({ kind: "account", accountId });
export const streamOf = (owner: Owner) =>
  `fulfillment.seller-shipping-${owner.kind === "account" ? `account:${owner.accountId}` : `anonymous:${owner.anonymousSellListId}`}`;

const both = support("enabled", "enabled");
const less = support("enabled", "revoked");
const stateOf = (owner: Owner, revision: number, change: Data = {}) => ({
  owner,
  revision,
  setup: null,
  support: null,
  mergedIntoAccountId: null,
  ...change,
});
export const setUp = (owner: Owner, revision: number, change: Data = {}): Stored => [
  "fulfillment.seller-shipping.setup-recorded.v1",
  {
    state: stateOf(owner, revision, { setup: kept, ...change }),
    operation: { kind: "setup", setup: asked },
    audit: null,
  },
];
const supported = (owner: Owner, revision: number, setup: Data | null, before: Data | null): Stored => {
  const by = { userId: id("usr", 9), membershipId: id("mem", 9), reason: "Asked for", operationId: `op-${revision}` };
  const after = before ? less : both;
  return [
    "fulfillment.seller-shipping.support-recorded.v1",
    {
      state: stateOf(owner, revision, { setup, support: after }),
      operation: {
        kind: "support",
        owner,
        action: before ? "revoke" : "initialize",
        labelPreference: before ? "seller-label-later" : null,
        ...by,
      },
      audit: { ...by, owner, before, after, revision },
    },
  ];
};
export const left = (owner: Owner, revision: number): Stored => [
  "fulfillment.seller-shipping.anonymous-invalidated.v1",
  {
    state: stateOf(owner, revision, { setup: kept, support: less, mergedIntoAccountId: accounts.owner }),
    operation: { kind: "invalidate", targetAccountId: accounts.owner },
    audit: null,
  },
];

/** How a setup came to be, up to each status it can have. */
export const course = (owner: Owner) => [
  supported(owner, 1, null, null),
  setUp(owner, 2, { support: both }),
  supported(owner, 3, kept, both),
];
/** The lists guests sell from, by what the setup of each is, with the status it is told. */
export const guestLists = {
  none: "missing",
  saved: "missing",
  supported: "missing",
  enabled: "enabled",
  revoked: "revoked",
  left: "invalidated",
} as const;
/** Accounts that saved a setup before Fulfillment knew them, so that nobody has turned shipping on. */
const awaiting = [accounts.recovery, accounts.platform];
/** The same for setups nobody can have stored so. */
export const oddLists = ["behind", "another", "more", "type", "unexplained", "nameless", "place", "support"] as const;
const odd = (name: (typeof oddLists)[number], events: (owner: Owner) => readonly Stored[]): Appended => ({
  stream: streamOf(guest(name)),
  events: events(guest(name)),
});
const setups: readonly Appended[] = [
  { stream: streamOf(guest("saved")), events: [setUp(guest("saved"), 1)] },
  { stream: streamOf(guest("supported")), events: course(guest("supported")).slice(0, 1) },
  { stream: streamOf(guest("enabled")), events: course(guest("enabled")).slice(0, 2) },
  { stream: streamOf(guest("revoked")), events: course(guest("revoked")) },
  { stream: streamOf(guest("left")), events: [...course(guest("left")), left(guest("left"), 4)] },
  { stream: streamOf(seller(accounts.stranger)), events: course(seller(accounts.stranger)) },
  ...awaiting.map((account) => ({ stream: streamOf(seller(account)), events: [setUp(seller(account), 1)] })),
  odd("behind", (owner) => [setUp(owner, 2)]),
  odd("another", () => [setUp(guest("saved"), 1)]),
  odd("more", (owner) => [setUp(owner, 1, { later: true })]),
  odd("type", (owner) => [["fulfillment.seller-shipping.other.v1", setUp(owner, 1)[1]]]),
  odd("unexplained", (owner) => [setUp(owner, 1, { setup: { ...kept, labelPreference: "prepaid-label" } })]),
  odd("nameless", (owner) => [setUp(owner, 1, { setup: { ...kept, origin: { ...kept.origin, name: " " } } })]),
  odd("place", (owner) => [setUp(owner, 1, { setup: { ...kept, shipFromLocationId: "loc_1" } })]),
  odd("support", (owner) => [setUp(owner, 1, { support: { ...both, launchPolicyId: "other" } })]),
];

const appended: readonly Appended[] = [
  ...shipments,
  ...attempts.map(({ events, tenant: of }, n) => ({
    stream: `fulfillment.shipment-mutation-attempt-${tenant}-${accounts.owner}-${digest(n + 1, accounts.owner)}`,
    events,
    ...(of ? { tenant: of } : {}),
  })),
  preference(accounts.owner, { ...savedPreferences, maxLetterCards: 3 }),
  preference(accounts.owner, { ...savedPreferences, later: true }),
  ...setups,
];
export const eventsOf = (streams: readonly Appended[]) => streams.reduce((sum, { events }) => sum + events.length, 0);
/** How many events these histories are. */
export const historied = eventsOf(appended);

export async function seedStreams(pool: PgTransactionalPool, streams: readonly Appended[]) {
  const store = createPostgresEventStore({ pool });
  const lengths = new Map<string, number>();
  for (const { stream, events, tenant: of = tenant, account = accounts.owner, after = 0 } of streams) {
    const length = lengths.get(stream) ?? after;
    await store.appendToStream({
      streamId: stream,
      expectedVersion: length || "no_stream",
      context: {
        tenantId: of,
        audit: { performedByUserId: id("usr", 1), forAccountId: account },
      } as unknown as EventStoreContext,
      events: events.map(([eventType, payload]) => ({ eventType, payload: payload as never })),
    });
    lengths.set(stream, length + events.length);
  }
}

export async function seedHistories(pool: PgTransactionalPool) {
  await seedStreams(pool, appended);
  await insert(pool, "fulfillment_shipment_tenant_resolutions", known(101, {}));
  for (const [, shipment, change] of unknownWork)
    if (change) await insert(pool, "fulfillment_shipment_tenant_resolutions", known(shipment, change));
  for (const [n, , change] of labelWork) await insert(pool, "fulfillment_postage_label_operations", work(n, change));
  for (const [n, shipment] of unknownWork)
    await insert(
      pool,
      "fulfillment_postage_label_operations",
      work(n, { status: "effect-applied", subject_id: id("shp", shipment) }),
    );
}
