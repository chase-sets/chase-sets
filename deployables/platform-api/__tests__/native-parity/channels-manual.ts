import { createHash } from "node:crypto";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { one } from "./channels-reads";
import { connections, failsAlike, listing, named, onChannel, print, words, type Row } from "./channels-words";
import { align, byOwner, context, count, crowd, dies, doors, leaves, stored } from "./channels-writes";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day } from "./times";
import { deaths, times } from "./writes";

/** Connections of these phases alone, by what is sent to each. */
const own = {
  live: 61,
  staged: 62,
  bare: 63,
  wide: 64,
  /** Its events say that it ended, and its page does not yet. */
  ended: 65,
  second: 66,
  crowded: 67,
} as const;

export const live = [
  "TCGplayer Id",
  "Product Line",
  "Set Name",
  "Product Name",
  "Title",
  "Number",
  "Rarity",
  "Condition",
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "Total Quantity",
  "Add to Quantity",
  "TCG Marketplace Price",
  "Photo URL",
] as const;
export const bare = ["TCGplayer Id", "Total Quantity", "Add to Quantity", "TCG Marketplace Price"] as const;
export const staged = [...bare, "Condition", words, ""] as const;
type Told = Readonly<Record<string, string>>;

const quoted = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
export const file = (names: readonly string[], rows: readonly Told[], end = "\n") => {
  const lines = rows.map((told, n) => {
    const row: Told = {
      "TCGplayer Id": `${1_001 + n}`,
      "Product Name": "Glurak",
      Condition: "Near Mint",
      "Total Quantity": "3",
      "Add to Quantity": "0",
      "TCG Marketplace Price": "1.50",
      ...told,
    };
    return names.map((name) => row[name] ?? "");
  });
  return [names, ...lines].map((line) => line.map(quoted).join(",")).join(end);
};
const some = (length: number, told: (n: number) => Told = () => ({})) => Array.from({ length }, (_, n) => told(n));

type Sent = Readonly<{
  caller?: CallerName;
  surface?: string;
  as?: string | null;
  captured?: string;
  kind?: string;
}>;
export const path = (connection: number | string, rest: string) => `${one(connection)}/manual-sync/${rest}`;
export const upload = (
  { at }: Bench,
  connection: number | string,
  body: string | Buffer,
  { caller = "owner", surface = "?surface=live", as = "list.csv", captured, kind = "text/csv" }: Sent = {},
): Ask =>
  at(path(connection, `ingest${surface}`), caller, {
    method: "POST",
    body,
    headers: {
      "content-type": kind,
      ...(as === null ? {} : { "x-channel-export-file-name": as }),
      ...(captured === undefined ? {} : { "x-channel-export-captured-at": captured }),
    },
  });
export const onStage = { surface: "?surface=staged" } as const;

/** A form of parts, each with its name, what else its heading says, and its bytes. */
const form = (...parts: readonly (readonly [name: string, more: string, bytes: string])[]) =>
  `${parts.map(([name, more, bytes]) => `--parity\r\nContent-Disposition: form-data; name="${name}"${more}\r\n\r\n${bytes}\r\n`).join("")}--parity--\r\n`;
const formed = { as: null, kind: "multipart/form-data; boundary=parity" } as const;
const listed = '; filename="list.csv"\r\nContent-Type: text/csv';

const tables = [
  ["channel_export_schema_pins", "connection_id"],
  ["channel_inventory_snapshots", "connection_id, surface, snapshot_generation"],
  ["channel_inventory_snapshot_rows", "connection_id, surface, snapshot_generation, row_number, external_key"],
  ["channel_sync_runs", "run_id"],
  ["channel_sync_run_rows", "run_id, ordinal"],
] as const;
async function alike({ compare, databases }: Bench, when: string) {
  for (const [table, key] of tables)
    await compare.rows(
      `${table}, ${when}`,
      (side: Side) => databases.on(side, context),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}
const snapshots = (bench: Bench) => count(bench, "SELECT count(*) FROM channel_inventory_snapshots");

type Outcome = Readonly<{ outcome: Readonly<{ kind: string; reason?: string; parsedRowCount?: number }> }>;
/** What came of a file: how many of its rows are kept, or why none is. */
async function taken(bench: Bench, name: string, ask: Ask, right: number | string, door: Door = "front") {
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, ask, { door });
  const told = () => {
    const { kind, reason, parsedRowCount } = native.json<Outcome>().outcome;
    return kind === "ingested" ? parsedRowCount : reason;
  };
  expected(bench, name, native, told, right);
}

export const stream = (connection: number) => `channels.connection-${named(connection)}`;
type Event = readonly [kind: string, payload: JsonObject];
export const append = (bench: Bench, side: Side, streamId: string, events: readonly Event[]) =>
  createPostgresEventStore({ pool: bench.databases.on(side, context) }).appendToStream({
    streamId,
    expectedVersion: "no_stream",
    context: byOwner,
    events: events.map(([eventType, payload]) => ({ eventType, payload })),
  });

/** Tells both sides of a connection to TCGplayer that these events followed its first, whatever its page says. */
export async function connect(bench: Bench, n: number, then: readonly string[] = ["activated"]) {
  const createdAt = "2026-06-01T12:00:00.000Z";
  const connectionId = named(n);
  const base = { providerKey: "tcgplayer", environment: "production", createdAt } as const;
  const bindings = [{ storageLocationId: id("loc", 1), revision: 1 }];
  const events: readonly Event[] = [
    ["channels.connection.connected", { ...base, connectionId, accountId: accounts.owner }],
    ...then.map((kind) => {
      const more = kind === "activated" ? { credentialReference: null, bindings } : {};
      return [`channels.connection.${kind}`, { connectionId, ...more }] as const;
    }),
  ];
  const page = {
    connection_id: connectionId,
    account_id: accounts.owner,
    provider_key: base.providerKey,
    environment: base.environment,
    status: "active",
    created_at: createdAt,
    created_at_instant: createdAt,
    credential_reference: null,
    bindings,
    projection_updated_at: ago(day),
    last_stream_version: events.length,
  };
  for (const side of sides) {
    await append(bench, side, stream(n), events);
    await insert(bench.databases.on(side, context), "channel_connections", page);
  }
}
const made = new WeakSet<Bench>();
/** Tells both sides of the connections above. */
export async function seeded(bench: Bench) {
  if (made.has(bench)) return;
  made.add(bench);
  for (const n of Object.values(own))
    await connect(bench, n, n === own.ended ? ["activated", "disconnected"] : ["activated"]);
  await align(bench);
}

/** Files that are read, whether anything of them is kept or not. */
export async function files(bench: Bench) {
  await seeded(bench);
  const { compare } = bench;
  const whole = file(live, some(3));
  const prices = ["", "0", "0.1", "0.10000", "0.101", "12", "007", "1,000.00", "$1", "-1"];
  for (const [name, text, right] of [
    ["three listings", whole, 3],
    ["the same again", whole, 3],
    ["lines that end in every way", `${file(live, some(2), "\r\n")}\r`, 2],
    ["a mark at its start", `\ufeff${whole}`, 3],
    [
      "what a listing may say",
      file(live, [
        { "Product Name": `${words}\r\n"a", b`, Title: " ", "Photo URL": "https://example.test/a?b=c" },
        { Condition: "" },
        { "TCGplayer Id": "1001", Condition: "Lightly Played" },
        { "Total Quantity": "0", "Add to Quantity": "-1000000" },
        { "Total Quantity": "1000000", "Add to Quantity": "1000000" },
        { "TCGplayer Id": "123456789012345678901234567890" },
      ]),
      6,
    ],
    [
      "every form of a price",
      file(
        live,
        [...prices, "90071992547409.91", "90071992547409.92"].map((price) => ({ "TCG Marketplace Price": price })),
      ),
      12,
    ],
    [
      "listings of the seller's own",
      file(live, [{}, { "TCGplayer Id": "C-1", "Total Quantity": "many" }, { "TCGplayer Id": "C-01" }, {}]),
      2,
    ],
    [
      "what a listing with photos may say",
      file(live, [
        {},
        ...[
          { Title: `${words} "a", b`, Number: "232", "Photo URL": "https://pictures.example.test/1.jpg?token=a#b" },
          { Title: "a\0b", Condition: "", "Total Quantity": "01", "TCG Marketplace Price": "" },
          { Condition: "a\0", "Total Quantity": "1000001", "TCG Marketplace Price": "90071992547409.92" },
          { "Total Quantity": "1000000", "TCG Marketplace Price": "$1", "Photo URL": "http://example.test/a" },
          { "Total Quantity": "-0", "Photo URL": "HTTPS://me:a@Example.test:443/a b/../\u00e9.jpg" },
          { "Total Quantity": "0", "Photo URL": "https://b\u00fccher.test:8443" },
          { "TCGplayer Id": `C-${"7".repeat(40)}`, "Photo URL": "no address" },
        ].map((told, n) => ({ "TCGplayer Id": `C-${700 + n}`, ...told })),
        {},
      ]),
      2,
    ],
    [
      "many listings with photos",
      file(live, [
        {},
        ...some(4_000, (n) => ({ "TCGplayer Id": `C-${n}`, "Photo URL": `https://pictures.example.test/${n}.jpg` })),
      ]),
      1,
    ],
    [
      "more than one statement holds",
      file(
        live,
        some(4_000, (n) => ({ "Product Name": `${words} ${n}`.repeat(8) })),
      ),
      4_000,
    ],
    ["nothing", "", "empty-export"],
    ["a mark alone", "\ufeff", "empty-export"],
    ["headings alone", `${live.join(",")}\n`, "empty-export"],
    ["listings of the seller's own alone", file(live, [{ "TCGplayer Id": "C-1" }]), "empty-export"],
    ["words behind a quote", `${whole}\n"a"b"c"`, "invalid-input"],
    ["a quote inside", `${whole}\na"b"`, "invalid-input"],
    ["a column twice", whole.replace("Title", "Number"), "header-duplicate-column"],
    ["a column that is missing", whole.replace("Rarity", "Rare"), "header-missing-required-column"],
    ["a column more", file([...live, "More"], some(1)), "header-mismatch"],
    ["columns in another order", file([...live].reverse(), some(1)), "header-mismatch"],
    ["a row that is short", `${whole}\n\n`, "row-width-mismatch"],
    ["a row that is long", `${whole},`, "row-width-mismatch"],
    [
      "one listing twice",
      file(
        live,
        some(2, () => ({ "TCGplayer Id": "7" })),
      ),
      "duplicate-row-identity",
    ],
    [
      "one of the seller's own twice",
      file(
        live,
        some(2, () => ({ "TCGplayer Id": "C-7" })),
      ),
      "duplicate-row-identity",
    ],
    ...["", "0", "01", "a", "-1", "c-1", "C-", "C-1a"].map(
      (sku) => [`a listing named ${sku}`, file(live, [{ "TCGplayer Id": sku }]), "invalid-input"] as const,
    ),
    ...["", "-1", "+1", "01", "1.0", "1e3", "1000001", "9".repeat(400)].map(
      (many) =>
        [`${many.slice(0, 9)} of a listing`, file(live, [{ "Total Quantity": many }]), "invalid-integer"] as const,
    ),
    ...["", "-1000001", "1000001", "-0.5"].map(
      (many) => [`${many} more of a listing`, file(live, [{ "Add to Quantity": many }]), "invalid-integer"] as const,
    ),
  ] as const)
    await taken(bench, name, upload(bench, own.live, text), right);
  for (const door of doors) await taken(bench, "at either host", upload(bench, own.live, whole), 3, door);
  await taken(bench, "as a form", upload(bench, own.live, form(["export", listed, whole]), formed), 3);
  await taken(bench, "a name as long as it may be", upload(bench, own.live, whole, { as: "n".repeat(256) }), 3);
  for (const captured of ["2026-07-01T10:00:00Z", "2026-07-01T10:00:00.1239+02:00"])
    await taken(bench, `a file of ${captured}`, upload(bench, own.live, whole, { captured }), 3);
  await alike(bench, "after the live files");

  const first = file(
    staged,
    some(3, (n) => ({ [words]: `${n}`, "": "a" })),
  );
  await taken(bench, "a staged file", upload(bench, own.staged, first, { ...onStage, as: "n".repeat(512) }), 3);
  for (const door of doors) await taken(bench, "the next of it", upload(bench, own.staged, first, onStage), 3, door);
  const plain = file(bare, [{}, {}, { "TCGplayer Id": "C-1" }]);
  await taken(bench, "one that looks otherwise", upload(bench, own.staged, plain, onStage), "header-mismatch");
  const none = upload(bench, own.staged, "a\nb", onStage);
  await taken(bench, "one that is no staged file", none, "header-missing-required-column");
  await taken(bench, "one without conditions", upload(bench, own.bare, plain, onStage), 2);
  await taken(bench, "a live file of the same", upload(bench, own.bare, whole), 3);
  await alike(bench, "after the staged files");

  // What this host does not read is the TypeScript API's to answer.
  const relayed = { relayed: true } as const;
  const midnight = upload(bench, own.live, whole, { captured: "2026-07-01T24:00:00Z" });
  await compare.same("a file of the end of a day", 200, midnight, relayed);
  const wide = file([...bare, ...Array.from({ length: 1_000 }, (_, n) => `Column ${n}`)], some(2));
  await compare.same("a file with a thousand columns more", 200, upload(bench, own.wide, wide, onStage), relayed);
  // Shorter than many a file, but no row of TCGplayer's.
  const row = (length: number) => file(live, [{ "Product Name": "a".repeat(length) }]);
  await taken(bench, "a long row", upload(bench, own.live, row(60 << 10)), 1);
  await compare.same("a row that is too long", 200, upload(bench, own.live, row(64 << 10)), relayed);
  // Two of them need more than there is room for at once. Whichever has to give up is answered by the other host.
  const large = file(
    live,
    some(1_500, (n) => ({ "Product Name": `Card ${n}`, Title: "a".repeat(1_000) })),
  );
  const both = await Promise.all([own.live, own.bare].map((one) => compare.ask(upload(bench, one, large))));
  const statuses = both.flatMap((answers) => sides.map((side) => answers[side].status));
  compare.note("two large files at once", statuses.every((status) => status === 200) ? null : `are ${statuses}`);
  const most = 8 << 20;
  await taken(
    bench,
    "as many bytes as this host reads",
    upload(bench, own.live, `${"a".repeat(1_023)}\n`.repeat(most >> 10)),
    "header-missing-required-column",
  );
  await compare.same("a byte more", 200, upload(bench, own.live, "a".repeat(most + 1)), relayed);
  const over = upload(bench, own.live, "a".repeat((16 << 20) + 1));
  await compare.same("more than anybody reads", 413, over, relayed);
  await bench.restart({ PLATFORM_API_NATIVE_ANSWERS_MIB: "256" });
  await compare.same("more than anybody reads, where there is more memory", 413, over);
  const more = upload(bench, own.live, `${"a".repeat(1_023)}\n`.repeat(9 << 10));
  await taken(bench, "9 MiB, where there is more memory", more, "header-missing-required-column");
  await bench.restart();
  await alike(bench, "after what was left to the other host");
}

/** What is wrong is said in the same words, and nothing is stored. */
export async function refusals(bench: Bench) {
  await seeded(bench);
  const { compare } = bench;
  const before = await snapshots(bench);
  const whole = file(live, some(1));
  const long = { ...onStage, as: "n".repeat(513) };
  const part = ["export", listed, whole] as const;
  const inForm = (...parts: readonly (readonly [string, string, string])[]) =>
    upload(bench, own.live, form(...parts), formed);
  for (const [name, status, ask] of [
    ["no list", 400, upload(bench, own.live, whole, { surface: "" })],
    ["a list nobody knows", 400, upload(bench, own.live, whole, { surface: "?surface=Live" })],
    ["no name", 400, upload(bench, own.live, whole, { as: null })],
    ["an empty name", 400, upload(bench, own.live, whole, { as: "" })],
    ["a name that is long", 400, upload(bench, own.live, whole, { as: "n".repeat(257) })],
    ["a name that is too long", 400, upload(bench, own.staged, file(staged, some(1)), long)],
    ["bytes that are no text", 400, upload(bench, own.live, Buffer.from([0x61, 0xff]))],
    ["a quote that is not closed", 400, upload(bench, own.live, `${whole}\n"a`)],
    ["too many lines", 400, upload(bench, own.live, "a\n".repeat(100_002))],
    ["a form of something else", 400, inForm(["file", listed, whole])],
    ["a form of two files", 400, inForm(part, part)],
    ["a form of more than a file", 400, inForm(part, ["a", "", "b"])],
    ["a form of a text", 413, inForm(["export", "", whole])],
    ["a connection that is paused", 400, upload(bench, connections.resting, whole)],
    ["a connection that ended", 400, upload(bench, connections.gone, whole)],
    ["a connection to another channel", 400, upload(bench, connections.elsewhere, whole)],
    ["somebody else's connection", 404, upload(bench, connections.ofStranger, whole)],
    ["no connection", 404, upload(bench, "nobody", whole)],
    // Which of two is said first.
    ["no name and no connection", 400, upload(bench, "nobody", whole, { as: null })],
    ["bytes that are no text for no connection", 404, upload(bench, "nobody", Buffer.from([0xff]))],
    ["no list and no name", 400, upload(bench, own.live, "", { surface: "", as: null })],
  ] as const)
    for (const door of doors) await compare.same(`a file with ${name}, ${door}`, status, ask, { door });
  for (const captured of ["", "2026-07-01", "2026-07-01T10:00:00", "never"])
    await failsAlike(bench, `a file of ${captured}`, upload(bench, own.live, whole, { captured }));
  // Whether these are times is the TypeScript API's to say.
  for (const captured of ["2026-13-01T10:00:00Z", "neverZ"])
    await compare.same(`a file of ${captured}`, 500, upload(bench, own.live, whole, { captured }), { relayed: true });
  await failsAlike(bench, "a form that is none", upload(bench, own.live, "a", formed));
  await failsAlike(bench, "a connection that has just ended", upload(bench, own.ended, whole));
  await failsAlike(bench, "a letter no database keeps", upload(bench, own.live, file(live, [{ Title: "a\0" }])));
  compare.note("files that were refused", (await snapshots(bench)) === before ? null : "are stored");
  await alike(bench, "after what was refused");
}

export const lease = "2026-12-01T10:00:00.123Z";
export const composed = {
  memberKind: "composed",
  externalKey: "product:1001",
  conditionText: "Near Mint",
  basisSnapshotId: "snapshot-1",
  basisSnapshotGeneration: 2,
  basisTotalQuantity: 3,
  basisPriceAmountMinor: 150,
  targetQuantity: 4,
  targetPriceAmountMinor: 175,
  csvRow: { "TCGplayer Id": "1001", "Add to Quantity": "1", "TCG Marketplace Price": "1.75", [words]: "" },
  refusalReason: null,
  mappingDimension: null,
  mappingSourceKey: null,
} as const;
export const met = {
  ...composed,
  memberKind: "already-satisfied",
  basisTotalQuantity: 4,
  basisPriceAmountMinor: 175,
  csvRow: null,
  providerAction: "not-attempted-already-satisfied",
} as const;
export const refused = {
  ...Object.fromEntries(Object.keys(composed).map((name) => [name, null])),
  memberKind: "refused",
  refusalReason: "staged-basis-row-absent",
} as const;

/** The same with the names of each object in one order, as a run's digest is of it. */
export const canonical = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonical);
  const sorted = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1));
  return Object.fromEntries(sorted.map(([name, inner]) => [name, canonical(inner)]));
};
const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
const column = (name: string) =>
  name === "csvRow" ? "csv_row_json" : name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);

let begun = 0;
const kinds: readonly Row[] = [composed, met, refused];
export type Begun = Awaited<ReturnType<typeof run>>;
/** A run the seller has downloaded, on both sides, of a connection that has no other. */
export async function run(bench: Bench, change: Row = {}, versions = 2, special: readonly Row[] = kinds) {
  begun += 1;
  const runId = id("csr", begun);
  const connection = 1_000 + begun;
  await connect(bench, connection);
  const reservationId = `res-${begun}`;
  const members = special.map((told, ordinal) => ({
    operationId: `operation-${begun}-${ordinal}`,
    attemptId: `attempt-${ordinal}`,
    claimGeneration: 1,
    reservationId,
    channelListingId: onChannel(ordinal),
    listingId: listing(ordinal),
    desiredStateSequence: 5,
    listingRevision: 6,
    payloadDigest: print("payload"),
    ordinal,
    ...told,
  }));
  const row = {
    run_id: runId,
    revision: versions - 1,
    sequence: begun,
    connection_id: named(connection),
    provider_key: "tcgplayer",
    reservation_id: reservationId,
    claimant_kind: "manual",
    claimant_id: id("usr", 1),
    lease_expires_at: lease,
    manual_claim_lease_policy_snapshot: { value: { leaseMs: 1_800_000 }, source: "fallback", documentId: null },
    state: "claimed",
    basis_kind: "snapshot",
    basis_snapshot_id: "snapshot-1",
    basis_snapshot_generation: 2,
    csv_header: ["TCGplayer Id"],
    member_count: members.length,
    member_digest: digest(members),
    created_at: "2026-12-01T09:30:00.5Z",
    updated_at: "2026-12-01T09:31:00Z",
    last_stream_version: versions,
    ...change,
  };
  const events = Array.from(
    { length: versions },
    (_, n): Event => [`channels.tcgplayer-sync-run.${n ? "transitioned" : "composed"}`, { runId }],
  );
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await append(bench, side, runs(runId), events);
    await insert(db, "channel_sync_runs", row);
    for (const member of members)
      await insert(db, "channel_sync_run_rows", {
        run_id: runId,
        ...Object.fromEntries(Object.entries(member).map(([name, value]) => [column(name), value])),
      });
  }
  await align(bench);
  return { runId, reservationId, connection, members };
}
export const runs = (runId: string) => `channels.tcgplayer-sync-run-${runId}`;

const said = { expectedRevision: 1, uploadAttemptedAt: "2026-12-01T10:00:00Z", fileName: "import.csv" } as const;
export const attempt = (
  { at }: Bench,
  { runId, connection }: Readonly<{ runId: string; connection: number | string }>,
  body: unknown = said,
  caller: CallerName = "owner",
) => at(path(connection, `runs/${runId}/upload-attempt`), caller, { method: "POST", body });

type Run = Readonly<{ state: string; revision: number; membershipCompleteness: Readonly<{ kind: string }> }>;
/** What the seller says is an event, and the run says it from then on. */
export async function attempts(bench: Bench) {
  await seeded(bench);
  const { compare } = bench;
  for (const [n, [name, change]] of (
    [
      ["an upload", {}],
      ["one at the end of the lease", { uploadAttemptedAt: lease }],
      ["one of another zone", { uploadAttemptedAt: "2026-12-01T12:00:00.123456+02:00" }],
      ["a revision as a text", { expectedRevision: "01" }],
      ["a name with every letter", { fileName: `${words}\u2028` }],
      ["a name as long as it may be", { fileName: "é".repeat(256) }],
    ] as const satisfies readonly (readonly [string, Row])[]
  ).entries()) {
    const [here, there] = n % 2 ? (["back", "front"] as const) : doors;
    const ask = attempt(bench, await run(bench), { ...said, ...change });
    const before = await stored(bench);
    const { native } = await compare.same(`${name}, ${here}`, 200, ask, { door: here });
    const told = () => {
      const { state, revision, membershipCompleteness } = native.json<Run>();
      return [state, revision, membershipCompleteness.kind];
    };
    expected(bench, name, native, told, ["awaiting-verification", 2, "complete"]);
    for (const door of [there, here]) await compare.same(`${name}, again, ${door}`, 400, ask, { door });
    compare.note(name, (await stored(bench)) - before === 1 ? null : "is not one event");
  }
  // One that the TypeScript API reads and this host does not.
  const spoken = { ...said, uploadAttemptedAt: "Dec 1, 2026 09:59:00 GMT+00:00" };
  await compare.same("a time in words", 200, attempt(bench, await run(bench), spoken), { relayed: true });
  await alike(bench, "after every upload");

  const before = await stored(bench);
  const claimed = await run(bench);
  for (const [name, status, body] of [
    ["another revision", 400, { ...said, expectedRevision: 2 }],
    ["a revision that is none", 400, { ...said, expectedRevision: -1 }],
    ["a revision that is half", 400, { ...said, expectedRevision: 1.5 }],
    ["no revision", 400, { ...said, expectedRevision: null }],
    ["no time", 400, { ...said, uploadAttemptedAt: "" }],
    ["a time that is a number", 400, { ...said, uploadAttemptedAt: 1 }],
    ["a time after the lease", 409, { ...said, uploadAttemptedAt: "2026-12-01T10:00:00.124Z" }],
    ["no name", 400, { ...said, fileName: "" }],
    ["a name that is too long", 400, { ...said, fileName: "n".repeat(513) }],
    ["something more", 400, { ...said, more: 1 }],
    ["something less", 400, { expectedRevision: 1, fileName: "a" }],
    ["nothing", 400, ""],
    ["no JSON", 400, "{"],
    ["a list", 400, []],
  ] as const)
    for (const door of doors)
      await compare.same(`an upload with ${name}, ${door}`, status, attempt(bench, claimed, body), { door });
  for (const [name, change] of [
    ["a name that is long", { fileName: "n".repeat(257) }],
    ["a time without a zone", { uploadAttemptedAt: "2026-12-01T10:00:00" }],
    ["a time that is none", { uploadAttemptedAt: "never" }],
  ] as const)
    await failsAlike(bench, `an upload with ${name}`, attempt(bench, claimed, { ...said, ...change }));

  const connector = { claimant_kind: "connector", manual_claim_lease_policy_snapshot: null } as const;
  for (const [name, of, expectedRevision] of [
    ["a run nobody downloaded", await run(bench, { state: "composed" }, 1), 0],
    ["a run of the extension", await run(bench, connector), 1],
    ["a run of another connection", { ...(await run(bench)), connection: own.second }, 1],
    ["a run that lost a row", await run(bench, { member_count: 4 }), 1],
    ["a run whose rows changed", await run(bench, { member_digest: print("others") }), 1],
    ["no run", { runId: id("csr", 999), connection: own.second }, 1],
  ] as const)
    for (const door of doors)
      await compare.same(name, 400, attempt(bench, of, { ...said, expectedRevision }), { door });
  const behind = await run(bench);
  for (const side of sides)
    await createPostgresEventStore({ pool: bench.databases.on(side, context) }).appendToStream({
      streamId: runs(behind.runId),
      expectedVersion: 2,
      context: byOwner,
      events: [{ eventType: "channels.tcgplayer-sync-run.transitioned", payload: { runId: behind.runId } }],
    });
  await align(bench);
  await compare.same("a run whose page is behind", 409, attempt(bench, behind));
  await align(bench);
  for (const [name, status, connection] of [
    ["a connection that is paused", 400, connections.resting],
    ["somebody else's connection", 404, connections.ofStranger],
    ["no connection", 404, "nobody"],
  ] as const)
    await compare.same(`an upload for ${name}`, status, attempt(bench, { ...claimed, connection }));
  await compare.same("no JSON for no connection", 400, attempt(bench, { ...claimed, connection: "nobody" }, "{"));
  // Those above, which were stored to be asked for, each with the two of its connection.
  const more = (await stored(bench)) - before - 28;
  compare.note("uploads that were refused", more === 0 ? null : `are ${more} events`);
  await alike(bench, "after what was refused");
}

export async function writers(bench: Bench) {
  await seeded(bench);
  const { compare, fixture } = bench;
  const whole = file(live, some(1));
  const connection = "nobody";
  const none = { runId: "none", connection };
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const caller = name as CallerName;
    for (const [what, ask, status] of [
      ["a file", upload(bench, connection, whole, { caller }), 404],
      ["a file of no list", upload(bench, connection, whole, { caller, surface: "" }), 400],
      ["an upload", attempt(bench, none, said, caller), 404],
      ["an upload of nothing", attempt(bench, none, {}, caller), 400],
    ] as const) {
      const isIn = (may as readonly string[] | null)?.includes("channels.manage");
      await compare.same(`${what} by ${name}`, may === null ? 401 : isIn ? status : 403, ask);
    }
  }
}

/** Somebody else has what is asked for a moment, the host dies, and it has one connection. */
export async function failures(bench: Bench) {
  await seeded(bench);
  const { compare } = bench;
  const whole = file(live, some(3));
  const behind = async (name: string, hold: (client: PgPoolClient) => Promise<unknown>, ask: Ask) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answered = compare.same(name, 200, ask);
        await held.waiting(bench, context);
        await release();
        await answered;
      },
      context,
    );
    await alike(bench, name);
  };
  const lock = `tcgplayer-snapshot:${named(own.live)}:live`;
  const another = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lock]);
  await behind("a file behind another", another, upload(bench, own.live, whole));
  const row = (streamId: string) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
  await behind("a file behind the connection", row(stream(own.live)), upload(bench, own.live, whole));
  const pin = (client: PgPoolClient) =>
    client.query("SELECT FROM channel_export_schema_pins WHERE connection_id = $1 FOR UPDATE", [named(own.bare)]);
  const plain = file(bare, some(1));
  await behind("a file behind what it has to look like", pin, upload(bench, own.bare, plain, onStage));
  const waits = await run(bench);
  await behind("an upload behind the run", row(runs(waits.runId)), attempt(bench, waits));
  await align(bench);

  const rows = "channel_inventory_snapshot_rows";
  const last = { table: rows, on: `BEFORE INSERT ON ${rows}`, when: "NEW.row_number = 4" };
  const lost = upload(bench, own.second, whole);
  await dies(bench, ["the last row", last, false], lost, 500);
  await alike(bench, "after a death at the last row");
  const table = "channel_inventory_snapshots";
  const on = `AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED`;
  await dies(bench, ["the commit", { table, on, when: "true", kind: "CONSTRAINT" }, true], lost, 500);
  for (const door of doors) await taken(bench, "a file after a death", lost, 3, door);
  const upstream = deaths("channels.tcgplayer-sync-run.transitioned");
  for (const death of upstream) {
    const [name, , isStored] = death;
    const of = await run(bench);
    await dies(bench, death, attempt(bench, of), 500);
    await compare.same(`an upload after a death at ${name}`, isStored ? 400 : 200, attempt(bench, of));
    await align(bench);
  }
  await leaves(bench, upstream[0][1], attempt(bench, await run(bench)), 1);
  await align(bench);
  await alike(bench, "after every death");

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await taken(bench, "a file with one connection", upload(bench, own.second, whole), 3);
  await taken(bench, "a staged file with one connection", upload(bench, own.second, plain, onStage), 1);
  await compare.same("no file with one connection", 400, upload(bench, own.second, `${whole}"`));
  await compare.same("an upload with one connection", 200, attempt(bench, await run(bench)));
  await bench.restart();
  await alike(bench, "with one connection");
}

/** Many at once, half of them at either host. */
export async function races(bench: Bench) {
  await seeded(bench);
  const { compare } = bench;
  const none = () => 0;
  const same = upload(bench, own.crowded, file(live, some(200)));
  await crowd(
    bench,
    "many files of one list",
    [200],
    times(() => same),
    none,
  );
  // The first of them says what the rest have to look like.
  const others = times((n) => upload(bench, own.crowded, file(n % 3 ? bare : staged, some(5)), onStage));
  await crowd(bench, "many staged files", [200, 500], others, none);
  const gaps = await count(
    bench,
    `SELECT count(*) FROM (SELECT FROM channel_inventory_snapshots WHERE connection_id = $1
      GROUP BY surface HAVING max(snapshot_generation) <> count(*)) AS gaps`,
    [named(own.crowded)],
  );
  compare.note("the files of a list", gaps === 0 ? null : "leave one out, or count one twice");
  const ways = await count(
    bench,
    `SELECT count(DISTINCT reference_columns ? 'Condition') FROM channel_inventory_snapshot_rows
      WHERE connection_id = $1 AND surface = 'staged'`,
    [named(own.crowded)],
  );
  compare.note("the staged files", ways === 1 ? null : `look ${ways} ways`);
  for (let round = 0; round < 3; round += 1) {
    const of = await run(bench);
    const uploads = times(() => attempt(bench, of));
    const answers = await crowd(bench, "many uploads of a run", [200, 400, 409], uploads, (done) => done);
    const done = answers.filter(({ status }) => status === 200).length;
    compare.note("many uploads of a run", done === 1 ? null : `${done} are taken`);
  }
}
