import type { Bench } from "./bench";
import { accounts } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { applied, after, type Subscribed } from "./freshness";
import { batches, jobs, runs } from "./inventory-files";
import { file, files, job, record, records } from "./inventory-file-reads";
import { attempts, items, noted } from "./inventory-fixtures";
import {
  all,
  allocation,
  attempt,
  cardAt,
  intake,
  metrics,
  place,
  places,
  restock,
  returned,
  returns,
  single,
  skuItems,
  skus,
  turnaround,
  unspoken,
} from "./inventory-reads";
import { unlogged as whyIt } from "./inventory-adjustments";
import { unlogged as wantedBy } from "./inventory-checkouts";
import { unlogged as setAside } from "./inventory-holds";
import { unlogged } from "./inventory-locations";
import { unlogged as fixed } from "./inventory-import-rows";
import { unlogged as keptAt } from "./inventory-new-items";
import { unlogged as soldTo } from "./inventory-offline-sales";
import { unlogged as found } from "./inventory-recovered";
import { unlogged as cameBack } from "./inventory-returns";
import { costEvents, stockEvents } from "./inventory-receipts";
import { card, cards, item, raw } from "./inventory-words";
import * as reads from "./payments-reads";

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql, [...values]);
};

type Refused = Readonly<{ error: Readonly<{ code: string }> }>;
type Counted = Readonly<{ cards: readonly Readonly<{ choices: readonly unknown[] }>[] }>;
type Told = Readonly<{ selected_options?: unknown; product_summary?: unknown }>;
type Listing = Readonly<{ action: Readonly<{ kind: string }> }>;
type Listings = Readonly<{
  items?: readonly Listing[];
  review?: Readonly<{ needsYou: Readonly<{ items: readonly Listing[] }> }>;
}>;

/** Stored data nobody writes, pages nobody can count, and a seller without a single link. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  for (const [path, query, caller] of [
    [all, "limit=ten", "owner"],
    [all, "limit=250.5", "owner"],
    [all, "offset=1.5", "owner"],
    [all, "offset=9007199254740992", "owner"],
    [files, "limit=0.5", "owner"],
    [files, "offset=Infinity", "owner"],
    [returns, "limit=2.5", "platform admin"],
    [returns, "offset=-1.5", "platform admin"],
    [skuItems("group=excluded"), "limit=ten", "owner"],
    [skuItems("group=needs-you"), "limit=1.9", "owner"],
    [skuItems("group=excluded&cursor=x"), "limit=Infinity", "owner"],
  ] as const) {
    const [name, ask] = [`${path} by ${query}`, at(`${path}${path.includes("?") ? "&" : "?"}${query}`, caller)];
    const { native } = await compare.same(name, 400, ask);
    const { code } = native.json<Refused>().error;
    compare.note(name, code === "invalid_query" ? null : `is refused as ${code}`);
  }
  const counting = "a card that cannot be counted in, beside one that can";
  const { native: counted } = await compare.same(counting, 200, at(intake(cards.misshapen, cards.plain), "owner"));
  const ways = () => counted.json<Counted>().cards.map((one) => one.choices.length);
  reads.expected(bench, counting, counted, ways, [0, 1]);

  const stock = (of: number, options: string) =>
    everywhere(
      bench,
      "UPDATE inventory_items SET catalog_catalog_item_id = $1, selected_options = $2 WHERE item_id = $3",
      [card(of), options, item(items.ofStranger)],
    );
  const asks = [
    ["stock", at(all, "stranger")],
    ["an item", at(single(items.ofStranger), "stranger")],
  ] as const;
  const [form] = raw;
  for (const [of, options, right] of [
    [cards.misshapen, JSON.stringify(raw), [raw, null]],
    [cards.whole, "[null]", [[], null]],
    [
      cards.whole,
      JSON.stringify([
        7,
        { ...form, more: 1 },
        { dimensionId: "condition" },
        { dimensionId: "condition", optionId: 1 },
      ]),
      [[form], "Form: Raw"],
    ],
    [cards.whole, JSON.stringify({ form: "raw" }), [[], null]],
  ] as const) {
    await stock(of, options);
    for (const [name, ask] of asks) {
      const title = `${name} of card ${of} whose options are ${options}`;
      const { native } = await compare.same(title, 200, ask);
      const told = () => {
        const { items: [listed] = [], ...one } = native.json<Told & Readonly<{ items?: readonly Told[] }>>();
        const { selected_options, product_summary } = listed ?? one;
        return [selected_options, product_summary];
      };
      reads.expected(bench, title, native, told, right);
    }
  }
  await stock(cards.whole, JSON.stringify(raw));
  for (const [name, ask] of asks) await compare.same(`${name} that can be read again`, 200, ask);

  const since = (time: string) =>
    everywhere(bench, "UPDATE inventory_items SET created_at = $1 WHERE item_id = $2", [time, item(items.ofStranger)]);
  const ask = at(single(items.ofStranger), "stranger");
  for (const [time, told] of [
    // The TypeScript API tells no time at all.
    ["infinity", null],
    ["-infinity", null],
    ["0099-12-31T23:59:59.999999Z", "0099-12-31T23:59:59.999Z"],
  ] as const) {
    await since(time);
    const answer = await compare.alone(`an item there since ${time}`, "typescript", ask, "front", 200);
    const { created_at: at } = answer.json<Readonly<{ created_at: string | null }>>();
    compare.note(`an item there since ${time}`, at === told ? null : `is told as since ${at}`);
    await compare.alone(`an item there since ${time}`, "native", ask, "front", 500);
  }
  await since("0100-01-01T00:00:00Z");
  await compare.same("an item there since long ago", 200, ask);

  // The events of an item say what was paid for it, and are told only while they agree with each other.
  const [bought, costs] = [stockEvents(items.ofStranger), costEvents(items.ofStranger)];
  const event = (stream: string, version: number, change: string) =>
    everywhere(bench, `UPDATE event_store_events SET ${change} WHERE stream_id = $1 AND stream_version = $2`, [
      stream,
      version,
    ]);
  const payload = (path: string, value: string) => `payload = jsonb_set(payload, '{${path}}', '${value}')`;
  for (const [name, stream, version, change, back, status] of [
    ["of another tenant", bought, 2, "tenant_id = 'tnt_other'", "tenant_id = 'tnt_identity'", 400],
    ["of another number", bought, 2, payload("receipt,quantity", '"1"'), payload("receipt,quantity", "1"), 400],
    ["of another item", bought, 2, payload("itemId", '"inv_x"'), payload("itemId", `"${item(items.ofStranger)}"`), 400],
    ["corrected for another", costs, 1, "for_account_id = 'acc_x'", `for_account_id = '${accounts.stranger}'`, 400],
    ["corrected to more", costs, 1, payload("receipt,quantity", "4"), payload("receipt,quantity", "3"), 400],
    ["without a time", costs, 1, "recorded_at = 'infinity'", "recorded_at = '2026-12-01T00:00:00Z'", 500],
    ["with a gap", bought, 2, "stream_version = 3", "stream_version = 2", 500],
  ] as const) {
    await event(stream, version, change);
    await compare.same(`an item with a receipt ${name}`, status, ask);
    await event(stream, name === "with a gap" ? 3 : version, back);
  }
  await compare.same("an item whose receipts agree again", 200, ask);
  await event(bought, 2, payload("receipt", "null"));
  await compare.same("an item with a receipt that is none", 500, ask);
  await everywhere(bench, "DELETE FROM event_store_events WHERE stream_id = $1", [bought]);
  await compare.same("an item without its events", 400, ask);

  await everywhere(
    bench,
    `UPDATE inventory_channel_sku_links SET state = 'needs-you', reason = 'choose-form', catalog_item_id = $1,
        dimension_id = 'form', question_options = '["raw"]' WHERE account_id = $2`,
    [card(cards.misshapen), accounts.stranger],
  );
  for (const path of [skus, skuItems("group=needs-you")]) {
    const name = `${path} of a card that cannot be read`;
    const { native } = await compare.same(name, 200, at(path, "stranger"));
    const actions = () => {
      const { review, items = review?.needsYou.items } = native.json<Listings>();
      return items?.map((one) => one.action.kind);
    };
    reads.expected(bench, name, native, actions, ["ignore"]);
  }
  await everywhere(
    bench,
    `UPDATE inventory_channel_sku_links SET state = 'excluded', reason = 'language-not-in-catalog', catalog_item_id = NULL,
        dimension_id = NULL, question_options = '[]' WHERE account_id = $1`,
    [accounts.stranger],
  );
  await compare.same("no links but one that is left out", 200, at(skus, "stranger"));
  await everywhere(bench, "DELETE FROM inventory_channel_sku_links WHERE account_id = $1", [accounts.stranger]);
  await compare.same("no links", 200, at(skus, "stranger"));
}

/** What follows each source. */
const follows = {
  catalog: [["inventory-catalog-item-projection", 5]],
  ordering: [["inventory-order-reservation-workflow", 1]],
  fulfillment: [
    ["inventory-fulfillment-restock-workflow", 1],
    ["inventory-fulfillment-recovered-item-workflow", 1],
    ["inventory-order-dispatch-workflow", 1],
  ],
  marketplace: [["inventory-turnaround-publication-projection", 1]],
  inventory: [
    ["inventory-item-projection", 1],
    ["inventory-hold-projection", 1],
    ["inventory-item-ledger-projection", 1],
    ["inventory-storage-location-projection", 1],
    ["inventory-restock-decision-projection", 1],
    ["inventory-reservation-projection", 1],
    ["inventory-hold-collision-projection", 1],
    ["inventory-recovered-item-projection", 1],
    ["inventory-channel-stock-allocation-projection", 1],
    ["inventory-turnaround-projection", 1],
  ],
} as const satisfies Readonly<Record<keyof typeof noted, readonly Subscribed[]>>;

/** The reads that wait for some projections alone. Every other one waits for all of them. */
export const some: Readonly<Record<string, readonly string[]>> = {
  [single(items.held)]: ["inventory-item-projection", "inventory-hold-projection", "inventory-item-ledger-projection"],
  [places]: ["inventory-storage-location-projection"],
  [restock]: ["inventory-restock-decision-projection", "inventory-item-ledger-projection", "inventory-item-projection"],
};

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const every = [
    all,
    single(items.held),
    allocation(items.held),
    cardAt(cards.whole),
    intake(cards.whole),
    places,
    restock,
    attempt(attempts.done),
    files,
    `${files}/sources`,
    file(batches.partial),
    job(jobs.failed),
    records,
    skus,
    skuItems("group=needs-you"),
    skuItems("group=awaiting-form"),
    turnaround,
  ];
  const returnsOnly = [returns, returned(1), metrics];
  // The answer names every projection that is behind, in one order.
  for (const path of every) await compare.same(`${path} before anything was applied`, 503, after(bench, path, noted));
  for (const path of returnsOnly)
    await compare.same(`${path} before anything was applied`, 503, after(bench, path, noted, "platform admin"));

  for (const [source, projections] of Object.entries(follows) as [keyof typeof noted, readonly Subscribed[]][]) {
    const named = { [source]: noted[source] };
    const step = async (when: string, behind: readonly Subscribed[]) => {
      for (const path of [all, ...Object.keys(some)]) {
        const waits = behind.some(([projection]) => some[path]?.includes(projection) ?? true);
        await compare.same(`${path} ${when}`, waits ? 503 : 200, after(bench, path, named));
      }
    };
    await step(`before ${source}`, projections);
    for (const [index, one] of projections.entries()) {
      await applied(bench, "inventory", source, noted[source], [one]);
      await step(`with ${one[0]} of ${source}`, projections.slice(index + 1));
    }
  }
  for (const path of every) await compare.same(`${path} when all is there`, 200, after(bench, path, noted));
  for (const path of returnsOnly.filter((path) => path !== metrics))
    await compare.same(`${path} when all is there`, 200, after(bench, path, noted, "platform admin"));
  await compare.same("stock behind something newer", 503, after(bench, all, { inventory: noted.inventory + 1 }));
  // Inventory follows none of these.
  for (const source of ["payments", "auth"])
    await compare.same(`stock does not wait for ${source}`, 200, after(bench, all, { [source]: 99 }));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["a hold", 401, at("/holds", "nobody", post)],
    ["a path with a slash at its end", 404, at(`${places}/`, "owner")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 404, at("/items/no%2Ditem", "owner")],
    ["a path nobody knows", 404, at("/nothing", "owner")],
    ["a method the path does not have", 404, at(turnaround, "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({
    PLATFORM_API_NATIVE_EXCEPT: "GET /api/inventory/items,POST /api/inventory/storage-locations",
  });
  await compare.same("handed back", 200, at(all, "owner"), relay);
  await compare.same("a change handed back", 400, at(places, "owner", post), relay);
  await compare.same("a change not handed back", 400, at(place(1), "owner", { method: "PATCH", body: {} }));
  await compare.same("not handed back", 200, at(single(items.held), "owner"));
  await bench.restart();
}

/** The database copies a file's rows with their numbers as they are written. Both runtimes read the same of them. */
const read = (row: string) => JSON.stringify(JSON.parse(row));
const ofJob = "(SELECT created_at FROM inventory_import_batch_jobs job WHERE job.job_id = row.job_id)";
const ofInput = "(SELECT created_at FROM inventory_import_batch_job_inputs input WHERE input.input_id = row.input_id)";

/** Both sides hold the same, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  // The id of a listing's stock says nothing of when it was made. The position of its first event does.
  const inOrder = (id: string) =>
    `COALESCE(regexp_replace(${id}, 'inv_listing_stock_[0-9a-f]+', (SELECT 'inv_listing_stock_' || lpad(min(global_position)::text, 12, '0')
        FROM event_store_events WHERE stream_id = 'inventory.item-' || substring(${id} FROM 'inv_listing_stock_[0-9a-f]+'))), ${id})`;
  for (const [table, key, minted = ""] of [
    ["inventory_items", inOrder("item_id")],
    ["inventory_holds", "hold_id"],
    ["inventory_item_ledger", `${inOrder("row.stream_id")}, stream_version, ledger_entry_id`],
    ["inventory_storage_locations", "storage_location_id"],
    ["inventory_hold_collisions", "collision_id"],
    ["inventory_reservation_pages", "reservation_request_id"],
    ["inventory_certificate_holders", "account_id, grading_company, certificate"],
    ["inventory_catalog_items", "catalog_item_id"],
    ["inventory_channel_stock_allocations", "inventory_item_id"],
    ["inventory_restock_decisions", "decision_id"],
    ["inventory_recovered_items", "recovered_item_id"],
    ["inventory_recovered_item_audit", "recovered_item_id, stream_version, action, event_id"],
    ["inventory_recovered_item_values", "recovery_id"],
    ["inventory_mutation_attempts", "attempt_key"],
    ["inventory_item_adjustment_idempotency", "idempotency_key"],
    ["inventory_import_batch_rows", "row_id"],
    // An id that is made here is another one on each side.
    ["inventory_import_batches", "created_at, batch_id"],
    ["inventory_import_batch_job_inputs", "created_at, input_id"],
    ["inventory_import_snapshot_rows", `${ofInput}, input_id, row_number`],
    ["inventory_import_batch_jobs", "created_at, job_id"],
    ["inventory_import_batch_job_events", `${ofJob}, job_id, sequence`],
    ["inventory_import_batch_work_units", `${ofJob}, job_id, unit_id`],
    ["inventory_import_commit_inputs", "batch_id, created_at"],
    ["inventory_import_connector_shadows", "batch_id"],
    ["inventory_import_draft_listing_outbox", "message_id"],
    // Its ids are of a kind no other thing has, and nothing names them.
    ["inventory_import_account_sku_mappings", "account_id, normalized_seller_sku, catalog_item_id", "mapping_id"],
    ["inventory_switch_runs", "account_id, source, as_of"],
    ["inventory_switch_cutover_baselines", "account_id"],
    ["inventory_channel_sku_links", "account_id, sku_id"],
    ["inventory_channel_sku_form_assertions", "account_id"],
    ["inventory_channel_sku_fences", "account_id, sku_id"],
    ["inventory_channel_sku_review_looks", "account_id, actor_id"],
    ["inventory_turnaround_sales", "event_id"],
    // Ids made in the same moment have no order. Their events have one.
    [
      "inventory_turnaround_receipt_entries",
      "(SELECT global_position FROM event_store_events WHERE event_id = entry_id), entry_id",
    ],
    ["inventory_turnaround_listing_states", "event_id"],
    ["event_store_events", "global_position"],
    ["event_store_streams", inOrder("row.stream_id")],
    ["event_owner_stream_invalidations", inOrder("owner_stream_id")],
    ["event_owner_stream_reservations", "reservation_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "inventory");
    const rows = await compare.rows(
      table,
      on,
      `SELECT (to_jsonb(row) - '${minted}')::text AS row FROM ${table} row ORDER BY ${key}`,
      table === "inventory_import_commit_inputs" ? read : undefined,
    );
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  const requests = "event_request_terminals";
  const rows = await compare.rows(
    requests,
    (side) => databases.on(side, "marketplace"),
    `SELECT to_jsonb(row)::text AS row FROM ${requests} row ORDER BY request_id`,
  );
  compare.note(`${requests} at all`, rows > 0 ? null : "none");
  // What both hosts agree on between databases. A digest is of times, so each side has its own.
  for (const database of ["inventory", "marketplace"] as const)
    for (const [table, key] of [
      ["event_configuration_store_identity", "singleton"],
      ["event_configuration_journal_heads", `role, ${inOrder("key")}`],
      ["event_configuration_guard_history", `role, ${inOrder("key")}, sequence`],
      ["event_owner_stream_inbound_evidence", inOrder("evidence_id")],
    ] as const)
      await compare.rows(
        `${table} of ${database}`,
        (side) => databases.on(side, database),
        `SELECT regexp_replace(to_jsonb(row)::text, '[0-9a-f]{64}', 'a digest', 'g') AS row FROM ${table} row ORDER BY ${key}`,
      );
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/inventory/import-batches/{id}"],
    ["what was exported of changes", hosts.exported(), "/api/inventory/storage-locations/{id}"],
    ["what was exported of new stock", hosts.exported(), "/api/inventory/items/listing-stock/ensure"],
    ["what was exported of counting in", hosts.exported(), "/api/inventory/stock-intake"],
    ["what was exported of stock", hosts.exported(), "/api/inventory/items/{id}/adjustments"],
    ["what was exported of holds", hosts.exported(), "/api/inventory/items/{id}/holds"],
    ["what was exported of checkouts", hosts.exported(), "/api/inventory/checkout-reservations"],
    ["what was exported of more time", hosts.exported(), "/api/inventory/checkout-reservations/{id}/extend"],
    [
      "what was exported of checkouts that let go",
      hosts.exported(),
      "/api/inventory/checkout-reservations/{id}/release",
    ],
    ["what was exported of releases", hosts.exported(), "/api/inventory/holds/{id}/release"],
    ["what was exported of decisions", hosts.exported(), "/api/inventory/restock-decisions/{id}/decision"],
    ["what was exported of actions", hosts.exported(), "/api/inventory/recovered-items/{id}/actions"],
    ["what was exported of answers", hosts.exported(), "/api/inventory/channel-skus/tcgplayer/{skuId}/answer"],
    ["what was exported of rows", hosts.exported(), "/api/inventory/import-batches/{id}/rows/{rowId}/resolve"],
    ["what was exported of files", hosts.exported(), "/api/inventory/import-batches/{id}/commit"],
    ["what was exported of records", hosts.exported(), "/api/inventory/switching-tools/activate"],
    ["what was exported of sales", hosts.exported(), "/api/inventory/items/{id}/offline-sales"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    const said = [unspoken, unlogged, whyIt, soldTo, setAside, cameBack, found, fixed, keptAt, wantedBy].flat();
    for (const secret of [...fixture.secrets, ...said])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
