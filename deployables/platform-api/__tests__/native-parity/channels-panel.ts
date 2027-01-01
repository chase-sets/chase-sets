import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import * as paused from "./channels-held";
import * as sync from "./channels-manual";
import { one } from "./channels-reads";
import { connections, named, print, type Row } from "./channels-words";
import { align, context, crowd, dies, doors, everywhere, stored } from "./channels-writes";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day } from "./times";
import { deaths, times } from "./writes";

const panel = ({ at }: Bench, connection: number | string): Ask => at(`${one(connection)}/manual-sync`, "owner");
const back = (
  { at }: Bench,
  connection: number | string,
  body: unknown = undefined,
  caller: CallerName = "owner",
): Ask => at(sync.path(connection, "resume-listings"), caller, { method: "POST", body });

type Panel = Readonly<{
  actions: readonly string[];
  leaseCountdownMs: number | null;
  listingsPaused: boolean;
  inboundCoverage: Readonly<{ reason: string | null }>;
  verificationCandidate: Readonly<{ parsedRowCount: number }> | null;
}>;
/** Both tell the same panel, and it says this. */
async function shows<Told>(
  bench: Bench,
  name: string,
  ask: Ask,
  told: (panel: Panel) => Told,
  right: Told,
  door: Door = "front",
): Promise<Answers> {
  const answers = await bench.compare.same(`${name}, ${door}`, 200, ask, { door, counts: paused.counts });
  expected(bench, name, answers.native, () => told(answers.native.json<Panel>()), right);
  const [one, other] = sides.map((side) => answers[side].json<Panel>().leaseCountdownMs);
  if (Math.abs(Number(one) - Number(other)) > 5_000) bench.compare.note(name, `has ${one} and ${other} ms left`);
  return answers;
}
const actions = ({ actions }: Panel) => actions;
const reason = ({ inboundCoverage }: Panel) => inboundCoverage.reason;

const anew = ["ingest-live", "ingest-staged", "compose"];
export const later = "2099-01-01T00:00:00Z";
const upload = { upload_attempted_at: "2026-12-01T09:40:00Z", upload_file_name: "import.csv" };
/** What TCGplayer showed the extension after its import, and before it goes live. */
const staged = {
  ...upload,
  basis_kind: "connector-readback",
  basis_snapshot_id: null,
  basis_snapshot_generation: null,
  basis_digest: print("basis"),
  staged_readback: { kind: "applied", counts: { preRows: 3, postRows: 3, members: 3 } },
};
const extension = { claimant_kind: "connector", manual_claim_lease_policy_snapshot: null };

/** Every state a run may be in, and what can be done next. */
export async function panels(bench: Bench) {
  await sync.seeded(bench);
  const claimed = ["record-upload-attempt", "record-validation-cancellation", "release"];
  for (const [state, byHand, change] of [
    ["composed", ["download"]],
    ["claimed", claimed],
    ["awaiting-verification", ["ingest-staged", "verify"], upload],
    ["applied", anew, upload],
    ["application-unknown", anew, upload],
    ["validation-rejected", anew],
    ["superseded", anew],
    ["stale-basis", anew],
    ["abandoned", anew],
    ["staged-applied", null, staged],
    ["awaiting-live-verification", null, { ...staged, move_attempted_at: "2026-12-01T09:41:00Z" }],
  ] as const satisfies readonly (readonly [string, readonly string[] | null, Row?])[]) {
    if (byHand) {
      const of = await sync.run(bench, { state, ...change });
      for (const door of doors)
        await shows(bench, `a run that is ${state}`, panel(bench, of.connection), actions, byHand, door);
    }
    const of = await sync.run(bench, { state, ...change, ...extension });
    const right = byHand === anew || state === "staged-applied" ? anew : [];
    await shows(bench, `a run of the extension that is ${state}`, panel(bench, of.connection), actions, right);
  }

  for (const [name, state, clamp, right] of [
    ["one that could not pause", "composed", "recovery", ["retry-clamp"]],
    ["one that paused", "composed", "engaged", ["download"]],
    ["one that paused nothing", "composed", "released", ["download"]],
    ["one that ended and holds some", "abandoned", "engaged", [...anew, "resume-listings"]],
    ["one that ended and could not pause", "stale-basis", "recovery", [...anew, "resume-listings"]],
    ["one that ended and holds none", "abandoned", "released", anew],
  ] as const) {
    const of = await sync.run(bench, { state });
    await paused.says(bench, { ...of, listings: [1] }, clamp);
    await shows(bench, name, panel(bench, of.connection), actions, right);
  }

  // What the seller has at TCGplayer after the import: nothing yet, then the newest list of two.
  const seen = await sync.run(bench, { state: "awaiting-verification", basis_snapshot_generation: 1, ...upload });
  const newest = ({ verificationCandidate }: Panel) => verificationCandidate?.parsedRowCount ?? null;
  await shows(bench, "an import nobody looked at", panel(bench, seen.connection), newest, null);
  for (const [rows, right] of [
    [1, null],
    [2, 2],
    [3, 3],
  ] as const) {
    const text = sync.file(
      sync.staged,
      Array.from({ length: rows }, () => ({})),
    );
    await bench.compare.same("what a seller has", 200, sync.upload(bench, seen.connection, text, sync.onStage));
    await shows(bench, `an import after ${rows} rows`, panel(bench, seen.connection), newest, right);
  }
  await align(bench);

  // One that lost a row, and one whose history is ahead of its page.
  const partial = await sync.run(bench, { member_count: 4 });
  await shows(bench, "a run that lost a row", panel(bench, partial.connection), actions, claimed);
  await bench.compare.same("somebody else's sync", 404, panel(bench, connections.ofStranger));
  for (const door of doors) await bench.compare.same("no sync", 404, panel(bench, "nobody"), { door });
}

const auth = "auth";
let pairings = 0;
type Grant = Row | null;
/** A pairing of a connection of its own, or of one that is there, with the grant its extension has in Auth, on both sides. */
export async function paired(
  bench: Bench,
  change: Row = {},
  grant: Grant = {},
  {
    then = ["activated"],
    isSeen = true,
    of,
  }: Readonly<{ then?: readonly string[]; isSeen?: boolean; of?: number }> = {},
) {
  pairings += 1;
  const n = pairings;
  const connection = of ?? 5_000 + n;
  if (of === undefined) await sync.connect(bench, connection, then);
  const pairingId = `shown-${n}`;
  const state = String(change.state ?? "paired");
  const revision = state === "code" ? 1 : state === "paired" ? 2 : 3;
  const whose = { connection_id: named(connection), account_id: accounts.owner, user_id: id("usr", 1) };
  const row = {
    pairing_id: pairingId,
    ...whose,
    state,
    revision,
    code_hash: state === "code" ? print(`code ${n}`) : null,
    code_expires_at: ago(day),
    grant_id: state === "code" ? null : `shown-grant-${n}`,
    created_at: ago(2 * day),
    closed_at: state === "closed" ? ago(day) : null,
    ...change,
  };
  const kinds = ["code-created", "paired", "closed"].slice(0, revision);
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await sync.append(
      bench,
      side,
      `channels.connector-pairing-${pairingId}`,
      kinds.map((kind) => [`channels.connector-pairing.${kind}`, { pairingId }] as const),
    );
    await insert(db, "channel_connector_pairings", row);
    if (isSeen)
      await insert(db, "channel_connector_liveness_authority", {
        connection_id: named(connection),
        authority_generation: 7,
        live_pairing_id: state === "closed" ? null : pairingId,
        heartbeat_revision: 3,
        ...(state === "paired"
          ? {
              last_seen_at: "2026-12-01T10:00:00Z",
              served_poll_window_seconds: 60,
              served_policy_identity: print("policy"),
              heartbeat_due_at: "2026-12-01T10:01:00Z",
            }
          : {}),
      });
    if (state === "code" || grant === null) continue;
    const keys = bench.databases.on(side, auth);
    await keys.query(
      `INSERT INTO auth_connector_clients (client_id, redirect_uri, created_at)
        VALUES ('extension', 'https://extension.example.test', now()) ON CONFLICT DO NOTHING`,
    );
    await insert(keys, "auth_connector_grants", {
      grant_id: `shown-grant-${n}`,
      ...whose,
      pairing_id: pairingId,
      client_id: "extension",
      revision: 1,
      expires_at: later,
      code_challenge: "challenge",
      code_expires_at: ago(day),
      access_hash: print(`access ${n}`),
      access_expires_at: later,
      refresh_hash: print(`refresh ${n}`),
      created_at: ago(day),
      ...grant,
    });
  }
  await align(bench);
  return connection;
}

/** What both sides have of every pairing, and of the grants. */
export async function alike({ compare, databases }: Bench, when: string) {
  for (const [name, table, key] of [
    [context, "channel_connector_pairings", "created_sequence"],
    [context, "channel_connector_liveness_authority", "connection_id"],
    [context, "event_store_events", "global_position"],
    [auth, "auth_connector_grants", "grant_id"],
  ] as const)
    await compare.rows(
      `${table}, ${when}`,
      (side: Side) => databases.on(side, name),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}

const absent = "no-inbound-authority";
const revoked = "inbound-authority-revoked";
/** Sales on TCGplayer reach Chase Sets while the extension is paired. Who asks ends a pairing that is over. */
export async function pairs(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  const code = { state: "code" };
  const open = { state: "code", code_expires_at: later };
  const ended = { then: ["activated", "disconnected"] };
  for (const [n, [name, right, ends, change, grant, more]] of (
    [
      ["one that works", null, false],
      ["one of a paused connection", null, false, {}, {}, { then: ["activated", "paused"] }],
      ["a code nobody used yet", absent, false, open],
      ["one that ended before", revoked, false, { state: "closed" }, { revoked_at: ago(day) }],
      ["a code that ran out", revoked, true, code],
      ["a code of a connection that ended", revoked, true, open, {}, ended],
      ["a code of a connection without a place", revoked, true, open, {}, { then: [] }],
      ["one of a connection that ended", revoked, true, {}, {}, ended],
      ["one without a grant", revoked, true, {}, null],
      ["one whose grant was ended", revoked, true, {}, { revoked_at: ago(day) }],
      ["one whose grant ran out", revoked, true, {}, { expires_at: ago(day) }],
      ["one with somebody else's grant", revoked, true, {}, { user_id: id("usr", 2) }],
      ["one with another account's grant", revoked, true, {}, { account_id: accounts.stranger }],
      ["one with another pairing's grant", revoked, true, {}, { pairing_id: "another" }],
      ["one with another connection's grant", revoked, true, {}, { connection_id: "another" }],
      ["one nobody has seen", revoked, true, {}, null, { isSeen: false }],
    ] as const satisfies readonly (readonly [
      string,
      string | null,
      boolean,
      Row?,
      Grant?,
      Parameters<typeof paired>[3]?,
    ])[]
  ).entries()) {
    const connection = await paired(bench, change, grant, more);
    const before = await stored(bench);
    const [here, there] = n % 2 ? (["back", "front"] as const) : doors;
    for (const door of [here, there]) await shows(bench, name, panel(bench, connection), reason, right, door);
    const events = (await stored(bench)) - before;
    compare.note(name, events === Number(ends) ? null : `is ${events} events`);
    await align(bench);
  }
  // Only the last of them counts.
  const connection = await paired(bench, { state: "closed" }, { revoked_at: ago(day) });
  const again = { pairing_id: "pairing-again", grant_id: null, state: "code", code_expires_at: later };
  for (const side of sides)
    await insert(bench.databases.on(side, context), "channel_connector_pairings", {
      connection_id: named(connection),
      account_id: accounts.owner,
      user_id: id("usr", 1),
      revision: 1,
      created_at: ago(day),
      ...again,
    });
  await shows(bench, "one after another", panel(bench, connection), reason, absent);
  await alike(bench, "after every look");
}

/** The seller asks for the listings that ended runs still hold. */
export async function offered(bench: Bench) {
  await sync.seeded(bench);
  const { compare, fixture } = bench;
  const isPaused = ({ listingsPaused }: Panel) => listingsPaused;
  const ends = (runId: string) =>
    everywhere(bench, "UPDATE channel_sync_runs SET state = 'abandoned' WHERE run_id = $1", [runId]);
  for (const door of doors) {
    const of = await paused.pausing(bench);
    await shows(bench, "listings of a run that goes on", back(bench, of.connection), isPaused, false, door);
    await paused.holds(bench, "listings of a run that goes on", of, "engaged", 3);
    await ends(of.runId);
    await shows(bench, "listings an ended run holds", panel(bench, of.connection), isPaused, true, door);
    await shows(bench, "listings that go back", back(bench, of.connection), isPaused, false, door);
    await paused.settle(bench);
    await paused.holds(bench, "listings that go back", of, "released", 0);
    await shows(bench, "listings that went back", back(bench, of.connection), isPaused, false, door);
  }

  const [first, second] = [await paused.pausing(bench), await paused.pausing(bench)];
  for (const { runId } of [first, second]) await ends(runId);
  const joined = [named(first.connection), second.runId];
  for (const table of ["channel_sync_runs", "channels_manual_sync_clamp_status"])
    await everywhere(bench, `UPDATE ${table} SET connection_id = $1 WHERE run_id = $2`, joined);
  await paused.everywhere(
    bench,
    "UPDATE marketplace_channel_inbound_clamps SET connection_id = $1 WHERE run_id = $2",
    joined,
  );
  await shows(bench, "listings of two runs", back(bench, first.connection), isPaused, false);
  await paused.settle(bench);
  for (const of of [first, second]) await paused.holds(bench, "listings of two runs", of, "released", 0);

  const nothing = await sync.run(bench, { state: "abandoned" });
  await paused.says(bench, { ...nothing, listings: [1] });
  await shows(bench, "listings Marketplace does not have", back(bench, nothing.connection), isPaused, true);
  await align(bench);
  const none = await sync.run(bench);
  await shows(bench, "no listings", back(bench, none.connection), isPaused, false);
  for (const [name, status, body, connection] of [
    ["something said", 400, { more: 1 }, none.connection],
    ["nothing said in braces", 400, {}, none.connection],
    ["something said for no connection", 400, {}, "nobody"],
    ["no connection", 404, undefined, "nobody"],
    ["somebody else's connection", 404, undefined, connections.ofStranger],
  ] as const)
    for (const door of doors)
      await compare.same(`listings and ${name}`, status, back(bench, connection, body), { door });
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const isIn = (may as readonly string[] | null)?.includes("channels.manage");
    const ask = back(bench, "nobody", undefined, name as CallerName);
    await compare.same(`listings put back by ${name}`, may === null ? 401 : isIn ? 404 : 403, ask);
  }
  await paused.alike(bench, "after what the seller asked for");
}

/** Auth does not answer, somebody else has the connection, the host dies, and it has one connection. */
export async function failures(bench: Bench) {
  await sync.seeded(bench);
  const { compare, databases } = bench;
  const over = () => paired(bench, {}, { expires_at: ago(day) });
  const closed = "channels.connector-pairing.closed";

  const gone = await over();
  const renamed = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, auth).query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await renamed("auth_connector_grants", "auth_connector_grants_away");
  for (const door of doors) {
    await compare.same("a pairing whose grant nobody can read", 503, panel(bench, gone), { door });
    await compare.same("listings where nobody can read the grant", 400, back(bench, gone), { door });
  }
  await renamed("auth_connector_grants_away", "auth_connector_grants");
  await shows(bench, "a pairing after Auth is back", panel(bench, gone), reason, revoked);
  await align(bench);

  const waits = await over();
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [
      `channels.connection-${named(waits)}`,
    ]);
  await held.blocking(
    bench,
    row,
    async (release) => {
      const answered = shows(bench, "a pairing that waits", panel(bench, waits), reason, revoked);
      await held.waiting(bench, context);
      await release();
      await answered;
    },
    context,
  );
  await align(bench);

  for (const death of deaths(closed)) {
    const connection = await over();
    await dies(bench, death, panel(bench, connection), 503);
    const { rows } = await databases.on("native", auth).query<{
      ended: boolean;
    }>("SELECT revoked_at IS NOT NULL AS ended FROM auth_connector_grants WHERE connection_id = $1", [named(connection)]);
    compare.note(`the grant after a death at ${death[0]}`, rows[0]?.ended ? null : "is still good");
    for (const door of doors)
      await shows(bench, `a pairing after a death at ${death[0]}`, panel(bench, connection), reason, revoked, door);
    await align(bench);
  }

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await shows(bench, "a pairing with one connection", panel(bench, await over()), reason, revoked);
  const of = await paused.pausing(bench);
  await everywhere(bench, "UPDATE channel_sync_runs SET state = 'abandoned' WHERE run_id = $1", [of.runId]);
  await shows(
    bench,
    "listings with one connection",
    back(bench, of.connection),
    ({ listingsPaused }) => listingsPaused,
    false,
  );
  await bench.restart();
  await paused.settle(bench);
  await alike(bench, "after every failure");
}

/** Many who look at once end a pairing once. The connections every phase asks about come last, as that ends theirs. */
export async function races(bench: Bench) {
  await sync.seeded(bench);
  for (let round = 0; round < 3; round += 1) {
    const connection = await paired(bench, {}, { expires_at: ago(day) });
    const looks = times(() => panel(bench, connection));
    await crowd(bench, "many looks at a pairing", [200], looks, () => 1);
  }
  for (const isMixed of [false, true]) {
    const of = await paused.pausing(bench);
    await everywhere(bench, "UPDATE channel_sync_runs SET state = 'abandoned' WHERE run_id = $1", [of.runId]);
    const name = `many who put listings back at ${isMixed ? "both hosts" : "one host"}`;
    const asks = times(() => back(bench, of.connection));
    if (isMixed) await crowd(bench, name, [200], asks, () => 0);
    else await Promise.all(asks.map((ask) => bench.compare.alone(name, "native", ask, "front", 200)));
    await paused.holds(bench, name, of, "released", 0, isMixed);
  }
  await align(bench);
  const { selling, ebay, setup, gone, quiet, elsewhere, resting } = connections;
  for (const connection of [selling, ebay, setup, gone, quiet, elsewhere])
    await bench.compare.same(`the sync of connection ${connection}`, 200, panel(bench, connection));
  // Its pairing is over, and has no events to end it by.
  await bench.compare.same("a pairing without its events", 503, panel(bench, resting));
}
