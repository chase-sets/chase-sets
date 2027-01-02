import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { forgotten, inForce, withdrawn } from "./channels-closures";
import { besides, repaired } from "./channels-endings";
import { named, onChannel, print, toMillisecond, type Row } from "./channels-words";
import { context, doors, everywhere } from "./channels-writes";
import { trap } from "./collections-failures";
import type { Answer, Door } from "./compare";
import { alike as standing, claims } from "./connector-claims";
import { members, observations, scans, seller } from "./connector-orders";
import * as held from "./connector-pairing";
import { paired, past } from "./connector-pairing";
import { sku } from "./connector-policy";
import { alike as reported, digest, takes, unknown } from "./connector-reports";
import { prepare, products } from "./connector-skus";
import { sides, type Side } from "./databases";
import { card } from "./inventory-words";
import { ago, day, hour, minute } from "./times";

const transport = "channels.connector-transport";
const kill = "channels.outbound-kill-switch";
const operations = "channel_outbound_operations";
const exported = "channel_live_export_operations";
const marked = "channel_tracking_writeback_operations";
const absorptions = "channel_order_absorption";
const windows = "channel_connector_dispatch_windows";
const requests = "channel_seller_market_evidence_requests";
const inventory = "inventory";
const links = "inventory_channel_sku_links";
const baselines = "inventory_switch_cutover_baselines";
/** What an extension that waits for its turn says. */
const waiting = { "x-channel-dispatch-protocol": "1" };
const [live, tracked, untracked] = [
  "tcgplayer-live-export",
  "tcgplayer-tracking-writeback",
  "tcgplayer-ship-without-tracking",
] as const;
const changes = ["publish", "update", "delist"] as const;
const all = { capabilities: [live, tracked, untracked, ...changes] };
const orders = { history: "granted", newOrders: true };

type Of = Readonly<{ door: Door }> & Awaited<ReturnType<typeof paired>>;
const ready = async (bench: Bench, door: Door = "front"): Promise<Of> => ({ ...(await paired(bench, door)), door });
const store = async ({ databases }: Bench, table: string, row: Row, name: typeof context | "inventory" = context) => {
  for (const side of sides) await insert(databases.on(side, name), table, row);
};

type Draft = Readonly<{ quantity: number; price: Readonly<{ amountMinor: number }> }>;
type Given = Readonly<{
  operationKind: string;
  payload: Readonly<{ draft?: Draft; version?: number; shippedMessage?: string | null }>;
}>;
type Orders = Readonly<{ offset: number; orderNumber: string | null; newOrders?: true; shipping?: true }>;
type Prices = Readonly<{
  request: Readonly<{
    products: readonly Readonly<{ productId: number; skuIds: readonly number[] }>[];
    posture: Readonly<{ salesPageBudget: number }>;
  }>;
}>;
/** What a claim was given, in a few words. */
function gives({ status, headers, text, json }: Answer): string {
  if (status !== 200) return text;
  const { reservation } = json<{ reservation: Readonly<{ operations: readonly Given[] }> | null }>();
  const given = (reservation?.operations ?? []).map(
    ({ operationKind, payload: { draft, version, shippedMessage } }) => {
      const kind = operationKind.replace("tcgplayer-", "");
      if (draft) return `${kind} ${draft.quantity}@${draft.price.amountMinor}`;
      return version === 2 ? `${kind} with ${shippedMessage ? "a message" : "a link"}` : kind;
    },
  );
  const said = <Told>(name: string) => {
    const work = headers[`x-channel-${name}`];
    return work === undefined ? undefined : (JSON.parse(work) as Told);
  };
  const read = said<Orders>("history");
  if (read) {
    const order = read.orderNumber?.replace(/^\d+-/u, "") ?? `from ${read.offset}`;
    given.push(`${read.newOrders ? "new orders" : "orders"} ${order}${read.shipping ? " to ship" : ""}`);
  }
  const skus = said<Readonly<{ items: readonly Readonly<{ productId: string }>[] }>>("sku-reads");
  if (skus) given.push(`${skus.items.length} SKUs of ${skus.items[0]?.productId}`);
  const prices = said<Prices>("market-evidence")?.request;
  if (prices) {
    const cards = prices.products.map(({ productId, skuIds }) => `${productId} (${skuIds.join(" ")})`);
    const only = Object.values(said<Readonly<Record<string, Said>>>("market-evidence-listings") ?? {});
    const names = only.flatMap((of) => Object.values(of));
    const whose = names.length > 0 ? ` for ${names.join(" ")}` : "";
    given.push(`prices of ${cards.join(", ")} in ${prices.posture.salesPageBudget}${whose}`);
  }
  for (const what of ["history", "sku-reads", "market-evidence", "buyer-messages"])
    if (headers[`x-channel-${what}-access`]) given.push(`may it have ${what}`);
  const lease = headers["x-channel-required-lease-ms"];
  if (lease) given.push(`needs ${lease}`);
  if (headers["x-channel-connection-state"] === "inactive") given.push("is paused");
  const hold = headers["x-channel-inventory-hold"];
  if (hold && hold !== "none") given.push(`held by ${hold}`);
  return given.join(", ") || "nothing";
}
type Said = Readonly<Record<string, string>>;
/** Both sides give this. */
async function comes(bench: Bench, name: string, of: Of, body: unknown, right: string, more: Said = waiting) {
  const whole = `${name}, ${of.door}`;
  const ask = claims(of.access, of.connection, body, more);
  const { native } = await bench.compare.same(whole, 200, ask, { door: of.door });
  const given = gives(native);
  bench.compare.note(whole, given === right ? null : `gives ${given}, not ${right}`);
}
async function fails(bench: Bench, name: string, of: Of, body: unknown) {
  const whole = `${name}, ${of.door}`;
  const ask = claims(of.access, of.connection, body, waiting);
  const { native } = await bench.compare.same(whole, 503, ask, { door: of.door });
  bench.compare.note(whole, native.text === '{"code":"unavailable"}' ? null : `says ${native.text}`);
}

/** What both sides have stored of all this. */
async function alike(bench: Bench, when: string) {
  await standing(bench, when);
  await reported(bench, when);
  for (const [name, table, key] of [
    [context, scans, "connection_id"],
    [context, members, "connection_id, order_number"],
    [context, requests, "connection_id, issued_at"],
    [context, "channel_connector_sku_read_claims", "connection_id, sku_id"],
    [context, "channel_connection_health", "connection_id"],
    [context, "channel_connection_attention", "connection_id, reason_code"],
    [inventory, links, "account_id, sku_id"],
  ] as const)
    await bench.compare.rows(
      `${table}, ${when}`,
      (side: Side) => bench.databases.on(side, name),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}

/** Nobody has taken this yet. */
async function waits(bench: Bench, { connection }: Of, work: Parameters<typeof takes>[2]) {
  const { numbers, body } = await takes(bench, connection, work);
  for (const table of [operations, exported, marked])
    await everywhere(
      bench,
      `UPDATE ${table} SET status = 'pending', revision = 1, attempt_id = NULL, claimant_kind = NULL,
          claim_owner_id = NULL, reservation_id = NULL, claimed_until = NULL, claim_generation = 0, attempt_count = 0,
          first_claimed_at = NULL WHERE reservation_id = $1`,
      [body.reservationId],
    );
  return numbers;
}
type Seen = readonly [units: number, price: number];
type Line = Readonly<{
  /** How many at what price. */
  is?: Seen;
  /** How TCGplayer shows it. */
  was?: Seen;
  change?: Row;
  link?: Row;
  lane?: string;
}>;
let queued = 0;
/** Changes of listings that wait, the first of them for the longest. */
async function wants(bench: Bench, of: Of, lines: readonly Line[]) {
  const numbers = await waits(bench, of, {
    listings: lines.map(({ is: [quantity, amountMinor] = [5, 105], change, link, lane }) => ({
      outcome: unknown,
      lane,
      change: (n) => {
        queued += 1;
        const price = { currency: "USD", amountMinor };
        return {
          payload: { kind: "draft", draft: { channelListingId: onChannel(n), listingRevision: 1, quantity, price } },
          next_attempt_at: ago(hour),
          enqueued_at: toMillisecond(39 * minute - queued * 1_000),
          ...change,
        };
      },
      linked: (n) => ({ external_listing_id: sku(n), ...link }),
    })),
  });
  const seen = lines.flatMap(({ was }, at) => (was ? [[numbers[at]!, was] as const] : []));
  if (seen.length > 0) await shows(bench, of, seen);
  return numbers;
}
let snapshots = 0;
/** TCGplayer shows these now. */
async function shows(bench: Bench, { connection }: Of, seen: readonly (readonly [n: number, was: Seen])[]) {
  snapshots += 1;
  const of = {
    snapshot_id: `work-${connection}-${snapshots}`,
    snapshot_generation: snapshots,
    connection_id: named(connection),
    provider_key: "tcgplayer",
    surface: "live",
    ingested_at: ago(minute),
    captured_at: ago(minute),
    captured_at_source: "connector-captured",
  };
  await store(bench, "channel_inventory_snapshots", { ...of, parsed_row_count: 9, completeness: "unverified" });
  for (const [at, [n, [units, price]]] of seen.entries())
    await store(bench, "channel_inventory_snapshot_rows", {
      ...of,
      external_key: `product:${n}`,
      condition_text: "Near Mint",
      total_quantity: units,
      pending_quantity_delta: 0,
      price_amount_text: (price / 100).toFixed(2),
      price_amount_minor: price,
      currency: "USD",
      reference_columns: {},
      row_number: at + 2,
    });
}
const delist: Row = { operation_kind: "delist", payload: { kind: "delist", reasons: ["sold-out"] } };

/** The changes that wait are given out once, all of one kind together. */
export async function given(bench: Bench) {
  await withdrawn(bench, transport);
  await forgotten();
  for (const door of doors) {
    const of = await ready(bench, door);
    await comes(bench, "nothing that waits", of, all, "nothing");
    await wants(bench, of, [
      {},
      { is: [3, 250] },
      { is: [1, 99], change: { operation_kind: "publish" } },
      { is: [4, 400] },
      { change: delist },
    ]);
    await comes(bench, "one that waits for no turn", of, all, "nothing", {});
    await comes(bench, "one that says another protocol", of, all, "nothing", { "x-channel-dispatch-protocol": "2" });
    await comes(bench, "one that takes nothing", of, { ...all, maxOperations: 0 }, "nothing");
    await comes(bench, "one that can do nothing", of, { capabilities: [] }, "nothing");
    await comes(bench, "one that says nothing it can do", of, { maxOperations: 5 }, "nothing");
    await comes(bench, "one change", of, { ...all, maxOperations: 1 }, "update 5@105");
    await comes(bench, "what is no longer for sale", of, { capabilities: ["delist"] }, "delist");
    await comes(bench, "all of one kind", of, all, "update 3@250, update 4@400");
    await comes(bench, "the other kind", of, all, "publish 1@99");
    await comes(bench, "no more", of, all, "nothing");

    // Of a listing that has two, the first one alone. At the same moment that is its own.
    const twice = await ready(bench, door);
    const mended = await wants(bench, twice, [{ is: [5, 105] }, { is: [6, 105] }, { is: [7, 105] }]);
    for (const [at, [, after]] of besides.entries()) await repaired(bench, mended[at]!, 1, after);
    await comes(bench, "one of two changes", twice, all, "update 1@105, update 6@105, update 7@105");
    await comes(bench, "the other of two changes", twice, all, "nothing");
    // The first one is tried later, and the second does not go before it.
    const [first] = await wants(bench, twice, [{ change: { next_attempt_at: ago(-hour) } }]);
    await repaired(bench, first!, 1, 100, { change: { next_attempt_at: ago(hour) } });
    await comes(bench, "one behind a change that is tried later", twice, all, "nothing");

    const later = (code: string): Row => ({
      next_attempt_at: ago(-hour),
      last_rejection_code: code,
      staged_hold_count: 1,
    });
    for (const [name, line, right] of [
      ["one that is tried later", { change: { next_attempt_at: ago(-hour) } }, "nothing"],
      ["one that is blocked", { link: { publish_state: "blocked" } }, "nothing"],
      ["one whose lane is blocked", { lane: "cop_another" }, "nothing"],
      ["one that is too many", { change: later("staged-batch") }, "held by batch:1"],
      ["one that was refused", { change: { last_rejection_code: "staged-changed" } }, "update 5@105"],
    ] as const satisfies readonly (readonly [string, Line, string])[]) {
      const other = await ready(bench, door);
      await wants(bench, other, [line]);
      await comes(bench, name, other, all, right);
    }
    for (const code of ["overflow", "incomplete", "signIn", "unavailable"]) {
      const other = await ready(bench, door);
      await wants(bench, other, [{ change: later(`staged-${code}`) }, {}]);
      await comes(bench, `one beside ${code}`, other, all, `held by ${code}:1`);
    }
    // It waited for a newer read of what is for sale.
    const other = await ready(bench, door);
    const stale = { ...later("staged-liveSnapshot"), staged_hold_revision: 1, staged_hold_at: ago(hour) };
    const [n] = await wants(bench, other, [{ change: stale }]);
    await comes(bench, "one that waits for a read", other, all, "held by liveSnapshot:1");
    await shows(bench, other, [[n!, [5, 99]]]);
    await comes(bench, "one that waited for a read", other, all, "update 5@105");
  }
  await alike(bench, "after every change that was given out");
}

/** How many one claim is given, and for how long, is somebody's choice. */
export async function bounds(bench: Bench) {
  const launched = {
    leaseMs: 1_800_000,
    pollWindowSeconds: 60,
    maxOperationsPerClaim: 100,
    maxIngestBytes: 33_554_432,
    maxIngestRecords: 100_000,
  };
  for (const door of doors) {
    const of = await ready(bench, door);
    await wants(bench, of, [{}, { is: [6, 105] }, { is: [7, 105] }]);
    await inForce(bench, transport, { ...launched, maxOperationsPerClaim: 2 });
    await forgotten();
    await comes(bench, "two at most", of, { ...all, maxOperations: 5 }, "update 5@105, update 6@105");
    await waits(bench, of, { exports: {} });
    await inForce(bench, transport, { ...launched, leaseMs: 120_000 });
    await forgotten();
    // An export takes longer than that.
    await comes(bench, "a claim that ends soon", of, all, "update 7@105");
    await withdrawn(bench, transport);
    await forgotten();
    await comes(bench, "a claim that lasts", of, all, "live-export");

    await wants(bench, of, [{}]);
    for (const [name, left, right] of [
      ["for no longer than that", 30, "needs 1800000"],
      ["for a little longer", 32, "update 5@105"],
    ] as const) {
      const ends = new Date(Date.now() + left * minute).toISOString();
      await held.granted(bench, of.connection, `access_expires_at = '${ends}'::timestamptz`);
      await comes(bench, `access ${name}`, of, all, right);
    }
    const other = await ready(bench, door);
    await wants(bench, other, [{}]);
    await held.goesOn(bench, other.connection, "paused");
    await comes(bench, "a claim in a pause", other, { ...all, ...orders, buyerMessages: "required" }, "is paused");
  }
  await alike(bench, "after every claim that had a bound");
}

/** Whether the seller's sales are recorded, and how far their orders were read. */
async function sells(bench: Bench, { connection }: Of, scan?: Row) {
  const of = { connection_id: named(connection), account_id: accounts.owner };
  await store(bench, absorptions, { ...of, absorb_from: ago(day), updated_at: ago(day) });
  if (scan)
    await store(bench, scans, {
      ...of,
      scan_id: "00000000-0000-4000-8000-000000000002",
      status: "importing",
      due_at: ago(-hour),
      last_attempt: ago(minute),
      new_orders_read: true,
      new_orders_due_at: ago(-hour),
      ...scan,
    });
}
const scanned = (bench: Bench, { connection }: Of, set: string) =>
  everywhere(bench, `UPDATE ${scans} SET ${set} WHERE connection_id = $1`, [named(connection)]);
/** Nobody has the connection's turn any more. */
const rested = (bench: Bench, { connection }: Of) =>
  everywhere(bench, `UPDATE ${windows} SET not_before = ${past} WHERE connection_id = $1`, [named(connection)]);
let sold = 0;
/** An order that waits to be recorded, until what this gives is called. */
async function orderOf(bench: Bench, { connection }: Of, lines: readonly Row[]) {
  sold += 1;
  const order = `${connection}-work-${sold}`;
  await store(bench, observations, {
    provider_event_id: `work:${order}`,
    connection_id: named(connection),
    account_id: accounts.owner,
    sequence: sold,
    order_reference: order,
    record: { kind: "order", lines },
    state: "pending",
    received_at: ago(hour),
  });
  return () => everywhere(bench, `UPDATE ${observations} SET state = 'completed' WHERE order_reference = $1`, [order]);
}

/** No quantity goes up while a sale may be missing, and nothing else waits for that. */
export async function raised(bench: Bench) {
  const was = [2, 99] as const;
  for (const door of doors) {
    // It cannot list the orders that wait to ship, so nobody knows whether all were read.
    const older = await ready(bench, door);
    await wants(bench, older, [
      { is: [5, 99], was },
      { is: [5, 105], was },
      { is: [1, 99], was },
      { is: [7, 99] },
      { is: [8, 120], was: [0, 99] },
    ]);
    const body = { ...all, history: "granted" };
    await comes(bench, "no higher quantity", older, body, "update 2@105, update 1@99, update 7@99");
    await comes(bench, "nothing but higher quantities", older, body, "orders from 0");
    await comes(bench, "higher quantities while no sale is taken over", older, all, "nothing");
    // What had to wait goes at once when nothing holds it any more, and not when it was to be looked at again.
    await sells(bench, older);
    await scanned(
      bench,
      older,
      `new_orders_read = true, new_orders_requested = false, new_orders_due_at = '${ago(-hour)}'`,
    );
    await comes(bench, "higher quantities once orders are read", older, all, "update 5@99, update 8@120");

    const of = await ready(bench, door);
    await sells(bench, of, {});
    const [n] = await wants(bench, of, [
      { is: [5, 99], was },
      { is: [6, 99], was },
    ]);
    const done = await orderOf(bench, of, [{ skuId: `${n}` }]);
    await comes(bench, "a quantity beside an order of another", of, all, "update 6@99");
    await comes(bench, "a quantity beside an order of it", of, all, "nothing");
    await scanned(bench, of, "new_orders_read = false");
    await wants(bench, of, [{ is: [9, 99] }]);
    await comes(bench, "one that nobody has seen", of, all, "update 9@99");
    await comes(bench, "a quantity before all orders were read", of, all, "nothing");
    await scanned(bench, of, "new_orders_read = true");
    await done();
    await comes(bench, "a quantity at last", of, all, "update 5@99");

    // Orders that are read next are waited for, also by what nobody has seen.
    const next = await ready(bench, door);
    await sells(bench, next);
    await wants(bench, next, [{ is: [9, 99] }, { change: delist }]);
    const reads = { ...all, ...orders };
    await comes(bench, "what is no longer for sale, before orders", next, reads, "delist");
    await comes(bench, "orders before a quantity", next, reads, "orders from 0");
    await comes(bench, "a quantity once it is asked for orders", next, reads, "update 9@99");
  }
  await alike(bench, "after every quantity that waited");
}

/** However many quantities have to wait, what may be sent behind them is found, here in the last of ten looks. */
export async function behind(bench: Bench) {
  const of = await ready(bench);
  const [many, last] = await wants(bench, of, [
    { is: [5, 99], was: [2, 99] },
    { is: [1, 99], was: [2, 99] },
  ]);
  const first = onChannel(many!);
  const own = "'channel_listing_id', $1 || '-' || n";
  const listing = `${own}, 'listing_id', row.listing_id || '-' || n`;
  const [product, condition] = [`product:${many}`, "'Near Mint ' || n"];
  const shownAs = `'tcgplayer:${product.length}:${product}:' || length(${condition}) || ':' || ${condition}`;
  for (const [table, set] of [
    ["channel_outbound_lanes", own],
    ["channels_channel_listing_links", `${listing}, 'external_listing_id', ${shownAs}`],
    [
      operations,
      `${listing}, 'operation_id', row.operation_id || '-' || lpad(n::text, 4, '0'),
        'source_event_id', row.source_event_id || '-' || n`,
    ],
  ] as const)
    await everywhere(
      bench,
      `INSERT INTO ${table} SELECT (jsonb_populate_record(row, jsonb_build_object(${set}))).*
        FROM ${table} row, generate_series(1, 9000) n WHERE row.channel_listing_id = $1`,
      [first],
    );
  // Each was seen by an upload of ours that was refused.
  await everywhere(
    bench,
    `UPDATE ${operations} SET shown_quantity = 2, shown_price_amount_minor = 99, shown_at = $2
      WHERE channel_listing_id LIKE $1 || '-%'`,
    [first, ago(minute)],
  );
  await everywhere(bench, `UPDATE ${operations} SET enqueued_at = $2 WHERE channel_listing_id = $1`, [
    onChannel(last!),
    toMillisecond(0),
  ]);
  // Statistics that the server took by itself while the rows above were still coming tell it of a few. It then compares
  // every change with every lane, some seconds for each of the ten looks.
  await everywhere(bench, `ANALYZE ${operations}, channel_outbound_lanes, channels_channel_listing_links`, []);
  await comes(bench, "a lower quantity behind many", of, { ...all, history: "granted" }, "update 1@99");
  await alike(bench, "after many that waited");
  for (const table of [operations, "channel_outbound_lanes", "channels_channel_listing_links"])
    await everywhere(bench, `DELETE FROM ${table} WHERE channel_listing_id LIKE $1 || '-%'`, [first]);
}

/** What is sent of an order is something else. */
async function rewrites(bench: Bench, label: string, set: Row) {
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    const sql = `SELECT payload FROM ${marked} WHERE operation_id = $1`;
    const { rows } = await db.query<{ payload: Row }>(sql, [label]);
    const payload: Row = { ...rows[0]!.payload, ...set };
    await db.query(
      `UPDATE ${marked} SET payload = $2::jsonb, payload_digest = $3, external_order_reference = $4
        WHERE operation_id = $1`,
      [label, JSON.stringify(payload), digest(payload), payload.externalOrderReference],
    );
  }
}
/** Orders of a connection that wait to be marked, the first of them for the longest. */
async function packed(bench: Bench, of: Of, kinds: readonly ("tracking-writeback" | "ship-without-tracking")[]) {
  const labels: string[] = [];
  const known = async () => {
    const sql = `SELECT operation_id FROM ${marked} WHERE connection_id = $1`;
    const { rows } = await bench.databases
      .on("native", context)
      .query<{ operation_id: string }>(sql, [named(of.connection)]);
    return rows.map((row) => row.operation_id);
  };
  for (const kind of kinds) {
    const before = await known();
    await waits(bench, of, { orders: [{ outcome: unknown, kind }] });
    const label = (await known()).find((one) => !before.includes(one))!;
    labels.push(label);
    await everywhere(bench, `UPDATE ${marked} SET enqueued_at = $2 WHERE operation_id = $1`, [
      label,
      toMillisecond(hour - labels.length * minute),
    ]);
  }
  return labels;
}

/** An export comes before an order that has shipped, and that before a change. */
export async function others(bench: Bench) {
  const publicUrl = "https://track.easypost.com/djE6dHJrXzEyMw";
  const message = { version: 2, publicUrl, shippedMessage: `It is on its way: ${publicUrl}` };
  for (const door of doors) {
    const of = await ready(bench, door);
    await wants(bench, of, [{}]);
    await waits(bench, of, { exports: {} });
    const letter = "ship-without-tracking";
    const labels = await packed(bench, of, ["tracking-writeback", letter, letter, letter]);
    await rewrites(bench, labels[1]!, message);
    await rewrites(bench, labels[2]!, { ...message, shippedMessage: null });
    await rewrites(bench, labels[3]!, message);
    await comes(bench, "an export", of, all, "live-export");
    await comes(bench, "an order with a number", of, all, "tracking-writeback");
    await comes(bench, "a letter", of, all, letter);
    const tells = { ...all, letterMessages: true };
    await comes(bench, "a letter with a link", of, tells, `${letter} with a link`);
    await comes(bench, "a letter with a message", of, tells, `${letter} with a message`);
    await comes(bench, "a change after all", of, tells, "update 5@105");

    // Two parcels of one order.
    for (const label of await packed(bench, of, ["tracking-writeback", "tracking-writeback"]))
      await rewrites(bench, label, { externalOrderReference: `both-${of.connection}` });
    await comes(bench, "the first of an order", of, all, "tracking-writeback");
    await comes(bench, "the second of an order", of, all, "nothing");

    // An earlier pairing may still be sending.
    const other = await ready(bench, door);
    await wants(bench, other, [{}]);
    await packed(bench, other, ["tracking-writeback"]);
    await store(bench, windows, {
      connection_id: named(other.connection),
      pairing_id: "pair_earlier",
      reservation_id: "res-earlier",
      nonce: "00000000-0000-4000-8000-000000000003",
      cooldown_ms: 10_000,
      not_before: ago(-hour),
      completed: false,
    });
    await comes(bench, "a change beside an earlier pairing", other, all, "update 5@105");
    await comes(bench, "an order beside an earlier pairing", other, all, "nothing");

    for (const [name, table, work] of [
      ["an export that was changed", exported, { exports: {} }],
      ["an order that was changed", marked, { orders: [{ outcome: unknown }] }],
    ] as const) {
      const wrong = await ready(bench, door);
      await waits(bench, wrong, work);
      const sql = `UPDATE ${table} SET payload_digest = $2 WHERE connection_id = $1`;
      await everywhere(bench, sql, [named(wrong.connection), print("another")]);
      await fails(bench, name, wrong, all);
    }
  }
  await alike(bench, "after everything else that was given out");
}

/** Work can be held for everybody, and what ends a hold is done all the same. */
export async function stopped(bench: Bench) {
  for (const door of doors) {
    const of = await ready(bench, door);
    await wants(bench, of, [{}]);
    for (const [name, value] of [
      ["its connection is held", { heldConnectionIds: [named(of.connection)], heldProviderKeys: [] }],
      ["its channel is held", { heldConnectionIds: [], heldProviderKeys: ["tcgplayer"] }],
      ["nobody knows whether it is held", { heldConnectionIds: "all" }],
    ] as const) {
      await inForce(bench, kill, value);
      await forgotten();
      await comes(bench, `a claim while ${name}`, of, all, "nothing");
    }
    await withdrawn(bench, kill);
    await forgotten();
    await waits(bench, of, { exports: {} });
    const baseline = {
      account_id: accounts.owner,
      baseline_id: "7d1c1c1e-6f2b-4a3e-9a55-000000000003",
      run_id: "7d1c1c1e-6f2b-4a3e-9a55-000000000004",
      source: "tcgplayer",
      digest: print("baseline"),
      status: "awaiting-shadow",
      old_writer_stopped_at: ago(day),
    };
    await store(bench, baselines, baseline, inventory);
    await comes(bench, "an export while the seller switches over", of, all, "live-export");
    await comes(bench, "a change while the seller switches over", of, all, "nothing");
    const ends = `DELETE FROM ${baselines} WHERE account_id = $1`;
    for (const side of sides) await bench.databases.on(side, inventory).query(ends, [accounts.owner]);
    await comes(bench, "a change after that", of, all, "update 5@105");
  }
  await alike(bench, "after every hold");
}

/** A pause keeps what waits and what is under way. Both go on when it is over. */
export async function paused(bench: Bench) {
  for (const door of doors) {
    const of = await ready(bench, door);
    await wants(bench, of, [{}, { is: [3, 250] }, { change: delist }]);
    await comes(bench, "one change before a pause", of, { ...all, maxOperations: 1 }, "update 5@105");
    await held.goesOn(bench, of.connection, "paused");
    await comes(bench, "a claim in the pause", of, all, "is paused");
    await comes(bench, "another claim in the pause", of, { capabilities: ["delist"] }, "is paused");
    await alike(bench, `in a pause, ${door}`);
    await held.goesOn(bench, of.connection, "resumed");
    await comes(bench, "what is no longer for sale after the pause", of, { capabilities: ["delist"] }, "delist");
    await comes(bench, "what waited in the pause", of, all, "update 3@250");
    await comes(bench, "no more after the pause", of, all, "nothing");
  }
  await alike(bench, "after every pause");
}

/** What waited for the seller to sign in is tried again once they have. */
export async function signedIn(bench: Bench) {
  const sees = (state: string, at = new Date().toISOString()) => ({
    ...waiting,
    "x-channel-seller-sign-in": `${state} ${at}`,
  });
  const waited: Line = {
    change: {
      next_attempt_at: ago(-hour),
      last_rejection_code: "staged-signIn",
      staged_hold_count: 1,
      staged_hold_revision: 1,
      staged_hold_at: ago(hour),
    },
  };
  const still = "held by signIn:1";
  for (const door of doors) {
    const of = await ready(bench, door);
    await wants(bench, of, [waited]);
    await comes(bench, "a sign of one who paired since", of, all, still, sees("signed-in"));
    await held.changed(bench, of.connection, `created_at = '${ago(3 * hour)}'::timestamptz`);
    await comes(bench, "a sign that the seller is out", of, all, still, sees("signed-out"));
    await comes(bench, "an old sign", of, all, still, sees("signed-in", toMillisecond(2 * hour)));
    await comes(bench, "a sign so soon after that", of, all, still, sees("signed-in"));
    await held.changed(bench, of.connection, `inventory_recovery_after = ${past}`);
    await comes(bench, "a sign that the seller is in", of, all, "update 5@105", sees("signed-in"));
  }
  await alike(bench, "after every sign of the seller");
}

/** Orders are read as the seller lets it, one list or order at a time. */
export async function history(bench: Bench) {
  const can = { capabilities: [...changes] };
  const new_ = { ...can, ...orders };
  const shipping = { ...new_, shipping: true };
  for (const door of doors) {
    const of = await ready(bench, door);
    const own = { connection_id: named(of.connection), account_id: accounts.owner };
    await comes(bench, "an extension that can read orders", of, { ...can, history: "required" }, "may it have history");
    await comes(bench, "one that asks again", of, { ...can, history: "required" }, "may it have history");
    await comes(bench, "one that can change nothing", of, orders, "nothing");
    await comes(bench, "one that may", of, new_, "new orders from 0");
    await comes(bench, "one that reads already", of, new_, "nothing");

    /** The last read is over, and how far they all are is this. */
    const over = async (set: string) => {
      await scanned(bench, of, `lease = NULL, due_at = ${past}, ${set}`);
      await rested(bench, of);
    };
    await over(`page_offset = 50, new_orders_due_at = '${ago(-hour)}'`);
    await comes(bench, "the next page", of, { ...can, history: "granted" }, "orders from 50");
    await over(`new_orders_due_at = ${past}, new_orders_offset = 25`);
    await comes(bench, "the orders that wait to ship", of, new_, "new orders from 25");

    for (const side of sides) {
      const db = bench.databases.on(side, context);
      const sql = `SELECT scan_id::text AS scan FROM ${scans} WHERE connection_id = $1`;
      const { rows } = await db.query<{ scan: string }>(sql, [named(of.connection)]);
      for (const [name, more] of [
        ["a", {}],
        ["b", { new_order: true }],
        ["c", { missing: true }],
        ["d", { checked: true }],
      ] as const satisfies readonly (readonly [string, Row])[])
        await insert(db, members, {
          connection_id: named(of.connection),
          order_number: `${of.connection}-${name}`,
          scan_id: rows[0]!.scan,
          ...more,
        });
    }
    await over("listing = false, total = 3");
    await comes(bench, "an order that waits to ship", of, shipping, "orders b");
    await store(bench, absorptions, { ...own, absorb_from: ago(day), updated_at: ago(day) });
    await store(bench, "channel_tcgplayer_seller_bindings", { ...own, seller_digest: seller, bound_at: ago(hour) });
    await over("total = 3");
    await comes(bench, "how an order ships", of, shipping, "orders b to ship");
    const read = (which: string) =>
      everywhere(bench, `UPDATE ${members} SET checked = true WHERE connection_id = $1 AND ${which}`, [
        own.connection_id,
      ]);
    await read("new_order");
    await over("total = 3");
    await comes(bench, "the next order", of, new_, "orders a");
    await read("true");
    await over(`total = NULL, rescan_at = '${ago(-hour)}'`);
    await comes(bench, "one that has read all", of, new_, "nothing");
    await over(`rescan_at = ${past}`);
    await comes(bench, "the next pass", of, new_, "orders from 0");
  }
  await alike(bench, "after every read of orders that was asked for");
}

let skus = 90_000;
/** A SKU that is still to be read, of a card the catalog names, or of one that it may look like. */
async function asked(bench: Bench, { connection }: Of, product?: number, more: Row = {}) {
  skus += 1;
  const row = {
    account_id: accounts.owner,
    provider_key: "tcgplayer",
    sku_id: `${skus}`,
    connection_id: named(connection),
    evidence_digest: print(`sku ${skus}`),
    listing: { productLine: "Pokemon", setName: "Set", productName: "Nobody's card", number: "1", condition: "NM" },
    state: "matching",
    next_attempt_at: toMillisecond(2 * day - (skus - 90_000) * 1_000),
    updated_at: ago(day),
    ...more,
  };
  await store(bench, links, row, inventory);
  if (product === undefined) return;
  const of = { provider_key: "tcgplayer", external_key: `sku:${skus}`, catalog_item_id: card(product) };
  await store(bench, "inventory_catalog_external_product_references", { ...of, updated_at: ago(day) }, inventory);
}
const clears = async (bench: Bench) => {
  for (const side of sides) await bench.databases.on(side, inventory).query(`DELETE FROM ${links}`);
};

/** The SKUs of one product are read at a time, in turn with orders. */
export async function skusRead(bench: Bench) {
  const can = { capabilities: [...changes] };
  const may = { ...can, skuReads: "granted" };
  const mayNot = { ...can, skuReads: "required" };
  await prepare(bench);
  for (const door of doors) {
    await clears(bench);
    const of = await ready(bench, door);
    await comes(bench, "no SKU", of, mayNot, "nothing");
    await comes(bench, "no SKU to read", of, may, "nothing");
    await asked(bench, of, products.plain);
    await asked(bench, of, products.asks);
    await asked(bench, of, products.plain);
    await asked(bench, of);
    await asked(bench, of, products.plain, { ignored: true });
    // The catalog does not name this one, and a card looks like it.
    const looks = { setName: "Set", productName: `Asked about ${products.plain}`, number: "025/102", condition: "NM" };
    await asked(bench, of, undefined, { listing: looks });
    await comes(bench, "a SKU before the seller is asked", of, mayNot, "may it have sku-reads");
    await comes(bench, "the SKUs of one product", of, may, `2 SKUs of ${products.plain}`);
    await comes(bench, "SKUs during a turn", of, may, "nothing");
    await rested(bench, of);
    await comes(bench, "the SKUs of the next", of, may, `1 SKUs of ${products.asks}`);
    await rested(bench, of);
    await comes(bench, "a SKU that looks like a card", of, may, `1 SKUs of ${products.plain}`);
    await rested(bench, of);
    await comes(bench, "no SKU any more", of, may, "nothing");

    await asked(bench, of, products.plain);
    const both = { ...may, ...orders };
    await comes(bench, "orders before SKUs", of, both, "orders from 0");
    await rested(bench, of);
    await comes(bench, "SKUs after orders", of, both, `1 SKUs of ${products.plain}`);

    // One that has sent an export, and whose seller has no SKU here yet.
    await clears(bench);
    const other = await ready(bench, door);
    await store(bench, "channel_connector_inbound_events", {
      provider_event_id: JSON.stringify([named(other.connection), "export", "file 1"]),
      provider_name: "tcgplayer",
      event_kind: "export",
      provider_object_reference: "file 1",
      received_at: ago(hour),
    });
    await comes(bench, "one that has sent an export", other, mayNot, "may it have sku-reads");
  }
  await alike(bench, "after every SKU that was asked for");
}

const facts = "channels_inventory_item_facts";
const soldOut = (bench: Bench) =>
  everywhere(bench, `UPDATE ${facts} SET total_quantity = 0 WHERE account_id = $1`, [accounts.owner]);
/** Cards in stock, the last of them changed most recently. */
async function stocked(bench: Bench, cards: readonly number[], hasSkus = true) {
  await soldOut(bench);
  for (const [at, product] of cards.entries()) {
    const since = { updated_at: toMillisecond(day - at * minute) };
    await store(bench, facts, {
      item_id: `inv_works_${product}`,
      account_id: accounts.owner,
      catalog_item_id: card(product),
      total_quantity: 2,
      item_stream_version: 1,
      ...since,
    });
    const linked = {
      provider_key: "tcgplayer",
      catalog_item_id: card(product),
      link_state: "linked",
      reference_stream_version: 1,
      ...since,
    };
    const named_ = { ...linked, external_key: `product:${product}` };
    await store(bench, "channels_external_catalog_item_reference_facts", named_);
    for (const n of hasSkus ? [1, 2] : [])
      await store(bench, "channels_external_product_reference_facts", {
        ...linked,
        external_key: `sku:${product * 10 + n}`,
        selected_options: [],
        selected_option_key: `none-${n}`,
      });
  }
}

/** Inventory says which card the SKUs of an export are, and what TCGplayer calls them. */
async function matches(bench: Bench, { connection }: Of, n: number, of: number, facts: Row | null, more: Row = {}) {
  const row = {
    account_id: accounts.owner,
    provider_key: "tcgplayer",
    sku_id: `${n}`,
    connection_id: named(connection),
    evidence_digest: print(`sku ${n}`),
    listing: { productLine: "Pokemon" },
    state: "matched",
    catalog_item_id: card(of),
    product_id: `product-${n}`,
    facts,
    next_attempt_at: ago(-day),
    updated_at: ago(day),
    ...more,
  };
  await store(bench, links, row, inventory);
}
/** Nobody answered the last request, and the next may be made: each is a quarter of an hour behind the one after it. */
const over = (bench: Bench, { connection }: Of) =>
  everywhere(
    bench,
    `UPDATE ${requests} SET expires_at = ${past},
        issued_at = CASE expires_at WHEN ${past} THEN issued_at - interval '16 minutes' ELSE $2 END
      WHERE connection_id = $1`,
    [named(connection), toMillisecond(16 * minute)],
  );

/** A card whose SKUs only the seller's export and Inventory know has its prices read too, the dearest one first. */
async function matchedRead(bench: Bench, may: Row, mayNot: Row) {
  const [dear, mixed, cheap] = [8_104, 8_105, 8_106];
  await stocked(bench, [dear, mixed, cheap], false);
  const holofoil = { printing: "Holofoil", language: "English" };
  for (const door of doors) {
    await clears(bench);
    const of = await ready(bench, door);
    await comes(bench, "cards without a SKU", of, mayNot, "nothing");
    await shows(bench, of, [
      [81_041, [1, 300]],
      [81_042, [1, 100]],
      [81_051, [9, 200]],
      [81_052, [9, 200]],
      [81_053, [0, 900]],
      [81_061, [1, 50]],
      [81_062, [1, 999]],
      [81_063, [1, 999]],
    ]);
    await comes(bench, "SKUs that are not matched", of, mayNot, "nothing");
    await matches(bench, of, 81_041, dear, holofoil);
    await matches(bench, of, 81_042, dear, { ...holofoil, more: 1 });
    await matches(bench, of, 81_051, mixed, holofoil);
    await matches(bench, of, 81_052, mixed, { ...holofoil, printing: "Normal" });
    await matches(bench, of, 81_053, mixed, null);
    await matches(bench, of, 81_061, cheap, null);
    // One the seller ignored, and one that is not settled.
    await matches(bench, of, 81_062, cheap, holofoil, { ignored: true });
    await matches(bench, of, 81_063, cheap, holofoil, { state: "matching", product_id: null });
    await comes(bench, "matched SKUs before the seller is asked", of, mayNot, "may it have market-evidence");
    const prices = (product: number, skus: string, whose: string) => `prices of ${product} (${skus}) in 4${whose}`;
    await comes(bench, "the dearest card", of, may, prices(dear, "81041 81042", " for Holofoil English"));
    await over(bench, of);
    await comes(bench, "a card of two printings", of, may, prices(mixed, "81051 81052", " for English"));
    await over(bench, of);
    await comes(bench, "a card of no known printing", of, may, prices(cheap, "81061", ""));

    // Without an answer of Inventory's the claim goes on, and such a card waits.
    const other = await ready(bench, door);
    await shows(bench, other, [[81_041, [1, 300]]]);
    await held.away(bench, inventory, links, () => comes(bench, "SKUs nobody can match", other, may, "nothing"));
    await comes(bench, "SKUs somebody can match", other, may, prices(dear, "81041", " for Holofoil English"));
  }
  await clears(bench);
}

/** The prices of cards in stock are read, a few cards at a time. */
export async function pricesRead(bench: Bench) {
  const can = { capabilities: [...changes] };
  const [may, mayNot] = [
    { ...can, marketEvidence: "granted" },
    { ...can, marketEvidence: "required" },
  ];
  await stocked(bench, [8_103, 8_102, 8_101]);
  const prices = (product: number) => `prices of ${product} (${product * 10 + 1} ${product * 10 + 2}) in 4`;
  for (const door of doors) {
    const of = await ready(bench, door);
    await comes(bench, "prices before the seller is asked", of, mayNot, "may it have market-evidence");
    await comes(bench, "the prices of a card", of, may, prices(8_101));
    await comes(bench, "prices that are asked for already", of, may, "nothing");
    await over(bench, of);
    await comes(bench, "the prices of the next card", of, may, prices(8_102));

    // They have a turn before orders once in five minutes.
    const both = { ...may, ...orders };
    await store(bench, scans, {
      connection_id: named(of.connection),
      account_id: accounts.owner,
      scan_id: "00000000-0000-4000-8000-000000000004",
      status: "importing",
      due_at: ago(hour),
      last_attempt: ago(hour),
      new_orders_due_at: ago(-hour),
    });
    await comes(bench, "orders after prices", of, both, "orders from 0");
    await rested(bench, of);
    await scanned(bench, of, `lease = NULL, due_at = ${past}`);
    await over(bench, of);
    await comes(bench, "prices before orders", of, both, prices(8_103));
  }
  await matchedRead(bench, may, mayNot);
  // An account that closes is asked for none.
  await stocked(bench, [8_107]);
  const last = await ready(bench);
  const closing = "channel_tcgplayer_seller_binding_accounts";
  await everywhere(
    bench,
    `INSERT INTO ${closing} (account_id, closed_at) VALUES ($1, ${past})
      ON CONFLICT (account_id) DO UPDATE SET closed_at = EXCLUDED.closed_at`,
    [accounts.owner],
  );
  for (const [name, body] of [
    ["prices for an account that closes", mayNot],
    ["the prices of a card for an account that closes", may],
  ] as const)
    await comes(bench, name, last, body, "nothing");
  await everywhere(bench, `UPDATE ${closing} SET closed_at = NULL WHERE account_id = $1`, [accounts.owner]);
  await soldOut(bench);
  await alike(bench, "after all prices that were asked for");
  // Each side named them itself, so they have no order that is the same for both.
  await everywhere(bench, `DELETE FROM ${requests}`);
}

/** The seller lets it tell buyers, unless they would rather not have that. */
export async function messages(bench: Bench) {
  const can = { capabilities: [tracked], buyerMessages: "required" };
  for (const door of doors) {
    const of = await ready(bench, door);
    await comes(bench, "messages to buyers", of, can, "may it have buyer-messages");
    await comes(bench, "messages it may send", of, { ...can, buyerMessages: "granted" }, "nothing");
    for (const [enabled, right] of [
      [false, "nothing"],
      [true, "may it have buyer-messages"],
    ] as const) {
      await everywhere(
        bench,
        `INSERT INTO channels_connection_shipped_message_settings
            (connection_id, enabled, template, updated_at, last_stream_version)
          VALUES ($1, $2, 'It ships.', $3, 1) ON CONFLICT (connection_id) DO UPDATE SET enabled = EXCLUDED.enabled`,
        [named(of.connection), enabled, ago(hour)],
      );
      await comes(bench, `messages that are ${enabled ? "on" : "off"}`, of, can, right);
    }
  }
  await alike(bench, "after every claim about messages");
}

/** Work that cannot be read or kept is given to nobody. */
export async function unanswered(bench: Bench) {
  const { databases } = bench;
  await clears(bench);
  const can = { capabilities: [tracked] };
  for (const door of doors) {
    const of = await ready(bench, door);
    await wants(bench, of, [{}]);
    for (const [name, table, body] of [
      [context, exported, all],
      [context, marked, all],
      [context, "channel_outbound_lanes", all],
      [context, "channel_connection_health", all],
      [inventory, baselines, all],
      [context, scans, { ...can, history: "granted" }],
      [context, requests, { ...can, marketEvidence: "granted" }],
      [context, "channels_connection_shipped_message_settings", { ...can, buyerMessages: "required" }],
    ] as const) {
      await forgotten();
      await held.away(bench, name, table, () => fails(bench, `a claim without ${table}`, of, body));
    }
    const undo = await Promise.all(
      sides.map((side) =>
        trap(databases.on(side, context), true, {
          table: operations,
          on: `BEFORE UPDATE ON ${operations}`,
          when: "NEW.status = 'in-flight'",
        }),
      ),
    );
    await fails(bench, "a change nobody can keep", of, all);
    for (const drop of undo) await drop();
    await comes(bench, "a change after all", of, all, "update 5@105");
    // Without an answer of Inventory's there is only nothing to read.
    await held.away(bench, inventory, links, () =>
      comes(bench, "SKUs nobody can look up", of, { ...can, skuReads: "granted" }, "nothing"),
    );
  }
  await alike(bench, "after every claim that came to nothing");
}

/** A connection may be let in before a worker has written its row. There is nothing for it until then. */
export async function early(bench: Bench) {
  for (const door of doors) {
    const of = await ready(bench, door);
    await wants(bench, of, [{}]);
    const rows = await Promise.all(
      sides.map(async (side) => {
        const sql =
          "DELETE FROM channel_connections WHERE connection_id = $1 RETURNING to_jsonb(channel_connections)::text AS row";
        const { rows } = await bench.databases.on(side, context).query<{ row: string }>(sql, [named(of.connection)]);
        return rows[0]!.row;
      }),
    );
    await comes(bench, "a claim before its row", of, { ...all, ...orders, marketEvidence: "granted" }, "nothing");
    for (const [n, side] of sides.entries()) {
      const sql =
        "INSERT INTO channel_connections SELECT * FROM jsonb_populate_record(NULL::channel_connections, $1::jsonb)";
      await bench.databases.on(side, context).query(sql, [rows[n]]);
    }
    await comes(bench, "a claim once its row is there", of, all, "update 5@105");
  }
  await alike(bench, "after claims before a row");
}

/** Many claims at once are given each thing once. */
export async function races(bench: Bench) {
  const at = async (name: string, of: Of, body: Row, right: readonly string[]) => {
    const ask = claims(of.access, of.connection, body, waiting);
    const many = await Promise.all(right.map(() => bench.compare.ask(ask)));
    for (const side of sides) {
      const said = many.map((answers) => gives(answers[side])).sort();
      bench.compare.note(`${name}, ${side}`, `${said}` === `${right}` ? null : `give ${said.join("; ")}`);
    }
  };
  const of = await ready(bench);
  const three = [1, 2, 3].map((n): Line => ({ is: [n, 105] }));
  await wants(bench, of, three);
  const none = ["nothing", "nothing", "nothing"];
  const each = [...none, "update 1@105", "update 2@105", "update 3@105"];
  await at("claims at once", of, { ...all, maxOperations: 1 }, each);
  const other = await ready(bench);
  await at("reads at once", other, { ...all, history: "granted" }, [...none, "orders from 0"]);
}
