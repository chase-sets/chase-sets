import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { named, onChannel, print, type Row } from "./channels-words";
import { align, context, count, doors, everywhere } from "./channels-writes";
import { trap } from "./collections-failures";
import type { Door } from "./compare";
import * as held from "./connector-pairing";
import { granted, paired, type Both } from "./connector-pairing";
import { sku, uploaded } from "./connector-policy";
import {
  abandoned,
  alike,
  applied,
  digest,
  mismatch,
  refused,
  reports,
  says,
  settles,
  takes,
  unknown,
} from "./connector-reports";
import { sides } from "./databases";
import { ago, day, hour, minute } from "./times";

const invalid = refused("invalid-input");
const stale = refused("stale-fence");
const links = "channels_channel_listing_links";
const operations = "channel_outbound_operations";
const runs = "channel_sync_runs";

type Extension = Readonly<{ connection: number; access: Both; pairing: string }>;
let extensions = 0;
/** An extension in the browser of a seller. What it uploads is named by its pairing too, so that is one on both sides. */
async function ready(bench: Bench, door: Door = "front", isSelling = true): Promise<Extension> {
  const { connection, access } = await paired(bench, door);
  extensions += 1;
  const pairing = `pair_${String(extensions).padStart(8, "0")}-0000-4000-8000-000000000000`;
  await held.changed(bench, connection, `pairing_id = '${pairing}'`);
  await granted(bench, connection, `pairing_id = '${pairing}'`);
  await everywhere(
    bench,
    "UPDATE channel_connector_liveness_authority SET live_pairing_id = $2 WHERE connection_id = $1",
    [named(connection), pairing],
  );
  for (const side of sides)
    await insert(bench.databases.on(side, context), "channel_tcgplayer_seller_bindings", {
      connection_id: named(connection),
      account_id: accounts.owner,
      seller_digest: print("seller"),
      bound_at: ago(hour),
    });
  if (isSelling) await sells(bench, connection);
  return { connection, access, pairing };
}
/** The seller's sales are read, and all of them were. */
async function sells(bench: Bench, connection: number) {
  const of = { connection_id: named(connection), account_id: accounts.owner };
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await insert(db, "channel_order_absorption", { ...of, absorb_from: ago(day), updated_at: ago(day) });
    await insert(db, "channel_order_history_scans", {
      ...of,
      scan_id: "00000000-0000-4000-8000-000000000001",
      status: "importing",
      due_at: ago(-hour),
      last_attempt: ago(minute),
      new_orders_read: true,
    });
  }
}

/** How many at what price: as TCGplayer shows it, and as it is wanted. */
type Line = Readonly<{
  was?: readonly [units: number, price: number];
  is?: readonly [units: number, price: number];
  /** What its line of the file adds, where that is not what is missing. Null is no line. */
  adds?: number | null;
  change?: Row;
}>;
const columns = ["TCGplayer Id", "Condition", "Add to Quantity", "TCG Marketplace Price"] as const;
const shown = [2, 99] as const;
const wish = [5, 105] as const;
/** One that TCGplayer shows as it is wanted. */
const there: Line = { was: wish };

type Work = Awaited<ReturnType<typeof taken>>;
/** The extension has taken these, and looked at how TCGplayer shows them. */
async function taken(bench: Bench, of: Extension, lines: readonly Line[] = [{}]) {
  const { numbers, body } = await takes(bench, of.connection, {
    listings: lines.map(({ is: [quantity, amountMinor] = wish, change }) => ({
      outcome: unknown,
      change: (n) => {
        const price = { currency: "USD", amountMinor };
        const draft = { channelListingId: onChannel(n), listingRevision: 1, quantity, price };
        return { payload: { kind: "draft", draft }, ...change };
      },
      linked: (n) => ({ external_listing_id: sku(n) }),
    })),
  });
  const members = lines.map(({ was = shown, is = wish, adds }, at): Row => {
    const n = numbers[at]!;
    const { operationId, attemptId, claimGeneration, desiredStateSequence } = body.outcomes[at]!;
    const isThere = was[0] === is[0] && was[1] === is[1];
    const more = adds === undefined ? (isThere ? null : is[0] - was[0]) : adds;
    return {
      operationId,
      attemptId,
      claimGeneration,
      desiredStateSequence,
      payloadDigest: print("payload"),
      externalListingId: sku(n),
      targetQuantity: is[0],
      targetPriceAmountMinor: is[1],
      externalKey: `product:${n}`,
      basisTotalQuantity: was[0],
      basisPriceAmountMinor: was[1],
      csvRow: more === null ? null : line(n, more, is[1]),
    };
  });
  return { ...of, numbers, reservationId: body.reservationId, outcomes: body.outcomes, members };
}
const line = (n: number, adds: number | string, price: number): Row => ({
  "TCGplayer Id": `${n}`,
  Condition: "Near Mint",
  "Add to Quantity": `${adds}`,
  "TCG Marketplace Price": (price / 100).toFixed(2),
});

const batch = (work: Work, members: readonly Row[] = work.members) =>
  digest({
    connectionId: named(work.connection),
    reservationId: work.reservationId,
    pairingId: work.pairing,
    members,
    composedRows: members.flatMap(({ csvRow }) => (csvRow ? [csvRow] : [])),
  });
const runOf = (work: Work) => `tcgplayer-staged-${batch(work)}`;
/** What it says before it writes the file. */
const upload = (work: Work, members: readonly Row[] = work.members, more: Row = {}) => ({
  reservationId: work.reservationId,
  seller: print("seller"),
  stagedRun: { batchDigest: batch(work, members), csvHeader: columns, members, ...more },
});
/** The same with something else of its first listing. */
const first = (work: Work, change: Row) => upload(work, [{ ...work.members[0]!, ...change }, ...work.members.slice(1)]);

const changes = ({ members }: Work) => members.filter(({ csvRow }) => csvRow !== null).length;
const found = (members: number) => ({ kind: "applied", counts: { preRows: 40, postRows: 41, members } });
const lost = (members: number) => ({
  kind: "outcome-unknown",
  reason: "member-projection-mismatch",
  counts: { preRows: 40, postRows: 41, members },
});
const onSale = (members: number) => ({ kind: "applied", counts: { postRows: 900, members, soldUnits: 1 } });
const notOnSale = (members: number) => ({
  kind: "outcome-unknown",
  reason: "quantity-mismatch",
  counts: { postRows: 900, members, soldUnits: 0 },
});

/** What it asks before that is put on sale. */
const move = (work: Work, more: Row = {}) => ({
  reservationId: work.reservationId,
  liveMove: { runId: runOf(work), stagedReadback: found(changes(work)), ...more },
});
/** How it ended. */
const end = (work: Work, toState: string, more: Row = {}, outcomes: readonly Row[] = work.outcomes) => ({
  reservationId: work.reservationId,
  outcomes,
  runSettlement: {
    runId: runOf(work),
    expectedRunRevision: 0,
    fromState: "awaiting-verification",
    toState,
    stagedReadback: null,
    verificationSnapshotId: null,
    verificationSnapshotGeneration: null,
    uploadAttemptedAt: null,
    uploadFileName: null,
    importSummary: null,
    ...more,
  },
});
const moved = { expectedRunRevision: 1, fromState: "awaiting-live-verification" } as const;
const areSold = (work: Work) =>
  work.outcomes.map((outcome, at) => ({ ...outcome, outcome: applied(sku(work.numbers[at]!)) }));
const sends = (work: Work, body: unknown) => reports(work.access, work.connection, body);

/** It begins, and nothing else of the connection does until it ends. */
async function begins(bench: Bench, name: string, work: Work, door: Door = "front") {
  await settles(bench, `${name} begins`, sends(work, upload(work)), door, 1);
  await align(bench);
}
/** It was not found in the Staged inventory, so it ends and another may begin. */
async function ends(bench: Bench, name: string, work: Work, door: Door = "front") {
  const body = end(work, "application-unknown", { stagedReadback: lost(changes(work)) });
  await settles(bench, `${name} ends`, sends(work, body), door, 1 + work.members.length);
  await align(bench);
}

/** An upload goes from one host to the other at every step. */
export async function ended(bench: Bench) {
  for (const [here, other] of [doors, ["back", "front"]] as const) {
    const of = await ready(bench, here);
    for (const [name, isMoved, isFound] of [
      ["an upload that is there", false, true],
      ["an upload that is not", false, false],
      ["an upload that is on sale", true, true],
      ["an upload that is not on sale", true, false],
    ] as const) {
      const work = await taken(bench, of, [{}, { was: [9, 200], is: [3, 105] }, there, { ...there, adds: 0 }]);
      await begins(bench, name, work, here);
      const again = upload(work);
      const turned = { stagedRun: again.stagedRun, seller: again.seller, reservationId: again.reservationId };
      for (const door of [here, other]) {
        await settles(bench, `${name} begins again`, sends(work, again), door);
        await settles(bench, `${name} begins in another order`, sends(work, turned), door);
        const less = upload(work, work.members.slice(0, 2));
        await says(bench, `${name} begins as another`, 409, stale, sends(work, less), door);
      }
      if (isMoved) {
        await settles(bench, `${name} may be`, sends(work, move(work)), other, 1);
        await align(bench);
        for (const door of [here, other])
          await says(bench, `${name} may be once`, 409, stale, sends(work, move(work)), door);
      }
      const all = work.members.length;
      const ending = () => {
        if (!isMoved && isFound) return end(work, "staged-applied", { stagedReadback: found(changes(work)) });
        if (!isMoved) return end(work, "application-unknown", { stagedReadback: lost(changes(work)) });
        if (isFound) return end(work, "applied", { ...moved, liveReadback: onSale(all) }, areSold(work));
        return end(work, "application-unknown", { ...moved, liveReadback: notOnSale(all) });
      };
      const body = ending();
      await settles(bench, `${name} ends`, sends(work, body), here, 1 + all);
      await align(bench);
      for (const door of [here, other]) {
        await settles(bench, `${name} ends again`, sends(work, body), door);
        const less = { reservationId: body.reservationId, outcomes: body.outcomes };
        await says(bench, `${name} ends without a run`, 409, mismatch, sends(work, less), door);
        await says(bench, `${name} begins after its end`, 409, stale, sends(work, again), door);
      }
      await alike(bench, `after ${name}, ${here}`);
    }
  }
}

/** Nothing is begun of what was not taken so, or what the file does not say. */
export async function unbegun(bench: Bench) {
  const of = await ready(bench);
  const work = await taken(bench, of, [{}, { was: [9, 200], is: [3, 105] }]);
  const [one, two] = work.members as readonly [Row, Row];
  const row = one.csvRow as Row;
  const n = work.numbers[0]!;
  const good = upload(work);
  for (const [name, body] of [
    ["another seller", { ...good, seller: print("another") }],
    ["a seller of no digest", { ...good, seller: "seller" }],
    ["something more", { ...good, more: 1 }],
    ["no file", { ...good, stagedRun: null }],
    ["more of a file", upload(work, work.members, { more: 1 })],
    ["another digest", upload(work, work.members, { batchDigest: print("another") })],
    ["no digest", upload(work, work.members, { batchDigest: "b" })],
    ["no listings", upload(work, [])],
    ["a file without a price", upload(work, work.members, { csvHeader: columns.slice(0, 3) })],
    ["a file with a column more", upload(work, work.members, { csvHeader: [...columns, "Rarity"] })],
    ["a file with a column twice", upload(work, work.members, { csvHeader: [...columns, "Condition"] })],
    ["a header that is none", upload(work, work.members, { csvHeader: [1] })],
    ["a line that adds more", first(work, { csvRow: line(n, 4, 105) })],
    ["a line that adds in another way", first(work, { csvRow: line(n, "+3", 105) })],
    ["a line at another price", first(work, { csvRow: line(n, 3, 106) })],
    ["a line of another condition", first(work, { csvRow: { ...row, Condition: "Damaged" } })],
    ["a line with a column less", first(work, { csvRow: { Condition: "Near Mint" } })],
    ["a line that is long", first(work, { csvRow: { ...row, "TCGplayer Id": "1".repeat(1_025) } })],
    ["no line for a change", first(work, { csvRow: null })],
    ["another card", first(work, { externalKey: "product:1" })],
    ["half a card", first(work, { basisTotalQuantity: 1.5 })],
    ["too many cards", first(work, { targetQuantity: 1_000_001 })],
    ["a price below nothing", first(work, { basisPriceAmountMinor: -1 })],
    ["a listing with something more", first(work, { more: 1 })],
  ] as const)
    await says(bench, `an upload of ${name}`, 400, invalid, sends(work, body), "front");
  for (const [name, body] of [
    ["less than was taken", upload(work, [one])],
    ["one listing twice", upload(work, [one, one])],
    ["what was never taken", { ...good, reservationId: "res-none" }],
    ["another change", first(work, { operationId: "another" })],
    ["a change twice", first(work, { operationId: two.operationId })],
    ["another try", first(work, { attemptId: "another" })],
    ["another claim", first(work, { claimGeneration: 2 })],
    ["another wish", first(work, { desiredStateSequence: 2 })],
    ["another digest of a change", first(work, { payloadDigest: print("another") })],
    ["another listing", first(work, { externalListingId: sku(1) })],
    ["another quantity", first(work, { targetQuantity: 6, csvRow: line(n, 4, 105) })],
    ["another price", first(work, { targetPriceAmountMinor: 106, csvRow: line(n, 3, 106) })],
  ] as const)
    await says(bench, `an upload of ${name}`, 409, stale, sends(work, body), "front");

  const connection = [named(of.connection)];
  const change = (table: string, set: string) =>
    table === links
      ? everywhere(bench, `UPDATE ${table} SET ${set} WHERE channel_listing_id = $1`, [onChannel(n)])
      : everywhere(bench, `UPDATE ${table} SET ${set} WHERE operation_id = $1`, [one.operationId]);
  for (const door of doors) {
    for (const [name, table, set, back] of [
      ["what it had too long", operations, `claimed_until = '${ago(minute)}'`, `claimed_until = '${ago(-hour)}'`],
      ["what another took", operations, "claim_owner_id = 'another'", `claim_owner_id = '${of.pairing}'`],
      ["what the seller took", operations, "claimant_kind = 'manual'", "claimant_kind = 'connector'"],
      ["what is wanted otherwise", links, "last_desired_state_sequence = 2", "last_desired_state_sequence = 1"],
      ["what is blocked", links, "publish_state = 'blocked'", "publish_state = 'published'"],
      ["what is not linked", links, "external_listing_id = NULL", `external_listing_id = '${sku(n)}'`],
    ] as const) {
      await change(table, set);
      await says(bench, `an upload of ${name}`, 409, stale, sends(work, good), door);
      await change(table, back);
    }
    const bindings = "channel_tcgplayer_seller_bindings";
    await everywhere(bench, `UPDATE ${bindings} SET connection_id = 'another' WHERE connection_id = $1`, connection);
    await says(bench, "a seller nobody knows", 400, invalid, sends(work, good), door);
    await everywhere(bench, `UPDATE ${bindings} SET connection_id = $1 WHERE connection_id = 'another'`, connection);

    const [run, its] = uploaded(of.connection, 1, 1, [2, 5, 99], "moving");
    for (const side of sides) {
      const db = bench.databases.on(side, context);
      await insert(db, runs, run);
      await insert(db, "channel_sync_run_rows", its);
    }
    await says(bench, "an upload beside another", 409, stale, sends(work, good), door);
    for (const table of ["channel_sync_run_rows", runs])
      await everywhere(bench, `DELETE FROM ${table} WHERE run_id = $1`, [run.run_id]);
  }
  await alike(bench, "after every upload that was not begun");
  await begins(bench, "the upload at last", work);
  const more = await taken(bench, of);
  await says(bench, "an upload beside it", 409, stale, sends(more, upload(more)), "back");
  await alike(bench, "after the upload at last");
}

/** A quantity does not go up while a sale may be missing, and what was seen of it is kept. */
export async function raised(bench: Bench) {
  const waits = async (name: string, work: Work, right: string) => {
    for (const side of sides) {
      const { rows } = await bench.databases.on(side, context).query<{ stands: string }>(
        `SELECT string_agg(concat_ws(' ', coalesce(last_rejection_code, 'none'), shown_quantity, 'at',
            shown_price_amount_minor), ', ' ORDER BY operation_id) AS stands
          FROM ${operations} WHERE reservation_id = $1`,
        [work.reservationId],
      );
      const stands = rows[0]?.stands;
      bench.compare.note(`${name}, ${side}`, stands === right ? null : `is ${stands}, not ${right}`);
    }
  };
  const lower: Line = { was: [9, 200], is: [3, 105] };
  for (const door of doors) {
    const of = await ready(bench, door, false);
    const both = await taken(bench, of, [{}, lower]);
    const no = (name: string, work: Work) => says(bench, name, 400, invalid, sends(work, upload(work)), door);
    await no("a higher quantity without sales", both);
    await waits("what was seen of it", both, "staged-raise-recheck 2 at 99, staged-raise-recheck 9 at 200");
    await no("a higher quantity without sales again", both);

    const low = await taken(bench, of, [lower, there, { was: [5, 200] }]);
    await begins(bench, "no higher quantity", low, door);
    await settles(bench, "no higher quantity goes on sale", sends(low, move(low)), door, 1);
    await align(bench);
    const all = low.members.length;
    const body = end(low, "applied", { ...moved, liveReadback: onSale(all) }, areSold(low));
    await settles(bench, "no higher quantity ends", sends(low, body), door, 1 + all);
    await align(bench);

    await sells(bench, of.connection);
    const n = both.numbers[0]!;
    let orders = 0;
    const orderOf = async (lines: readonly Row[] | null, state = "pending") => {
      orders += 1;
      const order = `${of.connection}-${orders}`;
      for (const side of sides)
        await insert(bench.databases.on(side, context), "channel_order_observations", {
          provider_event_id: `raise:${order}`,
          connection_id: named(of.connection),
          account_id: accounts.owner,
          sequence: orders,
          order_reference: order,
          record: lines && { kind: "order", lines },
          state,
          received_at: ago(hour),
        });
      const over = "UPDATE channel_order_observations SET state = 'completed' WHERE order_reference = $1";
      return () => everywhere(bench, over, [order]);
    };
    for (const [name, lines] of [
      ["an order of it", [{ skuId: `${n}` }]],
      ["an order nobody can read", null],
      ["an order of something without a SKU", [{ skuId: null }]],
    ] as const) {
      const done = await orderOf(lines);
      await no(`a higher quantity beside ${name}`, both);
      await done();
    }
    await orderOf([{ skuId: "70" }]);
    const once = await taken(bench, of, [{ change: { no_raise_claim_generation: 1 } }]);
    await no("a higher quantity that had to wait", once);
    await begins(bench, "a higher quantity at last", both, door);
    const done = await orderOf([{ skuId: `${n}` }], "gap");
    await says(bench, "a higher quantity on sale", 409, stale, sends(both, move(both)), door);
    // What was begun was let through then.
    await settles(bench, "a higher quantity begins again", sends(both, upload(both)), door);
    await done();
    await settles(bench, "a higher quantity on sale at last", sends(both, move(both)), door, 1);
    await align(bench);
  }
  await alike(bench, "after every quantity that had to wait");
}

/** A line may add less by what an upload of ours left waiting in the Staged inventory. */
export async function leftovers(bench: Bench) {
  for (const door of doors) {
    const of = await ready(bench, door);
    for (const [name, units, seen, fits] of [
      ["nothing of ours", null, "staged", false],
      ["an upload that was seen", [2, 5, 99], "staged", true],
      ["an upload that was not", [2, 5, 99], "nothing", true],
      ["an upload that is on sale", [2, 5, 99], "live", false],
      ["an upload of more", [2, 6, 99], "staged", false],
      ["an upload at another price", [2, 5, 98], "staged", false],
    ] as const) {
      const work = await taken(bench, of, [{ adds: 0 }]);
      if (units) {
        const n = work.numbers[0]!;
        const [run, row] = uploaded(of.connection, n, n, units, seen);
        for (const side of sides) {
          await insert(bench.databases.on(side, context), runs, run);
          await insert(bench.databases.on(side, context), "channel_sync_run_rows", row);
        }
      }
      if (fits) {
        await begins(bench, `a line after ${name}`, work, door);
        await ends(bench, `a line after ${name}`, work, door);
      } else await says(bench, `a line after ${name}`, 400, invalid, sends(work, upload(work)), door);
    }
  }
  await alike(bench, "after what was left waiting");
}

/** Nothing is put on sale that was not found, or is not wanted so any more. */
export async function unmoved(bench: Bench) {
  for (const door of doors) {
    const of = await ready(bench, door);
    const work = await taken(bench, of, [{}, there]);
    const no = (name: string, more: Row = {}) => says(bench, name, 409, stale, sends(work, move(work, more)), door);
    await no("what was never begun");
    await begins(bench, "an upload", work, door);
    await no("another upload", { runId: "another" });
    await no("what was found of more", { stagedReadback: found(2) });
    for (const [name, more] of [
      ["what was not found", { stagedReadback: lost(1) }],
      ["what somebody else changed", { stagedReadback: { ...found(1), kind: "basis-diverged" } }],
      ["what was found of nothing", { stagedReadback: null }],
      ["what was found with more", { stagedReadback: { ...found(1), more: 1 } }],
      ["an upload of no name", { runId: "" }],
      ["an upload with more", { more: 1 }],
    ] as const)
      await says(bench, name, 400, invalid, sends(work, move(work, more)), door);

    const [one] = work.members as readonly [Row];
    const ofIt = {
      [links]: ["channel_listing_id", onChannel(work.numbers[0]!)],
      [runs]: ["run_id", runOf(work)],
      [operations]: ["operation_id", one.operationId],
    } as const;
    const [over, later] = [ago(minute), ago(-hour)];
    for (const [name, table, set, back] of [
      ["what is wanted otherwise", links, "last_desired_state_sequence = 2", "last_desired_state_sequence = 1"],
      ["what is blocked", links, "publish_state = 'blocked'", "publish_state = 'published'"],
      ["what it had too long", operations, `claimed_until = '${over}'`, `claimed_until = '${later}'`],
      ["another try", operations, "attempt_id = 'another'", `attempt_id = '${String(one.attemptId)}'`],
      ["a run that is over", runs, `lease_expires_at = '${over}'`, `lease_expires_at = '${later}'`],
      ["a run of another", runs, "claimant_id = 'another'", `claimant_id = '${of.pairing}'`],
    ] as const) {
      const [key, id] = ofIt[table];
      await everywhere(bench, `UPDATE ${table} SET ${set} WHERE ${key} = $1`, [id]);
      await no(name);
      await everywhere(bench, `UPDATE ${table} SET ${back} WHERE ${key} = $1`, [id]);
    }
    await alike(bench, `after nothing was put on sale, ${door}`);
    await settles(bench, "what may be on sale at last", sends(work, move(work)), door, 1);
    await align(bench);
  }
  await alike(bench, "after all of it may be on sale");
}

/** An upload ends by what was found of it, or when nobody can look any more. */
export async function unended(bench: Bench) {
  for (const door of doors) {
    const of = await ready(bench, door);
    const work = await taken(bench, of, [{}, there]);
    const no = (name: string, status: number, body: Row, sent: unknown) =>
      says(bench, name, status, body, sends(work, sent), door);
    const isThere = { stagedReadback: found(1) };
    await no("what was never begun", 409, stale, end(work, "staged-applied", isThere));
    await begins(bench, "an upload", work, door);
    for (const [name, more] of [
      ["another upload", { runId: "another" }],
      ["another revision", { expectedRunRevision: 1 }],
      ["another state", { fromState: "awaiting-live-verification" }],
    ] as const)
      await no(name, 409, stale, end(work, "staged-applied", { ...isThere, ...more }));
    const [one, two] = work.outcomes as readonly [Row, Row];
    for (const [name, outcomes] of [
      ["a part of it", [one]],
      ["one twice", [one, one]],
      ["another try", [{ ...one, attemptId: "another" }, two]],
      ["another wish", [{ ...one, desiredStateSequence: 2 }, two]],
      ["a hold", [{ ...one, outcome: abandoned("staged-batch") }, two]],
    ] as const)
      await no(name, 409, mismatch, end(work, "staged-applied", isThere, outcomes));
    for (const [name, to, more] of [
      ["what was found of more", "staged-applied", { stagedReadback: found(2) }],
      ["what was found, as lost", "application-unknown", isThere],
      ["what was lost, as found", "staged-applied", { stagedReadback: lost(1) }],
      ["what another changed", "application-unknown", { stagedReadback: { ...found(1), kind: "basis-diverged" } }],
      ["what nobody looked for yet", "application-unknown", {}],
      ["what is on sale before it may be", "application-unknown", { liveReadback: notOnSale(2) }],
      ["something more", "staged-applied", { ...isThere, more: 1 }],
      ["a state nobody knows", "sold", isThere],
      ["half a revision", "staged-applied", { ...isThere, expectedRunRevision: 0.5 }],
      ["a reading that is none", "staged-applied", { stagedReadback: {} }],
    ] as const)
      await no(name, 400, invalid, end(work, to, more));
    await no("no end of it", 400, invalid, { ...end(work, "staged-applied"), runSettlement: null });
    const unavailable = { code: "unavailable" };
    await no("what was sold before it may be", 503, unavailable, end(work, "staged-applied", isThere, areSold(work)));
    const given = work.outcomes.map((outcome) => ({ ...outcome, outcome: abandoned("released") }));
    await no("what was given back", 503, unavailable, end(work, "staged-applied", isThere, given));
    await alike(bench, `after what did not end, ${door}`);

    const isOver = [work.reservationId, ago(minute)];
    const lapses = () =>
      everywhere(bench, `UPDATE ${runs} SET lease_expires_at = $2 WHERE reservation_id = $1`, isOver);
    if (door === "front") {
      await lapses();
      await everywhere(bench, `UPDATE ${operations} SET claimed_until = $2 WHERE reservation_id = $1`, isOver);
      const body = end(work, "application-unknown");
      await settles(bench, "what nobody can look for any more", sends(work, body), door, 3);
      await align(bench);
      continue;
    }
    await settles(bench, "what may be on sale", sends(work, move(work)), door, 1);
    await align(bench);
    for (const [name, to, more] of [
      ["what is on sale of less", "applied", { liveReadback: onSale(1) }],
      ["what is on sale, as unknown", "application-unknown", { liveReadback: onSale(2) }],
      ["what is staged and on sale", "application-unknown", { ...isThere, liveReadback: notOnSale(2) }],
      ["what nobody looked for on sale", "application-unknown", {}],
      ["what was only staged", "application-unknown", { stagedReadback: lost(1) }],
      ["a reading of nothing on sale", "application-unknown", { liveReadback: null }],
    ] as const) {
      const outcomes = to === "applied" ? areSold(work) : work.outcomes;
      await no(name, 400, invalid, end(work, to, { ...moved, ...more }, outcomes));
    }
    await lapses();
    const body = end(work, "application-unknown", moved);
    await settles(bench, "what nobody can look for on sale any more", sends(work, body), door, 3);
    await align(bench);
  }
  await alike(bench, "after what ended late");
}

/** Every step is kept whole, or nothing of it. */
export async function unanswered(bench: Bench) {
  for (const door of doors) {
    const of = await ready(bench, door);
    const work = await taken(bench, of, [{}, there]);
    const receipts = "channel_outbound_reservation_settlements";
    for (const [name, body, events, tables, writes] of [
      [
        "an upload",
        upload(work),
        1,
        [runs, "channel_sync_run_rows", links, "channel_order_absorption"],
        [`INSERT ON ${runs}`, "INSERT ON channel_sync_run_rows", "INSERT ON event_store_events"],
      ],
      ["a move", move(work), 1, [runs, links], [`UPDATE ON ${runs}`, "INSERT ON event_store_events"]],
      [
        "an end",
        end(work, "applied", { ...moved, liveReadback: onSale(2) }, areSold(work)),
        3,
        [receipts, runs],
        [`UPDATE ON ${runs}`, `INSERT ON ${receipts}`, "INSERT ON event_store_events"],
      ],
    ] as const) {
      const ask = sends(work, body);
      const fails = (when: string) => says(bench, `${name} ${when}`, 503, { code: "unavailable" }, ask, door);
      for (const table of tables) await held.away(bench, context, table, () => fails(`without ${table}`));
      for (const write of writes) {
        const caught = { table: write.split(" ").at(-1)!, on: `BEFORE ${write}`, when: "true" };
        const undo = await Promise.all(sides.map((side) => trap(bench.databases.on(side, context), true, caught)));
        await fails(`when nobody may ${write}`);
        for (const drop of undo) await drop();
      }
      await alike(bench, `after nothing was kept of ${name}, ${door}`);
      await settles(bench, `${name} at last`, ask, door, events);
      await align(bench);
    }
  }
  await alike(bench, "after all of it was kept");
}

/** Each step from several places at once is done once. */
export async function races(bench: Bench) {
  const of = await ready(bench);
  const work = await taken(bench, of, [{}, there]);
  const many = async (name: string, body: unknown, right: number) => {
    const ask = sends(work, body);
    const all = await Promise.all(Array.from({ length: 6 }, () => bench.compare.ask(ask)));
    for (const side of sides) {
      const statuses = all.map((answers) => answers[side].status);
      const isRight = statuses.filter((status) => status === 200).length === right;
      const isOdd = statuses.some((status) => status !== 200 && status !== 409);
      bench.compare.note(`${name}, ${side}`, isRight && !isOdd ? null : `is ${statuses.join(", ")}`);
    }
    await align(bench);
  };
  await many("an upload at once", upload(work), 6);
  await many("a move at once", move(work), 1);
  await many("an end at once", end(work, "applied", { ...moved, liveReadback: onSale(2) }, areSold(work)), 6);
  const events = "SELECT count(*) FROM event_store_events WHERE stream_id = $1";
  const told = await count(bench, events, [`channels.tcgplayer-sync-run-${runOf(work)}`]);
  bench.compare.note("the events of it", told === 3 ? null : `are ${told}`);
  await alike(bench, "after everything at once");
}

/** What is of an upload and something else goes on as it came. */
export async function relayed(bench: Bench) {
  const of = await ready(bench);
  const work = await taken(bench, of);
  await begins(bench, "an upload", work);
  const isThere = { stagedReadback: found(1) };
  for (const [name, status, body] of [
    ["an end without its run", 409, { reservationId: work.reservationId, outcomes: work.outcomes }],
    ["an end of a run without a name", 409, end(work, "staged-applied", { ...isThere, runId: " " })],
    ["an end with a file of the seller", 400, end(work, "staged-applied", { ...isThere, uploadFileName: "a.csv" })],
  ] as const)
    await bench.compare.same(name, status, sends(work, body), { relayed: true });
  await align(bench);
  await alike(bench, "after everything that went on");
  await ends(bench, "the upload", work);
  await alike(bench, "after its end");
}
