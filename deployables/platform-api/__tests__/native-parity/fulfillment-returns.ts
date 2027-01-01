import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { readable, type Answer } from "./compare";
import { addressWords, eventsOf, seedStreams, type Appended, type Stored } from "./fulfillment-histories";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** Only who works at a facility may see a tracking number. No log holds it. */
const tracking = "parity-tracking-words";
export const returnSecrets = [tracking, addressWords];

/** Facilities by what is there. */
export const facilities = {
  busy: "fac_parity busy",
  tidy: "fac_parity_tidy",
  unnamed: "fac_parity_unnamed",
  odd: "fac_parity_odd",
  open: "fac_parity_open",
  /** Whose people take parcels in. Its name has something in it that no key of a bucket has. */
  fresh: "fac_parity new/1",
  none: "fac_parity_none",
} as const;
const numbers = '{"whole":1.0,"small":1e-7,"large":1e21,"exact":12345678901234567890,"minus":-0.0}';
const words = "Glurak: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";
const outbound = id("shp", 8_001);

export const returned = (n: number, change: Row = {}) => ({
  return_shipment_id: id("rsh", n),
  remedy_id: id("rem", n),
  support_request_id: id("spr", n),
  order_id: id("ord", n),
  outbound_shipment_id: outbound,
  return_directive: "return-to-facility",
  status: "requested",
  ship_from_snapshot: { name: addressWords, line1: "1 Main St" },
  destination_snapshot: { name: "Facility", line1: addressWords },
  facility_id: facilities.busy,
  facility_config_version: "1",
  selection_policy_version: "1",
  label_status: "pending",
  cost_payer: "platform",
  ship_by_deadline_at: ago(-5 * day),
  return_by_deadline_at: ago(-9 * day),
  policy_version: "return-1",
  idempotency_key: `return-${n}`,
  requested_at: ago(9 * day),
  updated_at: ago(day),
  ...change,
});
const intake = (...types: readonly string[]) => ({
  facilityId: facilities.busy,
  receivedAt: ago(2 * day),
  measuredWeightOunces: 4.5,
  evidence: [{ attachmentId: "evidence-1", storageKey: "returns/evidence-1" }],
  discrepancies: types.map((type) => ({ type, owner: "facility", nextAction: words })),
});

/** Returns by what is special about each. */
export const parcels = {
  full: 1,
  first: 2,
  corrected: 20,
  bare: 21,
  twice: 22,
  twiceMore: 23,
  itself: 24,
  cancelled: 25,
  expired: 26,
  type: 31,
  metadata: 32,
  intake: 33,
  correction: 34,
  empty: 35,
  nowhere: 41,
} as const;

/** Returns at a facility whose people change them, by what is special about each. */
export const open = {
  ready: 60,
  untaken: 61,
  bare: 62,
  other: 63,
  early: 64,
  undated: 65,
  misdated: 66,
  ended: 67,
  again: 68,
  nobody: 69,
  type: 70,
  metadata: 71,
  held: 72,
  overtaken: 73,
  cut: 74,
  lost: 75,
  crowd: 76,
  twice: 77,
  twiceMore: 78,
} as const;
/** Returns that are on their way to a facility, by what is special about each. */
export const fresh = {
  asked: 80,
  delivered: 81,
  cancelled: 82,
  expired: 83,
  taken: 84,
  seller: 85,
  elsewhere: 86,
  other: 87,
  nobody: 88,
  bare: 89,
  held: 90,
  overtaken: 91,
  ended: 92,
  cut: 93,
  lost: 94,
  crowd: 95,
  pictured: 96,
} as const;
/** Parcels without a name at the first of these facilities. */
export const unnamed = {
  known: 20,
  done: 21,
  bare: 22,
  type: 23,
  held: 24,
  overtaken: 25,
  cut: 26,
  lost: 27,
  crowd: 28,
} as const;
/** The tracking number of the first of those returns. */
export const openTracking = "parity-open";
const tracked: Readonly<Record<number, Row>> = {
  [open.ready]: { tracking_identifier: openTracking },
  [open.twice]: { tracking_identifier: "parity-open-twice" },
  [open.twiceMore]: { tracking_identifier: "parity-open-twice" },
};
/** What the page of a return says of a picture. */
const pictured = (name: string, change: Row = {}) => ({
  attachmentId: name,
  storageKey: pictureKey(name),
  contentType: "image/jpeg",
  retentionUntil: ago(-day),
  ...change,
});
export const pictureKey = (name: string) => `return-intake/shown/${name}`;
/** Pictures of a return and of a parcel without a name, by what is special about each. */
const shownPictures = [
  pictured("ready"),
  pictured("large", { contentType: "image/png" }),
  pictured("other-type"),
  pictured("passed", { retentionUntil: ago(minute) }),
  pictured("undated", { retentionUntil: undefined }),
  pictured("some-day", { retentionUntil: "some day" }),
  pictured("gone"),
  pictured("denied"),
  pictured("odd-type", { contentType: "text/html" }),
];
const strayPicture = pictured("stray", { contentType: "image/webp" });
const returns: readonly Row[] = [
  returned(parcels.full, {
    affected_order_line_ids: [id("oln", 1), id("oln", 3), id("oln", 3), id("oln", 99)],
    status: "delivered",
    package_requirements: numbers,
    label_status: "ready",
    label_provider_reference: "label-1",
    label_document_url: "https://labels.example.test/1.pdf",
    carrier_name: "USPS",
    tracking_identifier: tracking,
    postage_provider_name: "easypost",
    postage_provider_mode: "test",
    postage_provider_shipment_id: "shipment-1",
    postage_provider_label_id: "label-1",
    postage_amount_cents: 512,
    estimated_postage_amount_cents: 0,
    postage_currency: "usd",
    label_failure_reason: words,
    label_failure_detail: words,
    label_refund_status: "submitted",
    label_refund_reference: "refund-1",
    cost_allocation_reference: words,
    current_exception_type: "other",
    current_exception_notes: words,
    milestones: `[{"status":"requested","at":${numbers}}]`,
    exceptions: [{ notes: words }],
    facility_intake: intake(),
    intake_corrections: [{ reason: words }],
    duplicate_intake_scan_count: 2,
    label_ready_at: ago(8 * day),
    label_failed_at: "1969-12-31T23:59:59.999900Z",
    label_voided_at: ago(7 * day),
    carrier_accepted_at: ago(6 * day),
    delivered_at: ago(3 * day),
    cancelled_at: ago(hour),
    return_expired_at: ago(minute),
  }),
  // Those that arrived first, those on their way by when they were asked for, and those taken in.
  returned(parcels.first, { status: "delivered", delivered_at: ago(4 * day), affected_order_line_ids: [] }),
  returned(3, { status: "delivered" }),
  returned(4, { status: "in-transit", requested_at: ago(8 * day) }),
  returned(5, { status: "Delivered", delivered_at: ago(5 * day) }),
  returned(6, { requested_at: ago(10 * day) }),
  returned(8, { status: "ready-to-ship" }),
  returned(7, { status: "carrier-accepted" }),
  returned(parcels.corrected, {
    status: "received",
    delivered_at: ago(3 * day),
    received_at: ago(2 * day),
    facility_intake: intake("expected", "damaged", "damaged"),
    duplicate_intake_scan_count: 1,
  }),
  returned(parcels.bare, { status: "received", received_at: ago(2 * day), facility_intake: intake("expected") }),
  returned(parcels.twice, { tracking_identifier: "parity-twice" }),
  returned(parcels.twiceMore, { tracking_identifier: "parity-twice" }),
  // Its number is the id of another.
  returned(parcels.itself, { tracking_identifier: id("rsh", parcels.first) }),
  returned(parcels.cancelled, { status: "cancelled", tracking_identifier: "parity-cancelled" }),
  returned(parcels.expired, { status: "expired", delivered_at: ago(20 * day) }),
  // A third of what was taken in is not as it should be, and one waited to the microsecond.
  ...[
    { received_at: "2026-12-02T00:00:00.123457Z", facility_intake: intake("empty-package") },
    { received_at: "2026-12-02T10:00:00Z", facility_intake: { ...intake(), discrepancies: [{}, { type: null }] } },
    { received_at: "2026-12-03T00:00:01Z" },
  ].map((change, n) =>
    returned(50 + n, {
      facility_id: facilities.tidy,
      status: "received",
      delivered_at: "2026-12-01T00:00:00Z",
      ...change,
    }),
  ),
  ...[parcels.type, parcels.metadata, parcels.intake, parcels.correction, parcels.empty].map((n) =>
    returned(n, { facility_id: facilities.odd }),
  ),
  returned(parcels.nowhere, { facility_id: null }),
  ...Object.values(open).map((n) => returned(n, { facility_id: facilities.open, ...tracked[n] })),
  ...Object.values(fresh).map((n) =>
    returned(n, {
      facility_id: facilities.fresh,
      ...(n === fresh.pictured ? { facility_intake: { evidence: shownPictures } } : {}),
    }),
  ),
];

const unidentified = (n: number, change: Row = {}) => ({
  unidentified_package_id: id("urp", n),
  facility_id: facilities.busy,
  station_id: "station-1",
  operator_user_id: id("usr", 9),
  received_at: ago(3 * day),
  package_condition: "intact",
  seal_condition: "intact",
  measured_weight_ounces: null,
  evidence: [{ attachmentId: `unidentified-${n}` }],
  custody_identifier: `custody-${n}`,
  owner: "facility",
  next_action: words,
  updated_at: ago(day),
  ...change,
});
const reconciled = {
  return_shipment_id: id("rsh", parcels.first),
  reconciled_by_user_id: id("usr", 9),
  reconciliation_reason: words,
};
const packages: readonly Row[] = [
  unidentified(1, { ...reconciled, reconciled_at: ago(hour), measured_weight_ounces: "1.50" }),
  unidentified(2, { ...reconciled, reconciled_at: ago(2 * hour), measured_weight_ounces: "-0.0" }),
  unidentified(4, { notes: words, evidence: numbers, measured_weight_ounces: "12345678901234567890.123" }),
  unidentified(3, { measured_weight_ounces: "NaN" }),
  unidentified(5, { received_at: ago(4 * day), measured_weight_ounces: "1e3" }),
  unidentified(6, { facility_id: facilities.unnamed, measured_weight_ounces: "0" }),
  ...Object.values(unnamed).map((n) => unidentified(n, { facility_id: facilities.open })),
  unidentified(29, { facility_id: facilities.fresh, evidence: [strayPicture] }),
];

export const streamOf = (n: number) => `fulfillment.return-shipment-${id("rsh", n)}`;
export const unnamedStream = (n: number) => `fulfillment.unidentified-return-package-${id("urp", n)}`;
const metadata = {
  correlationRemedyId: id("rem", 1),
  causationId: null,
  idempotencyKey: "k",
  policyVersion: "return-1",
};
export const requested = (n: number, version = 2, change: Row = {}): Stored => [
  `fulfillment.return-shipment.requested.v${version}`,
  {
    returnShipmentId: id("rsh", n),
    remedyId: id("rem", n),
    supportRequestId: id("spr", n),
    orderId: id("ord", n),
    outboundShipmentId: outbound,
    ...(version === 2 ? { affectedOrderLineIds: [id("oln", 1)] } : {}),
    returnDirective: "return-to-facility",
    shipFromSnapshot: { name: addressWords },
    destinationSnapshot: { name: "Facility" },
    packageRequirements: {},
    costPayer: "platform",
    costAllocationReference: null,
    shipByDeadlineAt: ago(-5 * day),
    returnByDeadlineAt: ago(-9 * day),
    metadata,
    requestedAt: ago(9 * day),
    ...change,
  },
];
const did = (step: string, data: Row = {}): Stored => [`fulfillment.return-shipment.${step}.v1`, { ...data, metadata }];
/** Everything that can happen to a return. */
const steps = [
  did("label-purchase-failed", { failureReason: "x", failureDetail: null, failedAt: ago(9 * day) }),
  did("label-ready", { carrierName: "USPS", trackingIdentifier: tracking, readyAt: ago(8 * day) }),
  did("label-voided", { refundStatus: "submitted", refundReference: null, voidedAt: ago(8 * day) }),
  did("carrier-accepted", { occurredAt: ago(7 * day), detail: null }),
  did("in-transit-recorded", { occurredAt: ago(6 * day), detail: null }),
  did("delivered", { deliveredAt: ago(3 * day), detail: null }),
  did("exception-raised", { exceptionType: "other", notes: null, raisedAt: ago(3 * day) }),
  did("facility-intake-completed", { intake: intake("expected", "damaged") }),
  did("duplicate-intake-scan-observed"),
  did("facility-intake-corrected", { correction: { owner: "facility", nextAction: null, custodyIdentifier: null } }),
  did("expired", { reason: "x", expiredAt: ago(day) }),
  did("cancelled", { reason: "x", cancelledAt: ago(day) }),
];
const taken = [requested(parcels.corrected), ...steps.slice(5, 8)];
const takenIn = (n: number, change: Row = {}) => [
  requested(n),
  did("facility-intake-completed", { intake: { ...intake("expected"), ...change } }),
];
const named = (step: string, data: Row): Stored => [`fulfillment.unidentified-return-package.${step}.v1`, data];
const recorded = (n: number) =>
  named("recorded", {
    unidentifiedPackageId: id("urp", n),
    facilityId: facilities.open,
    stationId: "station-1",
    operatorUserId: id("usr", 9),
    receivedAt: ago(3 * day),
    packageCondition: "intact",
    sealCondition: "intact",
    measuredWeightOunces: null,
    evidence: [{ attachmentId: `unidentified-${n}` }],
    custodyIdentifier: `custody-${n}`,
    notes: null,
    owner: "facility",
    nextAction: words,
  });
const reconciledTo = (n: number, to: number) =>
  named("reconciled", {
    unidentifiedPackageId: id("urp", n),
    returnShipmentId: id("rsh", to),
    reconciledByUserId: id("usr", 9),
    reconciledAt: ago(day),
    reason: words,
  });
/** What happened to each return and each parcel at that facility. One that is bare has no history. */
const happened: readonly (readonly [n: number, events: readonly Stored[]])[] = [
  ...[open.ready, open.held, open.overtaken, open.cut, open.lost, open.crowd].map((n) => [n, takenIn(n)] as const),
  [open.untaken, [requested(open.untaken)]],
  [open.other, [requested(open.other, 2, { remedyId: id("rem", 1) }), ...takenIn(open.other).slice(1)]],
  [open.early, takenIn(open.early, { receivedAt: ago(-day) })],
  [open.undated, takenIn(open.undated, { receivedAt: undefined })],
  [open.misdated, takenIn(open.misdated, { receivedAt: "some day" })],
  [open.ended, [requested(open.ended, 1), ...steps]],
  [open.again, [...takenIn(open.again), requested(open.again)]],
  [open.nobody, [requested(open.nobody, 2, { returnShipmentId: null })]],
  [open.type, [...takenIn(open.type), did("parity-noted")]],
  [open.metadata, [requested(open.metadata, 2, { metadata: null })]],
];
const toFacility = (n: number, change: Row = {}) =>
  requested(n, 2, {
    destinationSnapshot: { destinationType: "platform-facility", facilityId: facilities.fresh, name: "Facility" },
    ...change,
  });
const onTheWay: readonly (readonly [n: number, events: readonly Stored[]])[] = [
  ...[fresh.asked, fresh.held, fresh.overtaken, fresh.ended, fresh.cut, fresh.lost, fresh.crowd].map(
    (n) => [n, [toFacility(n)]] as const,
  ),
  [fresh.delivered, [toFacility(fresh.delivered), ...steps.slice(1, 7)]],
  [fresh.cancelled, [toFacility(fresh.cancelled), steps.at(-1)!]],
  [fresh.expired, [toFacility(fresh.expired), steps.at(-2)!]],
  [fresh.taken, [toFacility(fresh.taken), ...steps.slice(7, 10)]],
  [fresh.seller, [toFacility(fresh.seller, { destinationSnapshot: { destinationType: "seller" } })]],
  [
    fresh.elsewhere,
    [
      toFacility(fresh.elsewhere, {
        destinationSnapshot: { destinationType: "platform-facility", facilityId: facilities.open },
      }),
    ],
  ],
  [fresh.other, [toFacility(fresh.other, { remedyId: id("rem", 1) })]],
  [fresh.nobody, [toFacility(fresh.nobody, { remedyId: null })]],
];
const unnamedHistories: readonly (readonly [n: number, events: readonly Stored[]])[] = [
  ...[unnamed.known, unnamed.held, unnamed.overtaken, unnamed.cut, unnamed.lost, unnamed.crowd].map(
    (n) => [n, [recorded(n)]] as const,
  ),
  [unnamed.done, [recorded(unnamed.done), reconciledTo(unnamed.done, open.ready)]],
  [unnamed.type, [recorded(unnamed.type), named("parity-noted", {})]],
];
const appended: readonly Appended[] = [
  ...[...happened, ...onTheWay].map(([n, events]) => ({ stream: streamOf(n), events })),
  ...unnamedHistories.map(([n, events]) => ({ stream: unnamedStream(n), events })),
  { stream: streamOf(parcels.full), events: [requested(parcels.full), ...steps] },
  { stream: streamOf(parcels.first), events: [requested(parcels.first, 1)] },
  { stream: streamOf(parcels.corrected), events: taken },
  // What nobody writes, after which nobody can say what became of the return.
  { stream: streamOf(parcels.type), events: [requested(parcels.type), did("parity-noted")] },
  { stream: streamOf(parcels.metadata), events: [requested(parcels.metadata, 2, { metadata: null })] },
  { stream: streamOf(parcels.intake), events: [requested(parcels.intake), did("facility-intake-completed")] },
  {
    stream: streamOf(parcels.correction),
    events: [requested(parcels.correction), steps[7]!, did("facility-intake-corrected")],
  },
  { stream: streamOf(parcels.empty), events: [["fulfillment.return-shipment.requested.v2", {}]] },
];
export const returnEvents = eventsOf(appended);

const line = (n: number, index: number, change: Row = {}) => ({
  shipment_id: outbound,
  line_id: id("spl", n),
  line_index: index,
  order_line_id: id("oln", n),
  catalog_catalog_item_id: id("cit", n),
  product_id: `product_${n}`,
  item_title: `Charizard ${n}`,
  item_subtitle: "Base Set",
  product_summary: "Near Mint, Foil",
  quantity: n,
  ...change,
});

/** What was sent out before it came back. */
const sent = (shipment: string, n: number) => ({
  shipment_id: shipment,
  order_id: id("ord", n),
  buyer_account_id: accounts.platform,
  seller_account_id: accounts.platform,
  shipping_option: "standard",
  shipping_destination_snapshot: {},
  shipping_origin_snapshot: {},
  shipping_plan_snapshot: {},
  display_reference: `SHP-${n}`,
  status: "delivered",
  package_status: "packed",
  created_at: ago(20 * day),
  updated_at: ago(15 * day),
});
const another = id("shp", 8_002);

export async function seedReturns(pool: PgTransactionalPool) {
  for (const [table, rows] of [
    ["fulfillment_return_shipment_operator_pages", returns],
    ["fulfillment_unidentified_return_package_pages", packages],
    ["fulfillment_shipment_pages", [sent(outbound, 8_001), sent(another, 8_002)]],
    [
      "fulfillment_shipment_line_pages",
      [
        line(1, 2),
        line(2, 1),
        line(3, 1, { item_title: words, item_subtitle: null, product_summary: null }),
        // The same line of the order in another package of it, and one of another shipment.
        { ...line(4, 1), order_line_id: id("oln", 3) },
        { ...line(5, 1), order_line_id: id("oln", 1), shipment_id: another },
      ],
    ],
  ] as const satisfies readonly (readonly [string, readonly Row[]])[])
    for (const row of rows) await insert(pool, table, row);
  await seedStreams(pool, appended);
}

export const base = "/operations/return-intake";
const asking = (path: string, asked: Readonly<Record<string, string>>) => `${path}?${new URLSearchParams(asked)}`;
const queue = (facilityId: string) => asking(base, { facilityId });
export const expected = (identifier: string | number, facilityId: string = facilities.busy) =>
  asking(`${base}/resolve`, {
    facilityId,
    identifier: typeof identifier === "number" ? id("rsh", identifier) : identifier,
  });
/** One of each, for a check of every read there is. */
export const intakeReads = [queue(facilities.tidy), expected(parcels.full)];

type Queue = Readonly<{
  items: readonly Readonly<{ return_shipment_id: string }>[];
  unidentified: readonly Readonly<{ unidentified_package_id: string }>[];
  metrics: Readonly<Record<string, number>>;
}>;
const age = "oldest_delivered_not_intaken_age_seconds";
/** An answer but for how long the oldest parcel has waited, which each side works out for itself. */
const ageless = ({ text }: Answer) => readable(text.replace(new RegExp(`("${age}":)[0-9.]+`, "u"), "$1 0"));

/** What waits at a facility, in the order it is to be taken in. */
export async function queues(bench: Bench) {
  const { compare, at } = bench;
  const by = (path: string) => at(path, "platform admin");
  const busy = await compare.same("a busy facility", 200, by(queue(facilities.busy)), { told: ageless });
  const [typescript, native] = [busy.typescript.json<Queue>(), busy.native.json<Queue>()];
  const [one, other] = [typescript.metrics[age]!, native.metrics[age]!];
  const waited = (20 * day) / 1_000;
  const isAge = [one, other].every((seconds) => seconds > waited && seconds < waited + 3_600);
  compare.note("how long the oldest waits", isAge && Math.abs(one - other) < 20 ? null : `${one} is ${other}`);
  const order = native.items.map((item) => Number(item.return_shipment_id.slice(-16)));
  compare.note("the order of a queue", order.join() === "2,1,3,5,6,7,8,22,23,24,4,20,21" ? null : `is ${order.join()}`);
  const unnamed = native.unidentified.map((item) => Number(item.unidentified_package_id.slice(-16)));
  compare.note("the order of what nobody named", unnamed.join() === "5,3,4,2,1" ? null : `is ${unnamed.join()}`);

  const tidy = await compare.same("a facility without anything new", 200, by(queue(facilities.tidy)));
  const { [age]: waits, discrepancy_rate: rate } = tidy.native.json<Queue>().metrics;
  compare.note("a facility without anything new", waits === 0 && rate === 1 / 3 ? null : `is ${waits} and ${rate}`);
  for (const facility of [facilities.unnamed, facilities.none, facilities.busy.toUpperCase(), "'", "🐉"])
    await compare.same(`the facility ${facility}`, 200, by(queue(facility)));

  const spaced = encodeURIComponent(`\u00a0${facilities.tidy}\ufeff\n`);
  for (const [name, query, status] of [
    ["spaces around it", `facilityId=${spaced}`, 200],
    ["two of them", `facilityId=${facilities.tidy}&facilityId=`, 200],
    ["an escaped name", `%66acilityId=${facilities.tidy}&facilityId=x`, 200],
    ["something else", `facilityId=${facilities.tidy}&limit=x`, 200],
    ["a zero byte", "facilityId=%00", 500],
    ["an empty one", "facilityId=", 400],
    ["a blank one", "facilityId=%20%E2%80%83", 400],
    ["a blank one first", `facilityId=+&facilityId=${facilities.tidy}`, 400],
    ["another case", `facilityid=${facilities.tidy}`, 400],
  ] as const)
    await compare.same(`a queue by ${name}`, status, by(`${base}?${query}`));
  await compare.same("a queue of no facility", 400, by(base));
}

type Resolved = Readonly<{
  version: number;
  shipment: Readonly<{ expected_items: readonly Readonly<{ line_id: string; card_variant: string | null }>[] }>;
}>;

/** The one return an identifier stands for at a facility, with the version its next change must name. */
export async function resolved(bench: Bench) {
  const { compare, at } = bench;
  const by = (path: string) => at(path, "platform admin");
  for (const [name, identifier, version] of [
    ["one with everything", parcels.full, steps.length + 1],
    ["its number", tracking, steps.length + 1],
    ["spaces around its number", ` ${tracking}\t`, steps.length + 1],
    ["one taken in", parcels.corrected, taken.length],
    ["one without a history", parcels.bare, 0],
    ["one that was cancelled", "parity-cancelled", 0],
    ["one that expired", parcels.expired, 0],
  ] as const) {
    const { native } = await compare.same(name, 200, by(expected(identifier)));
    if (native.status !== 200) continue;
    const told = native.json<Resolved>();
    compare.note(name, told.version === version ? null : `has version ${told.version}, not ${version}`);
    const items = told.shipment.expected_items.map((item) => Number(item.line_id.slice(-16))).join();
    const right = version === steps.length + 1 ? "3,4,1" : "";
    compare.note(name, items === right ? null : `expects ${items}`);
    const printings = told.shipment.expected_items.map((item) => item.card_variant ?? "none").join();
    const sold = right && "none,none,Reverse Holofoil";
    compare.note(`the printings of ${name}`, printings === sold ? null : `are ${printings}`);
  }
  for (const [name, path, status] of [
    ["one of another facility", expected(parcels.full, facilities.tidy), 404],
    ["one that goes back to its seller", expected(parcels.nowhere), 404],
    ["no such return", expected(9_999), 404],
    ["an odd name", expected("🐉'\\"), 404],
    ["a number two have", expected("parity-twice"), 409],
    ["an id that is the number of another", expected(parcels.first), 409],
    ["a zero byte", expected("\0"), 500],
    ["no identifier", queue(facilities.busy).replace("?", "/resolve?"), 400],
    ["a blank identifier", expected(" \u3000"), 400],
    ["a blank facility", expected(tracking, " "), 400],
  ] as const)
    await compare.same(name, status, by(path));
  await compare.alone(
    "a history with something new in it",
    "native",
    by(expected(parcels.type, facilities.odd)),
    "front",
    500,
  );
  for (const n of [parcels.metadata, parcels.intake, parcels.correction, parcels.empty])
    await compare.same(`a history nobody can read: ${n}`, 500, by(expected(n, facilities.odd)));
}

/** Only a platform's own staff may ask, and is told so before what is wrong with the question. */
export const staff = (bench: Bench) =>
  everyCaller(bench, "return-intake.view", [
    ["GET", queue(facilities.tidy), 200],
    ["GET", base, 400],
    ["GET", expected(tracking), 200],
    ["GET", expected(9_999), 404],
    ["GET", `${base}/resolve`, 400],
  ]);
