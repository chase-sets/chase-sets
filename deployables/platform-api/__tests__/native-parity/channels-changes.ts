import type { Bench } from "./bench";
import { accounts } from "./callers";
import { reason } from "./channels-attention";
import { journals } from "./channels-closures";
import { path as earnings } from "./channels-earnings";
import { noted, streams } from "./channels-fixtures";
import {
  all,
  attention,
  coverage,
  differences,
  drift,
  history,
  holds,
  log,
  one,
  publication,
  publications,
  sales,
  unspoken,
} from "./channels-reads";
import { connections, failsAlike, named, print, type Row } from "./channels-words";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Subscribed } from "./freshness";
import { ago, hour, minute } from "./times";

const { selling, ebay, setup, gone, resting, quiet, ofRecovery, ofStranger } = connections;

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "channels").query(sql, [...values]);
};
/** Sets a column of the rows of one connection, and says how to set it back. */
async function set(bench: Bench, table: string, column: string, value: unknown, connection: number = selling) {
  const { rows } = await bench.databases.on("native", "channels").query<{
    kept: string | null;
  }>(`SELECT ${column}::text AS kept FROM ${table} WHERE connection_id = $1 LIMIT 1`, [named(connection)]);
  const put = (value: unknown) =>
    everywhere(bench, `UPDATE ${table} SET ${column} = $1 WHERE connection_id = $2`, [value, named(connection)]);
  await put(value);
  return () => put(rows[0]!.kept);
}

/** Stored data no command writes. Each side has a status of its own for it, and says no more than its code. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  const failed = (name: string, path: string, kept?: string) => failsAlike(bench, name, at(path, "owner"), kept);
  for (const [column, value] of [
    ["provider_key", "TCGplayer"],
    ["created_at", "yesterday"],
    ["bindings", "[{}]"],
    ["bindings", '[{"storageLocationId":"a"},{"storageLocationId":"a"}]'],
  ] as const) {
    const back = await set(bench, "channel_connections", column, value, quiet);
    for (const path of [all, log(quiet)]) await failed(`${path} with ${column} ${value}`, path);
    await compare.same(`one with ${column} ${value}`, 200, at(one(quiet), "owner"));
    await back();
  }
  for (const path of [all, log(quiet)]) await compare.same(`${path} that can be read again`, 200, at(path, "owner"));

  const side = { amountMinor: 1_000, currency: "USD", quantity: 1 };
  for (const [name, status, compared] of [
    ["a comparison nobody can read", 503, { observed: {} }],
    ["one that can be read again", 200, { observed: side, expected: side }],
  ] as const) {
    await everywhere(bench, "UPDATE channel_reconciliation_items SET compared_values = $1 WHERE connection_id = $2", [
      JSON.stringify(compared),
      named(quiet),
    ]);
    await compare.same(name, status, at(differences(quiet), "owner"));
  }

  await everywhere(bench, "ALTER TABLE channel_reconciliation_state RENAME TO parity_gone");
  for (const path of [drift(selling), differences(selling)])
    await compare.same(`${path} without its table`, 503, at(path, "owner"));
  await everywhere(bench, "ALTER TABLE parity_gone RENAME TO channel_reconciliation_state");
  await everywhere(bench, "ALTER TABLE channels_ebay_sale_links RENAME TO parity_gone");
  await compare.same("eBay's without its table", 503, at(differences(setup), "owner"));
  await everywhere(bench, "ALTER TABLE parity_gone RENAME TO channels_ebay_sale_links");
  await everywhere(bench, "ALTER TABLE event_store_events RENAME TO parity_gone");
  await compare.same("one without its events", 500, at(one(selling), "owner"));
  await everywhere(bench, "ALTER TABLE parity_gone RENAME TO event_store_events");
  for (const [table, path, kept] of [
    ["channel_connections", all],
    ["channel_connection_health", attention(selling)],
    ["channel_sync_runs", attention(selling)],
    ["channels_ebay_listing_looks", attention(setup)],
    ["channel_outbound_lanes", holds, "private, no-store"],
    ["channel_order_history", history, "no-store"],
    ["channels_connection_facts", publications],
    ["channels_channel_mappings", publication(selling)],
    ["channel_order_attention", sales(selling), "no-store"],
    ["channel_seller_market_evidence_requests", coverage(selling), "no-store"],
  ] as const) {
    await everywhere(bench, `ALTER TABLE ${table} RENAME TO parity_gone`);
    await failed(`${path} without ${table}`, path, kept);
    await everywhere(bench, `ALTER TABLE parity_gone RENAME TO ${table}`);
    await compare.same(`${path} with ${table} again`, 200, at(path, "owner"));
  }
}

/** What asks for the seller when something else was compared, and what was stored as no command writes it. */
export async function asked(bench: Bench) {
  const { compare, at } = bench;
  const told = (name: string, status: number, connection: number) =>
    compare.same(name, status, at(attention(connection), "owner"));
  const member = (n: number, change: Row = {}) => ({
    identity: `finding:${n}`,
    kind: "structural",
    settlement: "open",
    ...change,
  });
  const found = (count: number) => Array.from({ length: count }, (_, n) => member(n));
  const { fingerprint } = reason("drift");
  for (const [name, connection, generation] of [
    [
      "a difference on another channel",
      ebay,
      { fingerprint, members: [member(1), member(2, { settlement: "accepted" })] },
    ],
    ["one that asks for nobody", ebay, { fingerprint, members: [member(1, { kind: "stale-snapshot" })] }],
    ["one of another comparison", ebay, { fingerprint: print("another"), members: found(1) }],
    ["a hundred differences", resting, { fingerprint, members: found(100) }],
    ["more than a hundred", resting, { fingerprint, members: found(101) }],
    ["none that is open", resting, { fingerprint, members: [] }],
  ] as const) {
    const back = await set(
      bench,
      "channel_reconciliation_state",
      "drift_generation",
      JSON.stringify(generation),
      connection,
    );
    await told(name, 200, connection);
    await back();
  }

  const closed = reason("polling", { state: "closed" });
  for (const [column, value, status] of [
    ["reasons", JSON.stringify([closed]), 200],
    ["reasons", JSON.stringify([closed, closed]), 400],
    ["reasons", JSON.stringify([{ ...closed, more: 1 }]), 400],
    ["reasons", JSON.stringify([{ ...closed, generation: 0 }]), 400],
    ["reasons", JSON.stringify([{ ...closed, lastOccurredAt: ago(hour) }]), 400],
    ["reasons", JSON.stringify([{ ...closed, reasonCode: "weather" }]), 400],
    ["reasons", JSON.stringify([null]), 400],
    ["policy_revision", "first", 400],
    ["observed_at", "yesterday", 400],
    ["observed_at", null, 200],
  ] as const) {
    const back = await set(bench, "channel_connection_health", column, value, quiet);
    await told(`health with ${column} ${String(value).slice(0, 200)}`, status, quiet);
    await back();
  }
  for (const [table, connection, outcome, status] of [
    ["channel_live_export_operations", gone, { kind: "live-export-unknown", reason: "cap-exceeded" }, 200],
    ["channel_live_export_operations", gone, { kind: "live-export-unknown", reason: "moonlight" }, 400],
    ["channel_live_export_operations", gone, { kind: "live-export-unknown" }, 400],
    ["channel_live_export_operations", gone, { kind: "order-pull-unknown", reason: "session-lost" }, 200],
    ["channel_live_export_operations", gone, {}, 200],
  ] as const) {
    const back = await set(bench, table, "outcome", JSON.stringify(outcome), connection);
    await told(`work that ended as ${JSON.stringify(outcome)}`, status, connection);
    await back();
  }
  for (const n of [ebay, gone, resting, quiet]) await told(`${n} as it was`, 200, n);

  // What waits on eBay is told from the looks at each listing, whatever was compared before.
  const settled = async (name: string, status: number, asks = status) => {
    await told(`${name}, as what asks for the seller`, asks, setup);
    await compare.same(`${name}, one by one`, status, at(differences(setup), "owner"));
  };
  for (const after of [minute, 11 * hour, 13 * hour]) {
    await set(bench, "channels_ebay_listing_looks", "compared_at", ago(after), setup);
    await settled(`eBay's ${after / hour} hours after the last look`, 200);
  }
  await everywhere(bench, "UPDATE channels_ebay_listing_looks SET answer = 'keep' WHERE confirmed AND answer IS NULL");
  await settled("eBay's when the seller kept every change", 200);
  await everywhere(bench, "UPDATE channel_connections SET status = 'disconnected' WHERE connection_id = $1", [
    named(setup),
  ]);
  await settled("eBay's when it is disconnected", 404, 200);
  await everywhere(bench, "UPDATE channel_connections SET status = 'pending-setup' WHERE connection_id = $1", [
    named(setup),
  ]);
}

type Progress = Readonly<{ history: Readonly<{ status: string; nextAction: string | null }> }>;

type Held = Readonly<{ items: readonly Readonly<{ heldListings: number; summary: string }>[] }>;
const why = [
  ["off", "Turn on automatic sales"],
  ["unread", "until it can read your TCGplayer orders"],
  ["unrecorded", "until a sale made there is recorded"],
] as const;

/** What keeps quantities from going up on TCGplayer is read as it is asked for, connection by connection. */
export async function raises(bench: Bench) {
  const { compare, at } = bench;
  /** What each connection is told, in their order: why, and of how many listings. */
  const told = async (name: string, wanted: readonly string[], caller: "owner" | "stranger" = "owner") => {
    const { native } = await compare.same(`raises: ${name}`, 200, at(holds, caller));
    const found = native
      .json<Held>()
      .items.flatMap(({ heldListings, summary }) =>
        why.filter(([, words]) => summary.includes(words)).map(([reason]) => `${reason} ${heldListings}`),
      );
    compare.note(`raises: ${name}`, found.join() === wanted.join() ? null : `told ${found.join()}`);
  };
  const put = (sql: string, ...values: readonly unknown[]) => everywhere(bench, sql, values);
  const code = "staged-raise-held";
  const hold = (connection: number, from: string | null, to: string | null) =>
    put(
      `UPDATE channel_outbound_operations SET last_rejection_code = $3
        WHERE connection_id = $1 AND status IN ('pending', 'in-flight') AND last_rejection_code IS NOT DISTINCT FROM $2`,
      named(connection),
      from,
      to,
    );
  await told("when none waits", []);
  // One of them is being sent, which is not one that waits.
  await hold(selling, null, code);
  await hold(quiet, "staged-session", code);
  await hold(resting, "staged-overflow", code);
  await hold(ofStranger, "staged-overflow", code);
  await told("a list nobody read, and sales that are off", ["unread 7", "off 1"]);
  await told("another account's", ["off 1"], "stranger");

  const list = (due: string, isRead = true) =>
    put(
      `UPDATE channel_order_history_scans SET new_orders_read = $2, new_orders_due_at = ${due} WHERE connection_id = $1`,
      named(selling),
      isRead,
    );
  for (const [due, isRead, wanted] of [
    ["now() + interval '1 hour'", true, "unrecorded 7"],
    ["now() - interval '10 minutes'", true, "unrecorded 7"],
    ["now() - interval '20 minutes'", true, "unread 7"],
    ["NULL", true, "unread 7"],
    ["now() + interval '1 hour'", false, "unread 7"],
  ] as const) {
    await list(due, isRead);
    await told(`a list ${isRead ? "that was read" : "that was not"}, due ${due}`, [wanted, "off 1"]);
  }
  await list("now() + interval '1 day'");

  await put(
    `INSERT INTO channel_order_history_members (connection_id, order_number, scan_id, new_order)
      SELECT connection_id, 'parity', scan_id, true FROM channel_order_history_scans WHERE connection_id = $1`,
    named(selling),
  );
  const member = (change: string) =>
    put(`UPDATE channel_order_history_members SET ${change} WHERE connection_id = $1`, named(selling));
  await told("an order on the list nobody read", ["unread 7", "off 1"]);
  await member("missing = true");
  await told("one that is missing", ["unread 7", "off 1"]);
  await member("new_order = false");
  await told("one that is not new", ["unrecorded 7", "off 1"]);
  await member("new_order = true, checked = true");
  await told("one that was read", ["unrecorded 7", "off 1"]);
  await member("checked = false, scan_id = '00000000-0000-4000-8000-000000000099'");
  await told("one of an earlier list", ["unrecorded 7", "off 1"]);
  await put("DELETE FROM channel_order_history_members WHERE connection_id = $1", named(selling));

  const gaps = (from: string, to: string) =>
    put(
      "UPDATE channel_order_observations SET state = $3 WHERE connection_id = $1 AND state = $2",
      named(selling),
      from,
      to,
    );
  await gaps("gap", "expired");
  await told("a sale the seller is asked about", ["unrecorded 7", "off 1"]);
  const question = (resolved: string) =>
    put(
      `UPDATE channel_order_attention SET resolved_at = ${resolved}
        WHERE connection_id = $1 AND reason = 'tcgplayer-order-in-snapshot-interval'`,
      named(selling),
    );
  await question("now()");
  await told("sales that are all recorded", ["off 1"]);
  const first = async (state: string, record: unknown) =>
    put(
      "UPDATE channel_order_observations SET state = $1, record = $2 WHERE provider_event_id = 'event-1'",
      state,
      JSON.stringify(record),
    );
  const sale = { kind: "order", lines: [{ productId: "1", skuId: null, quantity: 1 }] };
  for (const [name, state, record, wanted] of [
    ["a sale that waits", "pending", sale, ["unrecorded 7", "off 1"]],
    ["a sale that is being recorded", "processing", sale, ["unrecorded 7", "off 1"]],
    ["a sale without lines", "pending", { kind: "order", lines: [] }, ["unrecorded 7", "off 1"]],
    ["a sale that says nothing", "pending", {}, ["unrecorded 7", "off 1"]],
    ["a summary", "pending", { ...sale, kind: "summary" }, ["off 1"]],
    ["a sale that is no order", "invalid", sale, ["off 1"]],
  ] as const) {
    await first(state, record);
    await told(name, wanted);
  }
  await first("pending", { kind: "order", lines: 7 });
  await failsAlike(bench, "raises: a sale nobody can read", at(holds, "owner"), "private, no-store");
  await first("completed", sale);
  await told("sales that are all recorded again", ["off 1"]);

  await put(
    `UPDATE channel_order_absorption SET absorb_from = NULL, interval_from = NULL, snapshot_id = NULL,
      snapshot_captured_at = NULL WHERE connection_id = $1`,
    named(selling),
  );
  await told("sales that are off for both", ["off 7", "off 1"]);
  await put(
    `UPDATE channel_order_absorption SET absorb_from = $2::timestamptz, interval_from = $2::timestamptz,
      snapshot_id = 'snapshot-3', snapshot_captured_at = $2::timestamptz WHERE connection_id = $1`,
    named(selling),
    ago(72 * hour),
  );
  await list("NULL", false);
  await question("NULL");
  await gaps("expired", "gap");
  await hold(selling, code, null);
  await hold(quiet, code, "staged-session");
  await hold(resting, code, "staged-overflow");
  await hold(ofStranger, code, "staged-overflow");
  await told("when none waits any more", []);
}

/** Everything a scan of the seller's history may wait for, and what else says that the seller must sign in. */
export async function scans(bench: Bench) {
  const { compare, at } = bench;
  const told = async (name: string, status: string, nextAction: string | null) => {
    const { native } = await compare.same(name, 200, at(history, "owner"));
    const { history: said } = native.json<Progress>();
    const isRight = said.status === status && said.nextAction === nextAction;
    compare.note(name, isRight ? null : `has ${JSON.stringify(said)}`);
    await compare.same(`${name}, for its sales`, 200, at(sales(selling), "owner"));
  };
  await told("a scan that runs", "importing", null);
  for (const [status, next] of [
    ["sampled", null],
    ["permission", "allow"],
    ["sign-in", "sign-in"],
    ["wrong-seller", "sign-in"],
    ["complete", null],
    ["another", null],
  ] as const) {
    const back = await set(bench, "channel_order_history_scans", "status", status);
    await told(`a scan that is ${status}`, status, next);
    await back();
  }
  for (const [checked, total] of [
    [45, 45],
    [46, 45],
    [0, 0],
    [1, null],
    [1, 3],
  ] as const) {
    await everywhere(
      bench,
      "UPDATE channel_order_history_scans SET checked = $1, total = $2 WHERE connection_id = $3",
      [checked, total, named(selling)],
    );
    await told(`a scan that has ${checked} of ${total}`, "importing", null);
  }
  const put = (change: string, values: readonly unknown[] = []) => everywhere(bench, change, values);
  await put(
    `UPDATE channel_connector_liveness_authority
      SET last_seen_at = $1::timestamptz, heartbeat_due_at = $1::timestamptz + interval '1 hour' WHERE connection_id = $2`,
    [ago(2 * hour), named(selling)],
  );
  await told("a scan whose connector is silent", "waiting", null);
  await put("UPDATE channel_tcgplayer_seller_bindings SET mismatch_at = $1 WHERE connection_id = $2", [
    ago(minute),
    named(selling),
  ]);
  await told("a scan of another seller", "wrong-seller", "sign-in");
  await put("UPDATE channel_connector_pairings SET state = 'closed', closed_at = now() WHERE pairing_id = 'pairing-1'");
  await told("a scan nobody is paired for", "unpaired", null);
  await put("UPDATE channel_connections SET status = 'paused' WHERE connection_id = $1", [named(selling)]);
  await put("UPDATE channel_connections SET status = 'disconnected' WHERE connection_id = $1", [named(quiet)]);
  await told("a scan of a connection that is paused", "paused", null);
  await put("UPDATE channel_connections SET status = 'active' WHERE connection_id = ANY($1)", [
    [named(selling), named(quiet)],
  ]);
  await compare.same("another account's", 200, at(sales(ofRecovery), "recovery"));
}

/** What follows each source, in the order a read names those that are behind. */
const follows = {
  catalog: [
    ["channel-catalog-publication-facts", 1],
    ["channel-listing-desired-state-reaction", 1],
  ],
  identity: [
    ["channel-seller-market-evidence-erasure", 1],
    ["channel-account-closure", 1],
  ],
  inventory: [
    ["channel-inventory-publication-facts", 2],
    ["channel-fulfillment-item-facts", 1],
    ["channel-listing-desired-state-reaction", 2],
    ["channel-fulfillment-observation-retry", 1],
  ],
  marketplace: [
    ["channel-marketplace-publication-facts", 1],
    ["channel-listing-desired-state-reaction", 1],
  ],
  fulfillment: [["channel-tracking-writeback", 1]],
  channels: [
    ["channel-connection-projection", 1],
    ["ebay-seller-setup-reconciliation", 1],
    ["platform-policy-document-projection", 1],
    ["channel-owned-publication-state", 1],
    ["tcgplayer-csv-projection", 1],
    ["channel-listing-desired-state-reaction", 1],
    ["channel-fulfillment-observation-retry", 1],
  ],
} as const satisfies Readonly<Record<keyof typeof noted, readonly Subscribed[]>>;

/** The reads that wait for one projection alone. Every other one waits for all of them. */
const some: Readonly<Record<string, readonly string[]>> = {
  [one(selling)]: ["channel-connection-projection"],
  [`${one(quiet)}/manual-sync`]: ["channel-connection-projection", "tcgplayer-csv-projection"],
  [publication(selling)]: ["channel-owned-publication-state"],
};

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const after = (path: string, sources: Readonly<Record<string, number>>): Ask => fresh.after(bench, path, sources);
  const whole = [
    all,
    holds,
    attention(selling),
    drift(selling),
    differences(selling),
    log(selling),
    coverage(selling),
    sales(selling),
    earnings,
  ];
  const every = [...Object.keys(some), ...whole, history, publications];
  // The answer names every projection that is behind, in one order.
  for (const path of every) await compare.same(`${path} before anything was applied`, 503, after(path, noted));

  for (const [source, projections] of Object.entries(follows) as [keyof typeof noted, readonly Subscribed[]][]) {
    const step = async (when: string, behind: readonly Subscribed[]) => {
      for (const path of [all, ...Object.keys(some)]) {
        const waits = behind.some(([projection]) => some[path]?.includes(projection) ?? true);
        await compare.same(`${path} ${when}`, waits ? 503 : 200, after(path, { [source]: noted[source] }));
      }
    };
    await step(`before ${source}`, projections);
    for (const [index, next] of projections.entries()) {
      await fresh.applied(bench, "channels", source, noted[source], [next]);
      await step(`with ${next[0]} of ${source}`, projections.slice(index + 1));
    }
  }
  for (const path of every) await compare.same(`${path} when all is there`, 200, after(path, noted));
  await compare.same("connections behind something newer", 503, after(all, { channels: noted.channels + 1 }));
  // Channels follows none of these.
  for (const source of ["checkout", "auth", "ordering", "settlement"])
    await compare.same(`connections do not wait for ${source}`, 200, after(all, { [source]: 99 }));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["the providers there are", 200, at("/connections/providers", "owner")],
    ["the providers there are, to nobody", 401, at("/connections/providers", "nobody")],
    ["a connection that starts to sell", 401, at(`${one(selling)}/activate`, "nobody", post)],
    ["a connection that ends", 401, at(`${one(selling)}/disconnect`, "nobody", post)],
    ["how a connector is paired", 401, at(`${one(selling)}/connector-pairing`, "nobody")],
    ["a sync by hand", 401, at(`${one(selling)}/manual-sync`, "nobody")],
    ["a connection to eBay", 401, at(`/ebay/connections/${named(ebay)}`, "nobody")],
    ["a path with a slash at its end", 404, at(`${all}/`, "owner")],
    ["a path nobody knows", 404, at("/nothing", "owner")],
    ["a method the path does not have", 404, at(history, "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/channels/order-history" });
  await compare.same("handed back", 200, at(history, "owner"), relay);
  await compare.same("not handed back", 200, at(publications, "owner"));
  await bench.restart();
}

/** Both sides have stored the same, and nothing private is in what the native host tells others. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await journals(bench);
  for (const [table, key] of [
    ["channel_connections", "connection_id"],
    ["channel_connection_health", "connection_id"],
    ["channel_connection_attention", "connection_id, reason_code, reason_generation"],
    ["channel_reconciliation_items", "connection_id, channel_listing_id"],
    ["channel_drift_decisions", "connection_id, channel_listing_id"],
    ["channel_drift_decision_operations", "operation_id"],
    ["channel_outbound_operations", "operation_id"],
    ["channel_outbound_lanes", "connection_id, channel_listing_id"],
    ["channel_order_attention", "connection_id, order_reference, reason"],
    ["channel_order_observations", "provider_event_id"],
    ["channel_order_history", "account_id, order_number"],
    ["channel_order_absorption", "connection_id"],
    ["channel_order_history_members", "connection_id, order_number"],
    ["channels_channel_listing_links", "channel_listing_id"],
    ["channels_ebay_listing_looks", "connection_id, external_listing_id, variation"],
    ["channels_ebay_sale_links", "connection_id, external_listing_id, variation"],
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "channels");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  const { rows } = await databases.on("native", "channels").query<{ kept: boolean }>(
    `SELECT NOT (has_column_privilege($1, 'channel_connections', 'credential_reference', 'SELECT')
        OR has_column_privilege($1, 'channel_connector_pairings', 'code_hash', 'SELECT')) AS kept`,
    ["platform_api_native"],
  );
  compare.note("the native host's role", rows[0]!.kept ? null : "may read a credential's place or a pairing's code");
  const { rows: columns } = await databases.on("native", "auth").query<{ name: string }>(
    `SELECT column_name AS name FROM information_schema.columns
      WHERE table_name = 'auth_connector_grants' AND column_name LIKE '%hash'
        AND has_column_privilege($1, 'auth_connector_grants', column_name, 'SELECT')`,
    ["platform_api_native"],
  );
  compare.note("the native host's role", columns.length === 0 ? null : "may read what the extension signs in with");
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/channels/connections/{connectionId}/outbound-operations"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, ...unspoken, accounts.owner, named(streams.unread)])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
