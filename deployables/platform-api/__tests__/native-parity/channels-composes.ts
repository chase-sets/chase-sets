import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { desired, wanted } from "./channels-answers";
import { inForce, withdrawn } from "./channels-closures";
import { alike as runsAlike, besides, idsOf, repaired, wished } from "./channels-endings";
import * as paused from "./channels-held";
import * as sync from "./channels-manual";
import { connections, failsAlike, listing, named, onChannel, print, type Row } from "./channels-words";
import { align, context, count, crowd, dies, doors, everywhere, leaves, stored } from "./channels-writes";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day, minute } from "./times";
import { deaths, times } from "./writes";

const ask = (
  { at }: Bench,
  connection: number | string,
  body: unknown = undefined,
  caller: CallerName = "owner",
): Ask => at(sync.path(connection, "compose"), caller, { method: "POST", body });

type Cells = Readonly<Record<string, string>>;
/** The rows of a staged file, of which the first says what the cards are named. */
const usualFile: readonly Cells[] = [{}, {}, {}];
const linkTo = (card: number, condition = "Near Mint") => {
  const key = `product:${card}`;
  return `tcgplayer:${key.length}:${key}:${condition.length}:${condition}`;
};
/** What waits for a listing: its card, how it is linked, and what the change says. */
type Change = Readonly<{
  card?: number;
  /** The channel's listing, where it is not the card in near mint condition. */
  linked?: string | null;
  quantity?: number;
  price?: number;
  currency?: string;
  /** The last price of a listing that is withdrawn. */
  over?: Readonly<{ amountMinor: number; currency: string }> | null;
  own?: Row;
}>;

let last = 20_000;
let made = 6_000;
/** Changes that wait for a connection, of which the last one here has waited longest. */
async function wants(bench: Bench, connection: number, changes: readonly Change[]) {
  const listings: number[] = [];
  for (const [at, change] of changes.entries()) {
    const n = (last += 1);
    listings.push(n);
    const { card = 1_001 + at, linked = linkTo(card), quantity = 5, price = 1_005, currency = "USD" } = change;
    const { draft } = desired(connection, n, wanted(n)) as Readonly<{ draft: Row }>;
    const { delist } = desired(connection, n, wanted(n), true) as Readonly<{ delist: Row }>;
    const payload =
      change.over === undefined
        ? { kind: "draft", draft: { ...draft, quantity, price: { amountMinor: price, currency } } }
        : { kind: "delist", delist: { ...delist, lastPublishedPrice: change.over } };
    await wished(bench, connection, n, {
      linked: { external_listing_id: linked },
      change: {
        operation_kind: change.over === undefined ? "update" : "delist",
        payload,
        payload_digest: print(JSON.stringify(payload)),
        next_attempt_at: ago(minute),
        ...change.own,
      },
    });
  }
  await align(bench);
  return listings;
}
/** The seller sends what they have at TCGplayer, and tells both sides. */
const sends = (bench: Bench, connection: number, rows = usualFile, names = sync.staged as readonly string[]) =>
  bench.compare.same("a staged file", 200, sync.upload(bench, connection, sync.file(names, rows), sync.onStage));
/** A connection whose seller has sent their staged file, with changes that wait for it. */
async function ready(bench: Bench, changes: readonly Change[] = [{}, {}, {}], rows?: readonly Cells[]) {
  const connection = (made += 1);
  await sync.connect(bench, connection);
  await sends(bench, connection, rows);
  const listings = await wants(bench, connection, changes);
  return { connection, listings };
}

const lease = 1_800_000;
type Panel = Readonly<{
  actions: readonly string[];
  run: Readonly<{
    runId: string;
    sequence: number;
    members: readonly Readonly<{ listingId: string; memberKind: string; refusalReason: string | null }>[];
  }>;
}>;
/** Both sides make the same run, but for how much is left of its lease. */
async function composes(
  bench: Bench,
  name: string,
  connection: number,
  {
    door = "front",
    leaseMs = lease,
    actions = ["download"],
  }: Readonly<{ door?: Door; leaseMs?: number; actions?: readonly string[] }> = {},
) {
  const told = ({ text }: Answers[Side]) =>
    text.replace(/"leaseCountdownMs":(\d+)/u, (_, left: string) => {
      const isRight = Number(left) <= leaseMs && Number(left) > leaseMs - 20_000;
      return `"leaseCountdownMs":"${isRight ? "right" : left}"`;
    });
  const answers = await bench.compare.same(`${name}, ${door}`, 200, ask(bench, connection), { door, told });
  const { native } = answers;
  expected(bench, name, native, () => native.json<Panel>().actions, actions);
  const runOf = (side: Side) => {
    const { status } = answers[side];
    return { connection, runId: status === 200 ? answers[side].json<Panel>().run.runId : "none" };
  };
  const members = native.status === 200 ? native.json<Panel>().run.members : [];
  return { runOf, members };
}
type Made = Awaited<ReturnType<typeof composes>>;
/** What became of each listing of a run. Both sides tell them in one order, in which many are as old as each other. */
const became = ({ members }: Made, listings: readonly number[]) =>
  members
    .map(({ listingId, memberKind, refusalReason }) => {
      const at = listings.findIndex((n) => listing(n) === listingId);
      return [at, refusalReason ?? memberKind] as const;
    })
    .sort(([one], [other]) => one - other);
function is(bench: Bench, name: string, found: unknown, right: unknown) {
  const [one, other] = [JSON.stringify(found), JSON.stringify(right)];
  bench.compare.note(name, one === other ? null : `is ${one}, not ${other}`);
}
async function alike(bench: Bench, when: string) {
  await runsAlike(bench, when);
  await bench.compare.rows(
    `channel_connection_health, ${when}`,
    (side: Side) => bench.databases.on(side, context),
    "SELECT to_jsonb(row)::text AS row FROM channel_connection_health row ORDER BY connection_id",
  );
}

const inFile = (at: number, change: Cells): Cells => ({ "TCGplayer Id": `${1_001 + at}`, ...change });
/** Every change is in the run with what its row becomes, or with why no row can take it. */
export async function runs(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
  const cases: readonly (readonly [right: string, change: Change, row?: Cells])[] = [
    ["composed", {}],
    ["composed", { quantity: 0, price: 0 }],
    ["composed", { quantity: 3, price: 123_456_789 }],
    ["composed", { price: 150, quantity: 2 }],
    ["already-satisfied", { quantity: 3, price: 150 }],
    ["composed", { over: usd(7) }],
    ["already-satisfied", { over: usd(150) }, { "Total Quantity": "0" }],
    ["price-unresolvable", { over: null }],
    ["currency-not-usd", { over: { amountMinor: 7, currency: "EUR" } }],
    ["provider-product-reference-unlinked", { linked: null }],
    ["provider-reference-wrong-family", { linked: "ebay:110000000000" }],
    ["provider-reference-wrong-family", { linked: `${linkTo(1_001)} ` }],
    ["staged-basis-row-absent", { card: 9_999 }],
    ["staged-basis-row-absent", { linked: linkTo(1_001, "Damaged") }],
    ["staged-basis-row-absent", { linked: linkTo(1_001, "") }],
    ["staged-pending-delta-unknown", {}, { "Add to Quantity": "-1" }],
    ["price-unresolvable", {}, { "TCG Marketplace Price": "" }],
    ["price-unresolvable", {}, { "TCG Marketplace Price": "0.101" }],
    ["price-not-cents-exact", { price: 1.5 }],
    ["price-not-cents-exact", { price: -1 }],
    ["currency-not-usd", { currency: "EUR" }],
    ["composed", { linked: linkTo(1_022, "") }, { Condition: "" }],
    ["composed", { linked: linkTo(1_023, "Près \u{1f409}") }, { Condition: "Près \u{1f409}" }],
  ];
  const rows = cases.map(([, , row], at) => inFile(at, row ?? {}));
  const right = cases.map(([right], at) => [at, right]);
  for (const door of doors) {
    const { connection, listings } = await ready(
      bench,
      cases.map(([, change]) => change),
      rows,
    );
    const before = await stored(bench);
    const run = await composes(bench, "a run of everything", connection, { door });
    is(bench, "a run of everything", became(run, listings), right);
    is(bench, "the events of a run", (await stored(bench)) - before, 1);
    for (const again of doors)
      await compare.same("a second run beside it", 409, ask(bench, connection), { door: again });
  }
  // A file of numbers alone has no conditions, and its listings are linked without one.
  const bare = (made += 1);
  await sync.connect(bench, bare);
  await sends(bench, bare, usualFile, sync.bare);
  const plain = await wants(bench, bare, [{ linked: linkTo(1_001, "") }, {}]);
  is(bench, "a file without conditions", became(await composes(bench, "a file without conditions", bare), plain), [
    [0, "composed"],
    [1, "staged-basis-row-absent"],
  ]);
  await alike(bench, "after every run");

  // Which of them a run takes: the oldest of each listing that is due, or waits for the seller alone.
  const far = { next_attempt_at: ago(-day) };
  const waiting: readonly (readonly [isTaken: boolean, change: Change])[] = [
    [true, {}],
    [false, { own: far }],
    [true, { own: { ...far, staged_hold_count: 1, last_rejection_code: "staged-session" } }],
    [true, { own: { ...far, last_rejection_code: "staged-raise-held" } }],
    [false, { own: { ...far, last_rejection_code: "staged-raise-recheck" } }],
    [true, { own: { last_rejection_code: "staged-raise-recheck" } }],
    [true, { own: { attempt_count: 2, claim_generation: 2, first_claimed_at: ago(day), revision: 7 } }],
    [true, { own: { operation_kind: "publish" } }],
    [false, {}],
    [false, {}],
  ];
  for (const door of doors) {
    const { connection, listings } = await ready(
      bench,
      waiting.map(([, change]) => ({ card: 1_001, ...change })),
    );
    const [blocked, busy] = listings.slice(-2);
    await everywhere(
      bench,
      `UPDATE channel_outbound_lanes SET blocked_operation_id = 'cop', blocked_reason = 'outcome-unknown',
          blocked_at = $2::timestamptz WHERE channel_listing_id = $1`,
      [onChannel(blocked!), ago(day)],
    );
    // One is on its way already, and a later one waits.
    await everywhere(
      bench,
      `INSERT INTO channel_outbound_operations SELECT (jsonb_populate_record(waits, jsonb_build_object(
          'operation_id', waits.operation_id || '-sent', 'source_event_id', waits.source_event_id || '-sent',
          'status', 'in-flight', 'attempt_id', 'coa', 'claimant_kind', 'connector', 'claim_owner_id', 'cxn',
          'reservation_id', 'cor', 'claimed_until', $2::text))).*
        FROM channel_outbound_operations waits WHERE channel_listing_id = $1`,
      [onChannel(busy!), ago(-day)],
    );
    const run = await composes(bench, "a run of what is due", connection, { door });
    const taken = waiting.flatMap(([isTaken], at) => (isTaken ? [[at, "composed"]] : []));
    is(bench, "a run of what is due", became(run, listings), taken);

    // Of a listing that has two, the first one alone. At the same moment that is its own. The repair here asks for
    // what the file says already.
    const twice = await ready(bench, [{}, {}, {}, { own: far }]);
    for (const [at, [, after]] of besides.entries())
      await repaired(bench, twice.listings[at]!, 3, after, { price: 150 });
    // The first change of the last one is not due, and the second does not go before it.
    await repaired(bench, twice.listings[3]!, 3, 100, { change: { next_attempt_at: ago(minute) } });
    const one = await composes(bench, "a run of one of two changes", twice.connection, { door });
    is(bench, "a run of one of two changes", became(one, twice.listings), [
      [0, "already-satisfied"],
      [1, "composed"],
      [2, "composed"],
    ]);
  }
  await alike(bench, "after what was due");
}

const imports = "channels.tcgplayer-staged-import";
const leases = "channels.tcgplayer-manual-claim-lease";
const kill = "channels.outbound-kill-switch";
/** For longer than the TypeScript API keeps a policy it has read. */
const forgotten = () => new Promise((resolve) => setTimeout(resolve, 1_100));

const summary = { fileName: "import.csv", dateImportedText: "12/30/2026 10:01 AM", numberOfProducts: 1 } as const;
/** One host makes a run, and either goes on with it to its end. The next needs a newer file. */
export async function ways(bench: Bench) {
  await sync.seeded(bench);
  const { compare, at } = bench;
  type Body = Row | ((side: Side) => Row);
  const goesOn = async (name: string, { runOf }: Made, path: string, revision: number, door: Door, body?: Body) => {
    const query = body ? "" : `?expectedRevision=${revision}`;
    const asked = (side: Side) => {
      const { connection, runId } = runOf(side);
      const told = typeof body === "function" ? body(side) : body;
      return at(sync.path(connection, `runs/${runId}/${path}${query}`), "owner", { method: "POST", body: told });
    };
    await compare.same(`${name}, ${path}, ${door}`, 200, asked, { door, counts: paused.counts });
    await align(bench);
    await paused.settle(bench);
  };
  const onSale = async (listings: readonly number[]) => {
    for (const n of listings) await paused.onSale(bench, n, 3);
  };
  for (const [here, there] of [doors, ["back", "front"]] as const) {
    const name = "a run from one host to the other";
    const { connection, listings } = await ready(bench, [{}, { quantity: 3, price: 150 }, { linked: null }]);
    await onSale(listings);
    const run = await composes(bench, name, connection, { door: here });
    is(bench, name, became(run, listings), [
      [0, "composed"],
      [1, "already-satisfied"],
      [2, "provider-product-reference-unlinked"],
    ]);
    await goesOn(name, run, "download", 0, there);
    const uploadAttemptedAt = new Date().toISOString();
    const attempt = { expectedRevision: 1, uploadAttemptedAt, fileName: summary.fileName };
    await goesOn(name, run, "upload-attempt", 1, here, attempt);
    const imported: Readonly<Record<string, string>>[] = [
      { "Total Quantity": "5", "TCG Marketplace Price": "10.05" },
      {},
      {},
    ];
    const seen = idsOf(await sends(bench, connection, imported));
    const recordedAt = new Date().toISOString();
    await goesOn(name, run, "verify", 2, there, (side) => ({
      expectedRevision: 2,
      verificationSnapshotId: seen[side],
      importSummary: { ...summary, recordedAt },
    }));
    const applied = "SELECT count(*) FROM channel_sync_runs WHERE connection_id = $1 AND state = 'applied'";
    is(bench, "the runs that are applied", await count(bench, applied, [named(connection)]), 1);
    // What the seller has changed since is in no file yet.
    const more = await wants(bench, connection, [{ card: 1_002 }]);
    for (const door of doors)
      await compare.same("a run by the file of the last", 409, ask(bench, connection), { door });
    await sends(bench, connection);
    const next = await composes(bench, "a run by the next file", connection, {
      door: there,
      // The listings of the run that is applied are put back by the worker, or when the seller asks for them.
      actions: ["download", "resume-listings"],
    });
    is(bench, "a run by the next file", became(next, more), [[0, "composed"]]);
  }
  const gives = await ready(bench, [{}, {}]);
  await onSale(gives.listings);
  const first = await composes(bench, "a run that is given back", gives.connection);
  await goesOn("a run that is given back", first, "download", 0, "front");
  await goesOn("a run that is given back", first, "release", 1, "back");
  // Its changes wait again, and the next run is the second of the connection.
  const second = await composes(bench, "the next run", gives.connection, { door: "back" });
  is(bench, "the next run", became(second, gives.listings), [
    [0, "composed"],
    [1, "composed"],
  ]);
  const sequence = await count(bench, "SELECT max(sequence) AS count FROM channel_sync_runs WHERE connection_id = $1", [
    named(gives.connection),
  ]);
  is(bench, "the number of the next run", sequence, 2);

  // How many changes a run takes, and for how long the seller has it.
  await inForce(bench, imports, { maxRowsPerBatch: 2 });
  await inForce(bench, leases, { leaseMs: 300_000 });
  await forgotten();
  for (const door of doors) {
    // The last of them has waited longest.
    const waited = [1, 2, 3].map((days) => ({ own: { enqueued_at: ago(days * day) } }));
    const { connection, listings } = await ready(bench, waited);
    const run = await composes(bench, "a run by policy", connection, { door, leaseMs: 300_000 });
    is(bench, "a run by policy", became(run, listings), [
      [1, "composed"],
      [2, "composed"],
    ]);
  }
  await withdrawn(bench, leases);
  await withdrawn(bench, imports);
  await forgotten();
  await alike(bench, "after every way");
}

/** No run is made, and nothing is taken for one. */
export async function refusals(bench: Bench) {
  await sync.seeded(bench);
  const { compare, fixture, databases } = bench;
  const fine = await ready(bench);
  const nothing = await ready(bench, []);
  const empty = (made += 1);
  await sync.connect(bench, empty);
  await wants(bench, empty, [{}]);
  const live = (made += 1);
  await sync.connect(bench, live);
  await compare.same("a live file", 200, sync.upload(bench, live, sync.file(sync.live, usualFile)));
  await wants(bench, live, [{}]);
  const partial = await ready(bench);
  const pinless = await ready(bench);
  const again = await ready(bench);
  const strays = [
    ["DELETE FROM channel_inventory_snapshot_rows WHERE row_number = 2 AND connection_id = $1", partial],
    ["DELETE FROM channel_export_schema_pins WHERE connection_id = $1", pinless],
  ] as const;
  for (const [sql, { connection }] of strays) await everywhere(bench, sql, [named(connection)]);
  // The file of the last run, and none since.
  for (const side of sides) {
    const db = databases.on(side, context);
    const { rows } = await db.query<{ id: string }>(
      "SELECT snapshot_id AS id FROM channel_inventory_snapshots WHERE connection_id = $1",
      [named(again.connection)],
    );
    await insert(db, "channel_sync_runs", {
      run_id: id("csr", 8_001),
      revision: 3,
      sequence: 1,
      connection_id: named(again.connection),
      provider_key: "tcgplayer",
      reservation_id: "res-stale",
      claimant_kind: "manual",
      claimant_id: id("usr", 1),
      lease_expires_at: sync.lease,
      manual_claim_lease_policy_snapshot: { value: { leaseMs: lease }, source: "fallback", documentId: null },
      state: "applied",
      basis_kind: "snapshot",
      basis_snapshot_id: "snapshot-1",
      basis_snapshot_generation: 1,
      verification_snapshot_id: rows[0]!.id,
      verification_snapshot_generation: 1,
      csv_header: ["TCGplayer Id"],
      member_count: 1,
      member_digest: print("none"),
      created_at: ago(day),
      updated_at: ago(day),
      last_stream_version: 4,
    });
  }
  const before = await stored(bench);
  type Refusal = Readonly<{ error: Readonly<{ code: string }> }>;
  for (const [name, status, code, asked] of [
    ["something said", 400, "invalid-input", ask(bench, fine.connection, "{}")],
    ["space", 400, "invalid-input", ask(bench, fine.connection, " ")],
    ["no change", 400, "invalid-action", ask(bench, nothing.connection)],
    ["no file", 409, "staged-basis-unavailable", ask(bench, empty)],
    ["a live file alone", 409, "staged-basis-unavailable", ask(bench, live)],
    ["a file that lost a row", 409, "staged-basis-unavailable", ask(bench, partial.connection)],
    ["a file that looks like nothing", 409, "staged-basis-unavailable", ask(bench, pinless.connection)],
    ["the file of the last run", 409, "staged-basis-stale", ask(bench, again.connection)],
    ["a connection that is paused", 400, null, ask(bench, connections.resting)],
    ["a connection that ended", 400, null, ask(bench, connections.gone)],
    ["a connection to another channel", 400, null, ask(bench, connections.elsewhere)],
    ["somebody else's connection", 404, null, ask(bench, connections.ofStranger)],
    ["no connection", 404, null, ask(bench, "nobody")],
    ["something said for no connection", 400, "invalid-input", ask(bench, "nobody", "{}")],
  ] as const)
    for (const door of doors) {
      const { native } = await compare.same(`a run with ${name}, ${door}`, status, asked, { door });
      if (code) is(bench, `a run with ${name}`, native.json<Refusal>().error.code, code);
    }
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const isIn = (may as readonly string[] | null)?.includes("channels.manage");
    const asked = ask(bench, "nobody", undefined, name as CallerName);
    await compare.same(`a run by ${name}`, may === null ? 401 : isIn ? 404 : 403, asked);
  }

  // The connection's changes are held: by an operator, by one nobody can read, and while the seller switches over.
  const holds = async (name: string, value: unknown) => {
    await inForce(bench, kill, value);
    await forgotten();
    for (const door of doors)
      await compare.same(`a run while ${name}, ${door}`, 400, ask(bench, fine.connection), { door });
    await withdrawn(bench, kill);
    await forgotten();
  };
  await holds("its connection is held", { heldConnectionIds: [named(fine.connection)], heldProviderKeys: [] });
  await holds("its channel is held", { heldConnectionIds: [], heldProviderKeys: ["tcgplayer"] });
  await holds("nobody knows whether it is held", { heldConnectionIds: "all" });
  const baselines = "inventory_switch_cutover_baselines";
  for (const side of sides)
    await insert(databases.on(side, "inventory"), baselines, {
      account_id: accounts.owner,
      baseline_id: "7d1c1c1e-6f2b-4a3e-9a55-000000000001",
      run_id: "7d1c1c1e-6f2b-4a3e-9a55-000000000002",
      source: "tcgplayer",
      digest: print("baseline"),
      status: "awaiting-shadow",
      old_writer_stopped_at: ago(day),
    });
  for (const door of doors)
    await compare.same(`a run while the seller switches over, ${door}`, 400, ask(bench, fine.connection), { door });
  for (const side of sides)
    await databases.on(side, "inventory").query(`DELETE FROM ${baselines} WHERE account_id = $1`, [accounts.owner]);
  for (const [key, value] of [
    [leases, { leaseMs: 1 }],
    [leases, { leaseMs: 300_000, more: 1 }],
    [imports, { maxRowsPerBatch: 0 }],
    [imports, []],
  ] as const) {
    await inForce(bench, key, value);
    await forgotten();
    await failsAlike(bench, "a run by a policy nobody can read", ask(bench, fine.connection));
    await withdrawn(bench, key);
    await forgotten();
  }
  is(bench, "the events of what was refused", (await stored(bench)) - before, 0);
  const taken = "SELECT count(*) FROM channel_outbound_operations WHERE connection_id = $1 AND status <> 'pending'";
  for (const { connection } of [fine, partial, pinless, again])
    is(bench, "what was taken for no run", await count(bench, taken, [named(connection)]), 0);
  await alike(bench, "after what was refused");
  // All of it can be had once nothing is in the way.
  await composes(bench, "a run after all", fine.connection);
  await align(bench);
}

/** Others hold what a run needs, the host dies, and it has one connection. */
export async function failures(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const row = (connection: number) => (client: PgPoolClient) =>
    client.query("SELECT FROM channel_connections WHERE connection_id = $1 FOR UPDATE", [named(connection)]);
  const waits = await ready(bench);
  await held.blocking(
    bench,
    row(waits.connection),
    async (release) => {
      const answered = composes(bench, "a run that waits", waits.connection);
      await held.waiting(bench, context);
      await release();
      await answered;
    },
    context,
  );
  // A change that somebody else looks at is left for the next run.
  const skips = await ready(bench);
  await held.blocking(
    bench,
    (client) =>
      client.query("SELECT FROM channel_outbound_operations WHERE channel_listing_id = $1 FOR UPDATE", [
        onChannel(skips.listings[1]!),
      ]),
    async (release) => {
      const run = await composes(bench, "a run beside somebody", skips.connection);
      is(bench, "a run beside somebody", became(run, skips.listings), [
        [0, "composed"],
        [2, "composed"],
      ]);
      await release();
    },
    context,
  );
  await alike(bench, "after what waited");

  const operations = "channel_outbound_operations";
  const claim = { table: operations, on: `BEFORE UPDATE ON ${operations}`, when: "NEW.status = 'in-flight'" };
  const composed = deaths("channels.tcgplayer-sync-run.composed");
  for (const death of [["a change that is taken", claim, false] as const, ...composed]) {
    const { connection } = await ready(bench);
    await dies(bench, death, ask(bench, connection), 500);
    await alike(bench, `after a death at ${death[0]}`);
    if (death[2]) await compare.same("a run after its commit", 409, ask(bench, connection));
    else await composes(bench, `a run after a death at ${death[0]}`, connection);
    await align(bench);
  }
  await leaves(bench, composed[0][1], ask(bench, (await ready(bench)).connection), 1);
  await align(bench);

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await composes(bench, "a run with one connection", (await ready(bench)).connection);
  await compare.same("no run with one connection", 400, ask(bench, (await ready(bench, [])).connection));
  await bench.restart();
  await alike(bench, "after every death at a run");
}

/** One of many makes the run. */
export async function races(bench: Bench) {
  await sync.seeded(bench);
  for (let round = 0; round < 3; round += 1) {
    const { connection } = await ready(bench);
    const answers = await crowd(
      bench,
      "many runs at once",
      [200, 409],
      times(() => ask(bench, connection)),
      (done) => done,
    );
    is(bench, "many runs at once", answers.filter(({ status }) => status === 200).length, 1);
    const taken = "SELECT count(*) FROM channel_outbound_operations WHERE connection_id = $1 AND status = 'in-flight'";
    is(bench, "what many took", await count(bench, taken, [named(connection)]), 3);
  }
}
