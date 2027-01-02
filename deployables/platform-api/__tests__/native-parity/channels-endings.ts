import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { id, insert, type CallerName } from "./callers";
import { desired, later, wanted } from "./channels-answers";
import { fact, link, operation } from "./channels-listings";
import * as sync from "./channels-manual";
import { connections, listing, named, onChannel, words, type Row } from "./channels-words";
import { align, context, count, dies, doors, everywhere, stored } from "./channels-writes";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, minute } from "./times";
import { deaths, times } from "./writes";

const { composed, met, refused, lease } = sync;

/** What a run's member is of beyond its row there: what its change waits for, and what somebody wants since. */
export type Special = Readonly<{ kind: Row; sent?: Row; next?: "waits" | "is known" }>;
export const usual: readonly Special[] = [composed, met, refused].map((kind) => ({ kind }));

let last = 3_000;
const next = () => (last += 1);
type Wish = Readonly<{ change?: Row; linked?: Row; next?: Special["next"] }>;
/** Somebody wants something else of a listing on the channel, on both sides, and the change for it is there. */
export async function wished(bench: Bench, connection: number, n: number, { change, linked, next }: Wish = {}) {
  const wishes = [wanted(n), ...(next ? [later(n)] : [])];
  const events = wishes.map((hash, version) => {
    const payload = { ...desired(connection, n, hash), desiredStateSequence: version + 1 };
    return ["channels.channel-listing.desired-state-changed", payload] as const;
  });
  const plain = operation(n, {
    connection_id: named(connection),
    source_desired_state_sequence: 1,
    source_stream_id: `channels.channel-listing-${onChannel(n)}`,
    source_stream_version: 1,
    source_desired_state_hash: wanted(n),
    payload: desired(connection, n, wanted(n)),
  });
  const own = { ...plain, ...change };
  const waiting = {
    ...plain,
    operation_id: `${own.operation_id}-next`,
    source_desired_state_sequence: 2,
    source_stream_version: 2,
    source_desired_state_hash: later(n),
  };
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await sync.append(bench, side, plain.source_stream_id, events);
    const { rows } = await db.query<{ event_id: string; global_position: string }>(
      "SELECT event_id, global_position FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version",
      [plain.source_stream_id],
    );
    const [first, second] = rows.map((row) => ({
      source_event_id: row.event_id,
      source_global_position: row.global_position,
    }));
    await insert(db, "channel_outbound_operations", { ...own, ...first });
    await insert(db, "channel_outbound_lanes", {
      connection_id: named(connection),
      channel_listing_id: onChannel(n),
    });
    if (next === "waits") await insert(db, "channel_outbound_operations", { ...waiting, ...second });
    await insert(
      db,
      "channels_channel_listing_links",
      link(n, {
        connection_id: named(connection),
        last_desired_listing_revision: 1,
        last_desired_state_sequence: wishes.length,
        last_desired_state_hash: wishes.at(-1),
        last_desired_intent: "update",
        last_desired_payload: events.at(-1)![1],
        last_stream_version: wishes.length,
        ...linked,
      }),
    );
    await insert(db, "channels_listing_publication_facts", fact(n));
  }
}
/** When a repair has waited, against a listing's own change. */
export const besides = [
  ["before", -100],
  ["with", 0],
  ["after", 100],
] as const;
/** A repair of this quantity waits beside the listing's own change, longer or shorter by this much. */
export const repaired = (
  bench: Bench,
  n: number,
  quantity: number,
  after: number,
  { price, change = {} }: Readonly<{ price?: number; change?: Row }> = {},
) =>
  everywhere(
    bench,
    `INSERT INTO channel_outbound_operations
      SELECT (jsonb_populate_record(own, jsonb_build_object('operation_id', 'a-' || own.operation_id,
        'operation_origin', 'reconciliation-repair', 'enqueued_at', own.enqueued_at + $2::integer * interval '1 ms',
        'payload', jsonb_set(jsonb_set(own.payload, '{draft,quantity}', to_jsonb($3::integer)),
          '{draft,price,amountMinor}', COALESCE(to_jsonb($4::integer), own.payload #> '{draft,price,amountMinor}')))
        || $5::jsonb)).*
      FROM channel_outbound_operations own WHERE own.channel_listing_id = $1`,
    [onChannel(n), after, quantity, price ?? null, JSON.stringify(change)],
  );
/** A run of changes that are on their way to TCGplayer, whose file the seller has downloaded. */
export async function begun(bench: Bench, special: readonly Special[] = usual, change: Row = {}, versions = 2) {
  const listings = special.map(next);
  const of = await sync.run(
    bench,
    { basis_snapshot_generation: 1, ...change },
    versions,
    special.map(({ kind }, at) => ({
      ...kind,
      channelListingId: onChannel(listings[at]!),
      listingId: listing(listings[at]!),
      desiredStateSequence: 1,
      listingRevision: 1,
    })),
  );
  const { connection } = of;
  for (const [at, member] of of.members.entries()) {
    const { sent, next } = special[at]!;
    await wished(bench, connection, listings[at]!, {
      next,
      change: {
        operation_id: member.operationId,
        status: "in-flight",
        revision: 2,
        attempt_id: member.attemptId,
        claim_generation: 1,
        claimant_kind: "manual",
        claim_owner_id: id("usr", 1),
        reservation_id: of.reservationId,
        claimed_until: lease,
        first_claimed_at: ago(minute),
        attempt_count: 1,
        ...sent,
      },
    });
  }
  await align(bench);
  return { ...of, listings };
}
type Begun = Readonly<{ runId: string; connection: number | string }>;

const tables = [
  ["channel_sync_runs", "run_id"],
  ["channel_sync_run_rows", "run_id, ordinal"],
  ["channel_outbound_operations", "operation_id"],
  ["channel_outbound_lanes", "connection_id, channel_listing_id"],
  ["channel_outbound_reservation_settlements", "settled_at, reservation_id"],
  ["channels_channel_listing_links", "connection_id, channel_listing_id"],
  ["channels_channel_publication_operations", "operation_id"],
] as const;
export async function alike({ compare, databases }: Bench, when: string) {
  for (const [table, key] of tables)
    await compare.rows(
      `${table}, ${when}`,
      (side: Side) => databases.on(side, context),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}

type End = "release" | "validation-cancelled";
const ends = { release: "abandoned", "validation-cancelled": "validation-rejected" } as const;
export const give = (
  { at }: Bench,
  { runId, connection }: Begun,
  how: End,
  revision: number | string | null = 1,
  body?: string,
  caller: CallerName = "owner",
) => {
  const query = revision === null ? "" : `?expectedRevision=${revision}`;
  return at(sync.path(connection, `runs/${runId}/${how}${query}`), caller, { method: "POST", body });
};

type Run = Readonly<{ state: string; revision: number }>;
/** The run has ended so, by this many events: its own, and one of each member the listing's link is told of. */
async function endsAs(
  bench: Bench,
  name: string,
  ask: Ask | ((side: Side) => Ask),
  right: readonly [state: string, revision: number, events: number],
  door: Door = "front",
) {
  const before = await stored(bench);
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, ask, { door });
  const told = () => {
    const { state, revision } = native.json<Run>();
    return [state, revision];
  };
  const [state, revision, events] = right;
  expected(bench, name, native, told, [state, revision]);
  const more = (await stored(bench)) - before;
  bench.compare.note(name, more === events ? null : `is ${more} events, not ${events}`);
}

/** Another card beside the one that every run changes. */
const another = (n: number, change: Row = {}) => ({
  ...composed,
  externalKey: `product:${n}`,
  csvRow: { ...composed.csvRow, "TCGplayer Id": `${n}` },
  ...change,
});

/** A run nothing was imported of, and one whose file TCGplayer did not take. */
export async function endings(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const code = (last_rejection_code: string) => ({ last_rejection_code });
  const many: readonly Special[] = [
    { kind: composed, sent: code("staged-session") },
    { kind: another(1_002), sent: code("staged-raise-recheck") },
    { kind: another(1_003), sent: { ...code("rate-limited"), staged_hold_count: 2 } },
    { kind: another(1_004), next: "waits" },
    { kind: another(1_005), next: "is known" },
    { kind: { ...met, externalKey: "product:1006" }, next: "waits" },
    { kind: { ...met, externalKey: "product:1007", conditionText: null } },
    { kind: refused, next: "waits" },
  ];
  for (const [n, [name, how, special, events]] of (
    [
      ["a run that is released", "release", usual, 3],
      ["a run whose file was refused", "validation-cancelled", usual, 4],
      // What did not come through is not told of a listing somebody wants something else of since.
      ["a run of many that is released", "release", many, 3],
      ["a run of many whose file was refused", "validation-cancelled", many, 6],
      ["a run of nothing that was to change", "release", usual.slice(1), 3],
    ] as const satisfies readonly (readonly [string, End, readonly Special[], number])[]
  ).entries()) {
    const [here, there] = n % 2 ? (["back", "front"] as const) : doors;
    const of = await begun(bench, special);
    await endsAs(bench, name, give(bench, of, how), [ends[how], 2, events], here);
    for (const door of [there, here])
      for (const again of ["release", "validation-cancelled"] as const)
        await compare.same(`${name}, then ${again}, ${door}`, 400, give(bench, of, again), { door });
    await align(bench);
    await alike(bench, name);
  }
  // A text is read without the mark that may stand at its start.
  const marked = give(bench, await begun(bench), "release", "01", "\ufeff");
  await endsAs(bench, "a release with a mark alone", marked, ["abandoned", 2, 3]);
  await align(bench);
}

const summary = {
  fileName: "import.csv",
  dateImportedText: "12/1/2026 10:01 AM",
  numberOfProducts: 1,
  recordedAt: "2026-12-01T10:05:00Z",
} as const;
type Shown = Readonly<Record<Side, string>>;
/** What each side calls the snapshot that a file became. */
export const idsOf = ({ typescript, native }: Answers): Shown => {
  const of = (answer: Answers[Side]) =>
    answer.json<Readonly<{ outcome?: Readonly<{ snapshotId?: string }> }>>().outcome?.snapshotId ?? "none";
  return { typescript: of(typescript), native: of(native) };
};
/** What the seller has at TCGplayer now, which both sides keep under a name of their own. */
async function shown(bench: Bench, connection: number | string, text: string, list = "staged") {
  const sent = sync.upload(bench, connection, text, { surface: `?surface=${list}` });
  return idsOf(await bench.compare.same("what a seller has after an import", 200, sent));
}
const verify =
  ({ at }: Bench, { runId, connection }: Begun, seen: Shown | string, change: Row = {}, said: Row = {}) =>
  (side: Side) =>
    at(sync.path(connection, `runs/${runId}/verify`), "owner", {
      method: "POST",
      body: {
        expectedRevision: 2,
        verificationSnapshotId: typeof seen === "string" ? seen : seen[side],
        importSummary: { ...summary, ...said },
        ...change,
      },
    });
/** The card a run changed, as it was left. */
const done = { "TCGplayer Id": "1001", "Total Quantity": "4", "TCG Marketplace Price": "1.75" } as const;
/** A run whose file the seller has uploaded. */
async function uploaded(bench: Bench, special: readonly Special[] = usual, change: Row = {}) {
  const of = await begun(bench, special, change);
  await bench.compare.same("an upload of a run", 200, sync.attempt(bench, of));
  await align(bench);
  return of;
}
/** One with what the seller has after it, in the second file they send. */
async function imported(bench: Bench, rows: readonly Row[], names = sync.staged as readonly string[], change?: Row) {
  const of = await uploaded(bench, usual, change);
  const text = sync.file(names, rows as readonly Readonly<Record<string, string>>[]);
  await shown(bench, of.connection, sync.file(names, [{}]));
  return { of, seen: await shown(bench, of.connection, text) };
}

/** The seller shows what TCGplayer has after the import, and the run says whether all of it is there. */
export async function proofs(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const others = [{ "TCGplayer Id": "7" }, { "TCGplayer Id": "1001", Condition: "Lightly Played" }];
  for (const [n, [name, rows, isApplied, said, change]] of (
    [
      ["an import", [done], true],
      ["an import among others", [...others, done], true],
      ["a number that is written another way", [done], true, { numberOfProducts: 1.0 }],
      ["words TCGplayer has for it", [done], true, { dateImportedText: `${words}\u2028` }],
      ["another quantity", [{ ...done, "Total Quantity": "3" }], false],
      ["another price", [{ ...done, "TCG Marketplace Price": "1.76" }], false],
      ["no price", [{ ...done, "TCG Marketplace Price": "" }], false],
      ["another condition", [{ ...done, Condition: "Lightly Played" }], false],
      ["another card", [{ ...done, "TCGplayer Id": "1002" }], false],
      ["another number of products", [done], false, { numberOfProducts: 0 }],
      ["another file", [done], false, { fileName: "import (1).csv" }],
      ["what the seller had before", [done], false, {}, { basis_snapshot_generation: 2 }],
      ["a verification at the end", [done], true, { numberOfProducts: 1 }],
    ] as const satisfies readonly (readonly [string, readonly Row[], boolean, Row?, Row?])[]
  ).entries()) {
    const [here, there] = n % 2 ? (["back", "front"] as const) : doors;
    const { of, seen } = await imported(bench, rows, sync.staged, change);
    const ask = verify(bench, of, seen, {}, said);
    await endsAs(bench, name, ask, [isApplied ? "applied" : "application-unknown", 3, 4], here);
    for (const door of [there, here]) await compare.same(`${name}, again, ${door}`, 400, ask, { door });
    await align(bench);
  }
  await alike(bench, "after every import");

  // A listing whose file names no condition, a higher quantity that still waits, and what somebody wants since.
  const bare = { ...composed, conditionText: null };
  const raise = { sent_claim_generation: 1, sent_payload: { draft: { quantity: 2, price: { amountMinor: 175 } } } };
  for (const [name, isApplied, special, names] of [
    ["an import without conditions", true, { kind: bare }, sync.bare],
    ["a higher quantity that waits", true, { kind: composed, sent: raise }, sync.staged],
    ["one that waited before", true, { kind: composed, sent: { ...raise, sent_claim_generation: 0 } }, sync.staged],
    ["one that is replaced", true, { kind: composed, sent: raise, next: "waits" }, sync.staged],
    ["one that did not come through", false, { kind: composed, sent: raise }, sync.staged],
    ["a change with a later one", true, { kind: composed, next: "waits" }, sync.staged],
    ["a change with a later one that is lost", false, { kind: composed, next: "waits" }, sync.staged],
    ["a change with a later wish", true, { kind: composed, next: "is known" }, sync.staged],
  ] as const) {
    const of = await uploaded(bench, [special]);
    const text = sync.file(names, [isApplied ? done : {}]);
    await shown(bench, of.connection, sync.file(names, [{}]));
    const ask = verify(bench, of, await shown(bench, of.connection, text));
    const state = isApplied ? "applied" : "application-unknown";
    const before = await stored(bench);
    const { native } = await compare.same(name, 200, ask);
    expected(bench, name, native, () => native.json<Run>().state, state);
    const more = (await stored(bench)) - before;
    // A link that hears of an older state may be told at once what is wanted now.
    compare.note(name, more >= 1 && more <= 3 ? null : `is ${more} events`);
    await align(bench);
  }
  await alike(bench, "after what still waits");
}

/** Nothing is stored, and both say the same of it. */
export async function refusals(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const claimed = await begun(bench);
  const { of, seen } = await imported(bench, [done]);
  const live = await shown(bench, of.connection, sync.file(sync.live, [done]), "live");
  const elsewhere = await shown(bench, claimed.connection, sync.file(sync.staged, [done]));
  const partial = await shown(bench, of.connection, sync.file(sync.staged, [done, {}]));
  for (const side of sides)
    await bench.databases
      .on(side, context)
      .query("DELETE FROM channel_inventory_snapshot_rows WHERE snapshot_id = $1 AND row_number = 2", [partial[side]]);
  await align(bench);
  const before = await stored(bench);
  for (const how of ["release", "validation-cancelled"] as const) {
    for (const [name, status, ask] of [
      ["another revision", 400, give(bench, claimed, how, 0)],
      ["no revision", 400, give(bench, claimed, how, null)],
      ["a revision that is empty", 400, give(bench, claimed, how, "")],
      ["a revision that is half", 400, give(bench, claimed, how, "1.0")],
      ["a revision that is none", 400, give(bench, claimed, how, "-1")],
      ["something more", 400, give(bench, claimed, how, 1, "{}")],
      ["a space", 400, give(bench, claimed, how, 1, " ")],
      ["an upload before it", 400, give(bench, of, how, 2)],
      ["another connection", 400, give(bench, { ...claimed, connection: of.connection }, how)],
      ["no run", 400, give(bench, { ...claimed, runId: id("csr", 9_999) }, how)],
      ["a connection that is paused", 400, give(bench, { ...claimed, connection: connections.resting }, how)],
      ["somebody else's connection", 404, give(bench, { ...claimed, connection: connections.ofStranger }, how)],
      ["no connection", 404, give(bench, { ...claimed, connection: "nobody" }, how)],
      ["something more for no connection", 400, give(bench, { ...claimed, connection: "nobody" }, how, 1, "{}")],
    ] as const)
      for (const door of doors) await compare.same(`${how} with ${name}, ${door}`, status, ask, { door });
  }
  for (const [name, status, ask] of [
    ["no file", 409, verify(bench, of, "none")],
    ["a live file", 409, verify(bench, of, live)],
    ["a file of another connection", 409, verify(bench, of, elsewhere)],
    ["a file that lost a row", 409, verify(bench, of, partial)],
    ["no name of a file", 400, verify(bench, of, "")],
    ["another revision", 400, verify(bench, of, seen, { expectedRevision: 1 })],
    ["a revision that is half", 400, verify(bench, of, seen, { expectedRevision: 1.5 })],
    ["no summary", 400, verify(bench, of, seen, { importSummary: null })],
    ["a summary that is a list", 400, verify(bench, of, seen, { importSummary: [] })],
    ["something more", 400, verify(bench, of, seen, { more: 1 })],
    ["more in the summary", 400, verify(bench, of, seen, {}, { more: 1 })],
    ["no file in the summary", 400, verify(bench, of, seen, {}, { fileName: "" })],
    ["a name that is long", 400, verify(bench, of, seen, {}, { fileName: "n".repeat(257) })],
    ["no date", 400, verify(bench, of, seen, {}, { dateImportedText: null })],
    ["half a product", 400, verify(bench, of, seen, {}, { numberOfProducts: 0.5 })],
    ["a number as a text", 400, verify(bench, of, seen, {}, { numberOfProducts: "1" })],
    ["too many products", 400, verify(bench, of, seen, {}, { numberOfProducts: 1_000_001 })],
    ["a time without a zone", 400, verify(bench, of, seen, {}, { recordedAt: "2026-12-01T10:05:00" })],
    ["a run nothing was uploaded of", 400, verify(bench, claimed, elsewhere, { expectedRevision: 1 })],
    ["no run", 400, verify(bench, { ...of, runId: id("csr", 9_999) }, seen)],
    ["somebody else's connection", 404, verify(bench, { ...of, connection: connections.ofStranger }, seen)],
    ["no connection", 404, verify(bench, { ...of, connection: "nobody" }, seen)],
    ["nothing for no connection", 400, verify(bench, { ...of, connection: "nobody" }, seen, { importSummary: 1 })],
  ] as const)
    for (const door of doors) await compare.same(`a verification with ${name}, ${door}`, status, ask, { door });
  // Whether this is a time is the TypeScript API's to say.
  const unsure = verify(bench, of, seen, {}, { recordedAt: "2026-13-01T10:00:00Z" });
  await compare.same("a verification at a time that is none", 400, unsure, { relayed: true });
  compare.note("runs that did not end", (await stored(bench)) === before ? null : "are stored");
  const spoken = verify(bench, of, seen, {}, { recordedAt: "Dec 1, 2026 10:05:00 GMT+00:00" });
  await compare.same("a verification at a time in words", 500, spoken, { relayed: true });
  await align(bench);
  await alike(bench, "after what was refused");
}

/** A reservation somebody ended already, and one that is not as its run says. */
export async function changed(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  for (const [name, sql] of [
    ["a change that another attempt took", "UPDATE channel_outbound_operations SET attempt_id = 'later'"],
    ["a change that nobody has any more", "DELETE FROM channel_outbound_operations"],
    ["a change of another claim", "UPDATE channel_outbound_operations SET claim_generation = 2"],
  ] as const)
    for (const how of ["release", "validation-cancelled"] as const) {
      const of = await begun(bench);
      const member = of.members[0]!.operationId;
      await everywhere(bench, `${sql} WHERE operation_id = $1`, [member]);
      const before = await stored(bench);
      await compare.same(`${how} of ${name}`, 500, give(bench, of, how));
      compare.note(`${how} of ${name}`, (await stored(bench)) === before ? null : "is stored");
      await align(bench);
    }
  await alike(bench, "after reservations that do not fit");
}

/** Somebody else has the run a moment, the host dies, and it has one connection. */
export async function failures(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const cases = [
    ["a release", async () => give(bench, await begun(bench), "release")],
    ["a refused file", async () => give(bench, await begun(bench), "validation-cancelled")],
    [
      "a verification",
      async () => {
        const { of, seen } = await imported(bench, [done]);
        return verify(bench, of, seen);
      },
    ],
  ] as const;
  const lock = (sql: string) => (client: PgPoolClient) => client.query(sql);
  for (const [name, of] of cases)
    for (const [what, sql] of [
      ["the run", "SELECT FROM channel_sync_runs FOR UPDATE"],
      ["the changes", "SELECT FROM channel_outbound_operations FOR UPDATE"],
    ] as const) {
      const ask = await of();
      await held.blocking(
        bench,
        lock(sql),
        async (release) => {
          const answered = compare.same(`${name} behind ${what}`, 200, ask);
          await held.waiting(bench, context);
          await release();
          await answered;
        },
        context,
      );
      await align(bench);
    }
  await alike(bench, "after what waited");

  const table = "channel_outbound_reservation_settlements";
  const receipt = { table, on: `BEFORE INSERT ON ${table}`, when: "true" };
  const told = deaths("channels.tcgplayer-sync-run.transitioned");
  const link = [
    "a listing that is told",
    deaths("channels.channel-listing.publication-recorded")[0][1],
    false,
  ] as const;
  for (const how of ["release", "validation-cancelled"] as const)
    for (const death of [...told, link, ["the receipt", receipt, false] as const]) {
      const [name, , isStored] = death;
      const ask = give(bench, await begun(bench), how);
      await dies(bench, death, ask, 500);
      await compare.same(`${how} after a death at ${name}`, isStored ? 400 : 200, ask);
      await align(bench);
    }
  await alike(bench, "after every death of a run's end");

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  for (const [name, of] of cases) await compare.same(`${name} with one connection`, 200, await of());
  await bench.restart();
  await align(bench);
  await alike(bench, "with one connection for a run's end");
}

/** Many at once, half of them at either host: one of them ends the run. */
export async function races(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  for (let round = 0; round < 3; round += 1) {
    const of = await begun(bench);
    const asks = times((n) => give(bench, of, n % 3 ? "release" : "validation-cancelled"));
    // Which of the two it is decides what the links are told.
    const before = await stored(bench);
    const answers = await Promise.all(
      asks.map((ask, n) => compare.alone("an end of many", "native", ask, doors[n % 2]!)),
    );
    const statuses = answers.map(({ status }) => status);
    compare.note(
      "the ends of a run",
      statuses.every((status) => [200, 400, 409, 500].includes(status)) ? null : `${statuses}`,
    );
    const more = (await stored(bench)) - before;
    compare.note("the ends of a run", more === 3 || more === 4 ? null : `are ${more} events`);
    const settled = await count(
      bench,
      "SELECT count(*) FROM channel_outbound_reservation_settlements WHERE reservation_id = $1",
      [of.reservationId],
    );
    const ended = await count(bench, "SELECT revision AS count FROM channel_sync_runs WHERE run_id = $1", [of.runId]);
    compare.note("the ends of a run", settled === 1 && ended === 2 ? null : `are ${settled} at ${ended}`);
  }
}
