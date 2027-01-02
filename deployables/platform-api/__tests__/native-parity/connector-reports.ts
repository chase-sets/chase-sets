import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { forgotten, withdrawn } from "./channels-closures";
import { later as anotherWish, wanted } from "./channels-answers";
import { alike as settled, wished } from "./channels-endings";
import { canonical } from "./channels-manual";
import { named, onChannel, print, type Row } from "./channels-words";
import { align, context, doors, everywhere, stored } from "./channels-writes";
import { trap } from "./collections-failures";
import type { AskOf, Door } from "./compare";
import { takesOther } from "./connector-claims";
import * as held from "./connector-pairing";
import { granted, oauth, paired, past, type Both } from "./connector-pairing";
import { exported as shown, sku, uploaded } from "./connector-policy";
import { sides, type Side } from "./databases";
import { ago, hour, minute } from "./times";

const transport = "channels.connector-transport";

export const reports =
  (access: Both, connection: number | string, body: unknown, more: Readonly<Record<string, string>> = {}): AskOf =>
  (side) => ({
    method: "POST",
    path: `${oauth}/connections/${typeof connection === "number" ? named(connection) : connection}/report`,
    headers: { authorization: `Bearer ${access[side]}`, ...more },
    body,
  });

const exported = "channel_live_export_operations";
const marked = "channel_tracking_writeback_operations";
/** What both sides have stored of all this. */
export async function alike(bench: Bench, when: string) {
  await held.alike(bench, when);
  await settled(bench, when);
  for (const table of [exported, marked])
    await bench.compare.rows(
      `${table}, ${when}`,
      (side: Side) => bench.databases.on(side, context),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY operation_id`,
    );
}

/** A report is taken, and this many events are stored of it. */
export async function settles(bench: Bench, name: string, ask: AskOf, door: Door, events = 0) {
  const whole = `${name}, ${door}`;
  const before = await stored(bench);
  const { native } = await bench.compare.same(whole, 200, ask, { door });
  bench.compare.note(whole, native.text === "{}" ? null : `says ${native.text}`);
  const more = (await stored(bench)) - before;
  bench.compare.note(whole, more === events ? null : `is ${more} events, not ${events}`);
}
export async function says(bench: Bench, name: string, status: number, body: Row, ask: AskOf, door: Door) {
  const whole = `${name}, ${door}`;
  const before = await stored(bench);
  const { native } = await bench.compare.same(whole, status, ask, { door });
  const right = JSON.stringify(body);
  bench.compare.note(whole, native.text === right ? null : `says ${native.text}, not ${right}`);
  const more = (await stored(bench)) - before;
  bench.compare.note(whole, more === 0 ? null : `is ${more} events`);
}
export const refused = (reason: string) => ({ code: "report-refused", reason });
export const mismatch = refused("reservation-membership-mismatch");

let last = 12_000;
const next = () => (last += 1);
type OfIt = Row | ((n: number) => Row);
const ofIt = (row: OfIt | undefined, n: number) => (typeof row === "function" ? row(n) : row);
type Listing = Readonly<{
  outcome: Row;
  change?: OfIt;
  linked?: OfIt;
  next?: "waits" | "is known";
  /** What stops the listing's lane already. */
  lane?: string;
}>;
type Order = Readonly<{ outcome: Row; kind?: "tracking-writeback" | "ship-without-tracking" }>;
type Work = Readonly<{ listings?: readonly Listing[]; orders?: readonly Order[]; exports?: Row; change?: Row }>;
const kinds = {
  "tracking-writeback": "tcgplayer-tracking-writeback",
  "ship-without-tracking": "tcgplayer-ship-without-tracking",
} as const;
export const digest = (value: unknown) => print(JSON.stringify(canonical(value)));

/** The pairing has taken all this, and this is what it says of it. */
export async function takes(bench: Bench, connection: number, { listings = [], orders = [], exports, change }: Work) {
  const reservationId = `res-report-${next()}`;
  const taken = {
    status: "in-flight",
    revision: 2,
    claimant_kind: "connector",
    claim_owner_id: "whoever is paired",
    reservation_id: reservationId,
    claimed_until: ago(-hour),
    claim_generation: 1,
    first_claimed_at: ago(minute),
    attempt_count: 1,
    ...change,
  };
  const outcomes: Row[] = [];
  const numbers: number[] = [];
  for (const { outcome, change: own, linked, next: after, lane } of listings) {
    const n = next();
    numbers.push(n);
    const [operationId, attemptId] = [id("cop", n), `try-${n}`];
    await wished(bench, connection, n, {
      next: after,
      linked: ofIt(linked, n),
      change: { ...taken, operation_id: operationId, attempt_id: attemptId, ...ofIt(own, n) },
    });
    if (lane !== undefined)
      await everywhere(
        bench,
        `UPDATE channel_outbound_lanes SET blocked_operation_id = $2, blocked_reason = 'outcome-unknown', blocked_at = $3
          WHERE channel_listing_id = $1`,
        [onChannel(n), lane, ago(hour)],
      );
    outcomes.push({ operationId, attemptId, claimGeneration: 1, desiredStateSequence: 1, outcome });
  }
  for (const { outcome, kind = "tracking-writeback" } of orders) {
    const n = next();
    const [operationKind, attemptKey, attemptId] = [kinds[kind], `label-${n}`, `try-${n}`];
    const operationId = `ctw_${print(`${operationKind}\0${named(connection)}\0${attemptKey}`).slice(0, 40)}`;
    const payload = {
      kind,
      version: 1,
      connectionId: named(connection),
      packageId: `package-${n}`,
      recordId: `record-${n}`,
      externalOrderReference: `order-${n}`,
      providerKey: "tcgplayer",
      ...(kind === "tracking-writeback" && { carrier: "USPS", trackingIdentifier: `9400${n}`, publicUrl: null }),
      labelReference: `label-${n}`,
      attemptKey,
      shippedMessage: null,
    };
    for (const side of sides)
      await insert(bench.databases.on(side, context), marked, {
        operation_id: operationId,
        connection_id: payload.connectionId,
        tenant_id: "tnt_identity",
        seller_account_id: accounts.owner,
        package_id: payload.packageId,
        record_id: payload.recordId,
        external_order_reference: payload.externalOrderReference,
        operation_kind: operationKind,
        payload,
        payload_digest: digest(payload),
        enqueued_at: ago(2 * hour),
        ...taken,
        attempt_id: attemptId,
      });
    outcomes.push({
      operationKind,
      operationId,
      attemptId,
      claimGeneration: 1,
      recordId: payload.recordId,
      payloadDigest: digest(payload),
      outcome,
    });
  }
  if (exports) {
    const generation = next();
    const own = print(`live-export\0${named(connection)}\0${generation}`).slice(0, 40);
    const exportId = `cxpl_${own}`;
    const payload = {
      kind: "live-export",
      version: 1,
      connectionId: named(connection),
      exportId,
      scheduleGeneration: generation,
      parserProfile: {
        id: "tcgplayer-live-export/v1",
        headerSha256: "bc90276b42c802563f2cc025d4e87b9123a3fdb4b84d85e7ae8a46db64121bcc",
      },
      limits: { maxBytes: 33_554_432, maxRecords: 100_000 },
      bounds: { fetchTimeoutMs: 60_000, postTimeoutMs: 10_000, reportTimeoutMs: 10_000, budgetMs: 110_000 },
    };
    for (const side of sides)
      await insert(bench.databases.on(side, context), exported, {
        operation_id: `cxp_${own}`,
        connection_id: payload.connectionId,
        operation_kind: "tcgplayer-live-export",
        export_id: exportId,
        schedule_generation: generation,
        payload,
        payload_digest: digest(payload),
        enqueued_at: ago(2 * hour),
        ...taken,
        attempt_id: `try-${generation}`,
      });
    outcomes.push({
      operationKind: "tcgplayer-live-export",
      operationId: `cxp_${own}`,
      attemptId: `try-${generation}`,
      claimGeneration: 1,
      exportId,
      payloadDigest: digest(payload),
      outcome: exports.kind === "abandoned" ? exports : { ...exports, exportId },
    });
  }
  for (const table of ["channel_outbound_operations", marked, exported])
    await everywhere(
      bench,
      `UPDATE ${table} SET claim_owner_id = pairing_id FROM channel_connector_pairings pairing
        WHERE reservation_id = $1 AND claim_owner_id = 'whoever is paired'
          AND pairing.connection_id = ${table}.connection_id AND pairing.state = 'paired'`,
      [reservationId],
    );
  await align(bench);
  return { numbers, body: { reservationId, outcomes } };
}

export const applied = (externalListingId = "tcgplayer:4:1:9:Near Mint", more: Row = {}) => ({
  kind: "applied",
  result: { kind: "succeeded", externalListingId, ...more },
});
const rejected = (code: string) => ({ kind: "rejected", code });
export const unknown = { kind: "outcome-unknown" };
export const abandoned = (reason: string) => ({ kind: "abandoned", reason });
const whole = (more: Row = {}) => ({
  kind: "live-export-complete",
  fileSha256: "b".repeat(64),
  capturedAt: "2026-12-31T10:00:00.000Z",
  parsedRowCount: 12,
  externalReference: "file 1",
  ...more,
});
const code = (last_rejection_code: string, staged_hold_count = 0) => ({ last_rejection_code, staged_hold_count });

/** What became of each listing's change is told once, whichever host is asked again. */
export async function listings(bench: Bench) {
  await withdrawn(bench, transport);
  await forgotten();
  for (const [here, there] of [doors, ["back", "front"]] as const) {
    const { connection, access } = await paired(bench, here);
    const many: readonly Listing[] = [
      { outcome: applied() },
      { outcome: applied("tcgplayer:4:2:9:Near Mint", { externalOfferId: "offer", providerRevision: "7" }) },
      { outcome: applied(), linked: { external_listing_id: null } },
      { outcome: applied(), next: "is known" },
      { outcome: applied(), next: "waits" },
      // It went out below the quantity that is wanted.
      { outcome: applied(), change: { sent_claim_generation: 1, sent_payload: { draft: { quantity: 2 } } } },
      {
        outcome: applied(),
        change: {
          sent_claim_generation: 1,
          sent_payload: { draft: { quantity: 2, price: { amountMinor: 150 } } },
        },
        next: "waits",
      },
      ...["validation", "authorization", "rate-limited", "provider-unavailable", "conflict", "not-found"].map(
        (reason) => ({ outcome: rejected(reason) }),
      ),
      { outcome: rejected("validation"), next: "waits" },
      { outcome: unknown },
      { outcome: unknown, next: "is known" },
      { outcome: unknown, change: code("staged-batch", 2) },
      { outcome: abandoned("released") },
      { outcome: abandoned("superseded-basis"), change: code("staged-absent", 2) },
      { outcome: abandoned("claimant-cancelled"), next: "waits" },
    ];
    const { body } = await takes(bench, connection, { listings: many });
    const before = await stored(bench);
    await bench.compare.same(`many listings, ${here}`, 200, reports(access, connection, body), { door: here });
    const events = (await stored(bench)) - before;
    bench.compare.note(`many listings, ${here}`, events > 0 ? null : "are told of to nobody");
    await align(bench);
    const again = { ...body, outcomes: body.outcomes.map((one) => Object.fromEntries(Object.entries(one).reverse())) };
    for (const door of [here, there]) {
      await settles(bench, "the same again", reports(access, connection, body), door);
      await settles(bench, "the same in another order", reports(access, connection, again), door);
      const other = { ...body, outcomes: body.outcomes.slice(1) };
      await says(bench, "less of it", 409, mismatch, reports(access, connection, other), door);
      const turned = { ...body, outcomes: [...body.outcomes].reverse() };
      await says(bench, "the other way around", 409, mismatch, reports(access, connection, turned), door);
    }
    await alike(bench, `after many listings, ${here}`);
  }
}

/** What was handed back waits for as long as TCGplayer's Staged inventory gave reason to. */
export async function returned(bench: Bench) {
  const { connection, access } = await paired(bench);
  const reasons = [
    ["a hold", "staged-batch", null, "staged-batch 1 in 5"],
    ["the same hold", "staged-batch", ["staged-batch", 1], "staged-batch 2 in 10"],
    ["another hold", "staged-absent", ["staged-batch", 5], "staged-absent 1 in 5"],
    ["a hold for long", "staged-changed", ["staged-changed", 11], "staged-changed 12 in 360"],
    ["a hold for longer", "staged-changed", ["staged-changed", 12], "staged-changed 12 in 360"],
    ["a full file", "staged-overflow", null, "staged-overflow 1 in 1440"],
    ["a full file for long", "staged-overflow", ["staged-overflow", 5], "staged-overflow 6 in 10080"],
    ["what is not linked", "staged-unlinked", null, "staged-unlinked 1 in 60"],
    ["what is there already", "staged-satisfied", ["staged-satisfied", 2], "staged-satisfied 3 in 240"],
    ["what the seller sees to", "staged-session", null, "staged-session 1 in 5"],
    ["what is checked again", "staged-batch", ["staged-raise-recheck", 3], "none 0 in 0"],
  ] as const satisfies readonly (readonly [string, string, readonly [string, number] | null, string])[];
  const { numbers, body } = await takes(bench, connection, {
    listings: [
      ...reasons.map(([, reason, before]) => ({
        outcome: abandoned(reason),
        change: before ? code(before[0], before[1]) : {},
      })),
      { outcome: abandoned("staged-batch"), next: "waits" as const },
    ],
  });
  await settles(bench, "what was handed back", reports(access, connection, body), "front");
  for (const [index, [name, , , right]] of reasons.entries())
    for (const side of sides) {
      const { rows } = await bench.databases.on(side, context).query<{ stands: string }>(
        `SELECT concat_ws(' ', coalesce(last_rejection_code, 'none'), staged_hold_count, 'in',
            greatest(0, round(extract(epoch FROM next_attempt_at - clock_timestamp()) / 60))) AS stands
          FROM channel_outbound_operations WHERE operation_id = $1`,
        [id("cop", numbers[index]!)],
      );
      bench.compare.note(`${name}, ${side}`, rows[0]?.stands === right ? null : `is ${rows[0]?.stands}, not ${right}`);
    }

  // The seller signed in again while the extension had it.
  const signedIn = await takes(bench, connection, {
    listings: [
      { outcome: abandoned("staged-session"), change: code("staged-session", 4) },
      { outcome: abandoned("staged-signIn"), change: code("staged-session", 4) },
    ],
  });
  await held.changed(
    bench,
    connection,
    `session_recovered_reservations = ARRAY['another', '${signedIn.body.reservationId}']`,
  );
  await settles(bench, "what was handed back since", reports(access, connection, signedIn.body), "front");
  const mixed = await takes(bench, connection, {
    listings: [{ outcome: abandoned("staged-batch") }, { outcome: unknown }],
  });
  await says(bench, "a hold beside what was sent", 409, mismatch, reports(access, connection, mixed.body), "front");
  await alike(bench, "after everything that was handed back");
}

type Stands = "found" | "waits" | "gone";
type Met = Readonly<{
  /** How the newest export has it, or null where it does not. */
  row?: Row | null;
  /** What an upload for it was, and how long ago that wrote anything. */
  wrote?: readonly [seen: "nothing" | "staged" | "moving" | "live", ago: number];
  /** Its change was told of as another wish before, so its link takes nothing more from it. */
  refused?: true;
}> &
  Omit<Listing, "outcome">;
/** TCGplayer shows these as somebody wants them, each for its own price, but for what is told of the export. */
async function exports(bench: Bench, connection: number, generation: number, rows: readonly Row[], of: Row = {}) {
  const snapshot = {
    snapshot_id: `place-${connection}-${String(of.surface ?? "live")}-${generation}`,
    captured_at: ago(hour),
    captured_at_source: "connector-captured",
    surface: "live",
    ...of,
  };
  const row = (n: number, at: number) => ({ ...shown(connection, generation, n, at), ...snapshot });
  const { snapshot_generation, connection_id, provider_key, ingested_at } = row(0, 2);
  const store = async (table: string, one: Row) => {
    for (const side of sides) await insert(bench.databases.on(side, context), table, one);
  };
  await store("channel_inventory_snapshots", {
    ...snapshot,
    snapshot_generation,
    connection_id,
    provider_key,
    ingested_at,
    parsed_row_count: rows.length,
    completeness: "unverified",
  });
  for (const [at, { n, ...own }] of rows.entries())
    await store("channel_inventory_snapshot_rows", { ...row(Number(n), at + 2), ...own });
}
const asWanted = (n: number): Row => ({ n, total_quantity: 3, price_amount_minor: 1_000 + n });
const ofKind = (n: number, over = false): Row => {
  const price = { amountMinor: 1_000 + n, currency: "USD" };
  const change = { channelListingId: onChannel(n), listingRevision: 1 };
  return over
    ? {
        operation_kind: "delist",
        payload: {
          kind: "delist",
          delist: { ...change, lastPublishedPrice: price, lastPublishedQuantity: 3, delistReasons: ["sold-out"] },
        },
      }
    : { payload: { kind: "draft", draft: { ...change, title: "Card", price, quantity: 3 } } };
};
/** What a listing the extension found already as it is wanted became, on both sides. */
async function became(bench: Bench, name: string, n: number, right: Stands) {
  for (const side of sides) {
    const { rows } = await bench.databases.on(side, context).query<{ stands: string }>(
      `SELECT CASE WHEN status = 'succeeded' AND in_place_at IS NOT NULL THEN 'found'
          WHEN status = 'pending' AND in_place_at IS NULL THEN 'waits' ELSE status END AS stands
        FROM channel_outbound_operations WHERE operation_id = $1`,
      [id("cop", n)],
    );
    const stands = rows[0]?.stands ?? "gone";
    bench.compare.note(`${name}, ${side}`, stands === right ? null : `${stands}, not ${right}`);
  }
}
const already = abandoned("staged-satisfied");

/** A listing that is already as it is wanted is done once an export shows it so, and nothing was uploaded for it since. */
export async function inPlace(bench: Bench) {
  const elsewhere = 29_999;
  const ahead = 5 * minute;
  const cases: readonly (readonly [name: string, right: Stands, met: Met])[] = [
    ["as it is wanted", "found", {}],
    ["in another quantity", "waits", { row: { total_quantity: 4 } }],
    ["for another price", "waits", { row: { price_amount_minor: 1 } }],
    ["for no price", "waits", { row: { price_amount_minor: null, price_amount_text: "" } }],
    ["with something that waits there", "waits", { row: { pending_quantity_delta: 1 } }],
    ["that the export does not have", "waits", { row: null }],
    ["in another condition", "waits", { linked: (n) => ({ external_listing_id: sku(n, "Damaged") }) }],
    [
      "without a condition",
      "found",
      { linked: (n) => ({ external_listing_id: sku(n, "") }), row: { condition_text: null } },
    ],
    ["linked to nothing", "waits", { linked: { external_listing_id: null } }],
    ["linked to what is no listing", "waits", { linked: { external_listing_id: "product:5" } }],
    ["linked to another", "waits", { linked: { external_listing_id: sku(elsewhere) } }],
    ["sold out, and there too", "found", { change: (n) => ofKind(n, true), row: { total_quantity: 0 } }],
    ["sold out, and not there", "waits", { change: (n) => ofKind(n, true) }],
    ["uploaded since", "waits", { wrote: ["nothing", minute] }],
    ["uploaded to Staged since", "waits", { wrote: ["staged", minute] }],
    ["put on sale since", "waits", { wrote: ["live", minute] }],
    ["on its way to be on sale", "waits", { wrote: ["moving", minute] }],
    ["uploaded as its clock may say", "waits", { wrote: ["live", hour + ahead - minute] }],
    ["uploaded before", "found", { wrote: ["live", hour + ahead + minute] }],
    ["uploaded before and never seen", "found", { wrote: ["nothing", 4 * hour] }],
    ["wanted otherwise since, by no change yet", "found", { next: "is known" }],
    ["with another change that waits", "gone", { next: "waits" }],
    ["whose link refuses it", "waits", { refused: true }],
    [
      "that went out with less",
      "found",
      { change: { sent_claim_generation: 1, sent_payload: { kind: "draft", draft: { quantity: 2 } } } },
    ],
    ["that was held for a sale", "found", { change: code("staged-raise-recheck", 3) }],
    ["that was there before", "found", { change: code("staged-satisfied", 4) }],
  ];
  for (const [here, there] of [doors, ["back", "front"]] as const) {
    const { connection, access } = await paired(bench, here);
    const { numbers, body } = await takes(bench, connection, {
      listings: cases.map(([, , { row: _row, wrote: _wrote, refused: _refused, change, linked, ...more }]) => ({
        outcome: already,
        ...more,
        change: (n) => ({ ...ofKind(n), ...ofIt(change, n) }),
        linked: (n) => ({ external_listing_id: sku(n), ...ofIt(linked, n) }),
      })),
    });
    const rows = cases.flatMap(([, , { row = {} }], at) => (row ? [{ ...asWanted(numbers[at]!), ...row }] : []));
    await exports(bench, connection, 1, rows);
    for (const [at, [, , { wrote, refused }]] of cases.entries()) {
      if (refused)
        await everywhere(
          bench,
          `INSERT INTO channels_channel_publication_operations
              (operation_id,channel_listing_id,desired_state_sequence,listing_revision,desired_state_hash,bound_at)
            VALUES ($1,$2,1,1,$3,now())`,
          [id("cop", numbers[at]!), onChannel(numbers[at]!), print("another wish")],
        );
      if (!wrote) continue;
      const [seen, since] = wrote;
      const n = numbers[at]!;
      const [run, member] = uploaded(connection, n, n, [0, 3, 1_000 + n], seen, since);
      const isMoved = seen === "moving" || seen === "live";
      const own = { ...run, upload_attempted_at: ago(isMoved ? since + minute : since) };
      for (const side of sides) {
        await insert(bench.databases.on(side, context), "channel_sync_runs", own);
        await insert(bench.databases.on(side, context), "channel_sync_run_rows", member);
      }
    }
    const found = cases.filter(([, right]) => right === "found").length;
    await settles(bench, "what was there already", reports(access, connection, body), here, found);
    for (const [at, [name, right]] of cases.entries())
      await became(bench, `a listing ${name}, ${here}`, numbers[at]!, right);
    for (const door of [here, there])
      await settles(bench, "what was there already, told again", reports(access, connection, body), door);
    await alike(bench, `after what was there already, ${here}`);
  }

  const files: readonly (readonly [name: string, right: Stands, of: Row, more?: Row | "paused"])[] = [
    ["that the seller uploaded", "found", { captured_at_source: "operator-declared" }],
    ["whose time nobody said", "waits", { captured_at_source: "ingest" }],
    ["that is almost too old", "found", { captured_at: ago(7 * hour - 10 * minute) }],
    ["that is too old", "waits", { captured_at: ago(7 * hour + minute) }],
    ["of a clock that is ahead", "found", { captured_at: ago(-2 * minute) }],
    ["of a clock that is far ahead", "waits", { captured_at: ago(-hour) }],
    ["of Staged alone", "waits", { surface: "staged" }],
    ["before one that does not have it", "waits", {}, { surface: "live" }],
    ["before one of Staged", "found", {}, { surface: "staged" }],
    ["in a pause", "found", {}, "paused"],
  ];
  for (const door of doors) {
    for (const [name, right, of, more] of files) {
      const { connection, access } = await paired(bench, door);
      const { numbers, body } = await takes(bench, connection, {
        listings: [{ outcome: already, change: ofKind, linked: (n) => ({ external_listing_id: sku(n) }) }],
      });
      await exports(bench, connection, 1, [asWanted(numbers[0]!)], of);
      if (more === "paused") await held.goesOn(bench, connection, "paused");
      else if (more) await exports(bench, connection, 2, [asWanted(elsewhere)], more);
      const events = right === "found" ? 1 : 0;
      await settles(bench, `an export ${name}`, reports(access, connection, body), door, events);
      await became(bench, `a listing in an export ${name}, ${door}`, numbers[0]!, right);
    }
    const { connection, access } = await paired(bench, door);
    const { numbers, body } = await takes(bench, connection, {
      listings: [{ outcome: already, change: ofKind, linked: (n) => ({ external_listing_id: sku(n) }) }],
    });
    await settles(bench, "what was there already, without an export", reports(access, connection, body), door);
    await became(bench, `a listing without an export, ${door}`, numbers[0]!, "waits");
  }
  await alike(bench, "after every export of what was there already");
}

/** Exports and orders end beside listings. */
export async function others(bench: Bench) {
  for (const door of doors) {
    const { connection, access } = await paired(bench, door);
    for (const [name, exports] of [
      ["a whole export", whole()],
      ["an empty export", whole({ parsedRowCount: 0, capturedAt: "2026-12-31T10:00:00+02:00" })],
      ["an export of as much as it may", whole({ parsedRowCount: 100_000 })],
      ["an export that broke off", { kind: "live-export-unknown", reason: "session-lost" }],
      ["an export that was let go", abandoned("released")],
    ] as const) {
      const { body } = await takes(bench, connection, { exports });
      await settles(bench, name, reports(access, connection, body), door);
      await settles(bench, `${name} again`, reports(access, connection, body), door);
    }
    const large = await takes(bench, connection, { exports: whole({ parsedRowCount: 100_001 }) });
    await says(bench, "a larger export", 409, mismatch, reports(access, connection, large.body), door);
    await everywhere(bench, `DELETE FROM ${exported} WHERE reservation_id = $1`, [large.body.reservationId]);

    const ends = [
      ...["disabled", "tracking-url-unavailable", "sent", "message-unconfirmed", "message-not-sent"].map((message) => ({
        kind: "applied",
        message,
      })),
      ...["tracking-url-unavailable", "provider-rejected", "invalid-tracking"].map(rejectedAs),
      ...["interrupted", "unprovable-response", "lease-expired"].map((reason) => ({ kind: "outcome-unknown", reason })),
    ];
    const waits = ["session-unavailable", "detail-unavailable", "not-ready"].map((reason) => ({
      kind: "not-attempted",
      reason,
    }));
    for (const kind of ["tracking-writeback", "ship-without-tracking"] as const) {
      const orders = [...ends, ...waits].map((outcome) => ({ kind, outcome }));
      const { body } = await takes(bench, connection, { orders });
      await settles(bench, `orders by ${kind}`, reports(access, connection, body), door, ends.length);
      await settles(bench, `the same orders by ${kind}`, reports(access, connection, body), door);
      await align(bench);
    }
    const all = await takes(bench, connection, {
      listings: [{ outcome: applied() }],
      orders: [{ outcome: { kind: "applied", message: "sent" } }],
      exports: whole(),
    });
    const asks = reports(access, connection, all.body, { "x-channel-server-time": "requested" });
    const { native } = await bench.compare.same(`all at once, ${door}`, 200, asks, { door });
    bench.compare.note(`all at once, ${door}`, native.headers["x-channel-server-time"] ? null : "has no time");
    await align(bench);
  }
  await alike(bench, "after every export and order");
}
const rejectedAs = (reason: string) => ({ kind: "rejected", reason });

/** What is no report, and what is not of this extension's work. */
export async function refusals(bench: Bench) {
  const { connection, access } = await paired(bench);
  const work = {
    listings: [{ outcome: unknown }],
    orders: [{ outcome: { kind: "applied", message: "sent" } }],
    exports: whole(),
  };
  const { body } = await takes(bench, connection, work);
  const [listing, order, file] = body.outcomes as [Row, Row, Row];
  const invalid = refused("invalid-input");
  const just = (...outcomes: unknown[]) => ({ ...body, outcomes });
  const bodies: Readonly<Record<string, unknown>> = {
    nothing: null,
    "a list": [],
    "no reservation": { outcomes: [] },
    "no outcomes": { reservationId: "res" },
    "a reservation of no name": { ...body, reservationId: "" },
    "a reservation of too long a name": { ...body, reservationId: "r".repeat(513) },
    "something else": { ...body, more: 1 },
    "outcomes that are none": { ...body, outcomes: {} },
    "an outcome that is nothing": just(null),
    "an outcome of no kind": just({}),
    "an outcome with something else": just({ ...listing, more: 1 }),
    "no claim": just({ ...listing, claimGeneration: 0 }),
    "half a claim": just({ ...listing, claimGeneration: 1.5 }),
    "no try": just({ ...listing, attemptId: undefined }),
    "a try with an end": just({ ...listing, attemptId: "a\u0000" }),
    "an end nobody knows": just({ ...listing, outcome: { kind: "sold" } }),
    "an end with something else": just({ ...listing, outcome: { ...unknown, reason: "released" } }),
    "a success that failed": just({ ...listing, outcome: { kind: "applied", result: rejected("conflict") } }),
    "a success of no listing": just({ ...listing, outcome: { kind: "applied", result: { kind: "succeeded" } } }),
    "a refusal nobody knows": just({ ...listing, outcome: rejected("sold") }),
    "a hold nobody knows": just({ ...listing, outcome: abandoned("staged-more") }),
    "an order with something else": just({ ...order, more: 1 }),
    "an order of no record": just({ ...order, recordId: "" }),
    "an order in a word nobody knows": just({ ...order, outcome: { kind: "applied", message: "seen" } }),
    "an order without a word": just({ ...order, outcome: { kind: "applied" } }),
    "an export of another name": just({ ...file, exportId: `cxpl_${"1".repeat(40)}` }),
    "an export without its time": just({ ...file, outcome: { ...(file.outcome as Row), capturedAt: "today" } }),
    "an export with less than nothing": just({ ...file, outcome: { ...(file.outcome as Row), parsedRowCount: -1 } }),
    "an export let go for another reason": just({ ...file, outcome: abandoned("superseded-basis") }),
  };
  for (const [name, sent] of Object.entries(bodies))
    await says(bench, name, 400, invalid, reports(access, connection, sent), "front");

  const others: Readonly<Record<string, unknown>> = {
    "another reservation": { ...body, reservationId: "res-none" },
    "nothing of it": just(),
    "a part of it": just(listing, order),
    "more than it": just(listing, order, file, { ...listing, operationId: "another" }),
    "one twice": just(listing, listing, order),
    "another instead": just({ ...listing, operationId: "another" }, order, file),
    "another try": just({ ...listing, attemptId: "another" }, order, file),
    "another claim": just({ ...listing, claimGeneration: 2 }, order, file),
    "another wish": just({ ...listing, desiredStateSequence: 2 }, order, file),
    "another try of an order": just(listing, { ...order, attemptId: "another" }, file),
    "another record of an order": just(listing, { ...order, recordId: "another" }, file),
    "another digest of an order": just(listing, { ...order, payloadDigest: "another" }, file),
    "another try of an export": just(listing, order, { ...file, attemptId: "another" }),
    "another digest of an export": just(listing, order, { ...file, payloadDigest: "c".repeat(64) }),
  };
  for (const [name, sent] of Object.entries(others))
    await says(bench, name, 409, mismatch, reports(access, connection, sent), "front");

  for (const door of doors) {
    const may = await paired(bench, door);
    const over = await takes(bench, may.connection, { ...work, change: { claimed_until: ago(minute) } });
    const says409 = (name: string, reason: string, sent: unknown) =>
      says(bench, name, 409, refused(reason), reports(may.access, may.connection, sent), door);
    await says409("what it had too long", "reservation-expired", over.body);
    await everywhere(bench, `DELETE FROM ${exported} WHERE reservation_id = $1`, [over.body.reservationId]);
    const another = await takes(bench, may.connection, { ...work, change: { claim_owner_id: "pair_another" } });
    await says409("what another took", "reservation-membership-mismatch", another.body);
    await everywhere(bench, `DELETE FROM ${exported} WHERE reservation_id = $1`, [another.body.reservationId]);
    const seller = await takes(bench, may.connection, {
      listings: [{ outcome: unknown, change: { claimant_kind: "manual" } }],
    });
    await says409("what the seller took", "reservation-membership-mismatch", seller.body);
    const stopped = await takes(bench, may.connection, {
      listings: [{ outcome: applied() }, { outcome: unknown, lane: "another" }],
      orders: work.orders,
    });
    await says409("a listing that something else stopped", "stale-fence", stopped.body);
    // One part that it may still tell of is enough.
    const part = await takes(bench, may.connection, {
      listings: [{ outcome: unknown }, { outcome: unknown, change: { claimed_until: ago(minute) } }],
    });
    await settles(bench, "what it had too long in part", reports(may.access, may.connection, part.body), door, 2);
    await align(bench);

    const waits = await takes(bench, may.connection, work);
    const no = (name: string, by: Both, to: number | string) =>
      says(bench, name, 403, { code: "authorization-refused" }, reports(by, to, waits.body), door);
    await no("no access", { typescript: "cc_at_none", native: "cc_at_none" }, may.connection);
    await no("a connection nobody has", may.access, "none");
    await no("another connection", may.access, may.connection - 1);
    await says(
      bench,
      "no access and no report",
      403,
      { code: "authorization-refused" },
      { method: "POST", path: `${oauth}/connections/none/report`, body: {} },
      door,
    );
    await held.belongs(bench, 1, "revoked");
    await no("an extension of who left", may.access, may.connection);
    await held.belongs(bench, 1, "active");
    await granted(bench, may.connection, `access_expires_at = ${past}`);
    await no("access that is over", may.access, may.connection);
    await granted(bench, may.connection, "access_expires_at = expires_at");
    await held.goesOn(bench, may.connection, "paused");
    // What it has taken before the pause is told all the same.
    await settles(bench, "an extension in a pause", reports(may.access, may.connection, waits.body), door, 2);
    await align(bench);
  }
  await alike(bench, "after everything that was refused");
}

/** A report is taken whole, or nothing of it. */
export async function unanswered(bench: Bench) {
  for (const door of doors) {
    const { connection, access } = await paired(bench, door);
    const { body } = await takes(bench, connection, {
      listings: [{ outcome: applied() }, { outcome: unknown }],
      orders: [{ outcome: { kind: "applied", message: "sent" } }],
      exports: whole(),
    });
    const ask = reports(access, connection, body);
    const fails = (name: string) => says(bench, name, 503, { code: "unavailable" }, ask, door);
    for (const table of ["channel_outbound_reservation_settlements", "channel_outbound_operations", marked, exported])
      await held.away(bench, context, table, () => fails(`without ${table}`));
    const settlements = "channel_outbound_reservation_settlements";
    for (const write of [
      { table: settlements, on: `BEFORE INSERT ON ${settlements}`, when: "true" },
      { table: "channel_outbound_lanes", on: "BEFORE UPDATE ON channel_outbound_lanes", when: "true" },
    ]) {
      const undo = await Promise.all(sides.map((side) => trap(bench.databases.on(side, context), true, write)));
      await fails(`when nobody may write ${write.table}`);
      for (const drop of undo) await drop();
    }
    await alike(bench, `after nothing was kept, ${door}`);
    await bench.compare.same(`the report at last, ${door}`, 200, ask, { door });
    await align(bench);
    await alike(bench, `after the report was kept, ${door}`);
  }
}

/** The same report from several places at once is settled once. */
export async function races(bench: Bench) {
  const { connection, access } = await paired(bench);
  const { body } = await takes(bench, connection, {
    listings: [{ outcome: applied() }, { outcome: rejected("conflict") }],
    exports: whole(),
  });
  const ask = reports(access, connection, body);
  const all = await Promise.all(Array.from({ length: 6 }, () => bench.compare.ask(ask)));
  for (const { typescript, native } of all) {
    const said = `${typescript.status}, ${native.status}`;
    bench.compare.note("the same report at once", said === "200, 200" ? null : said);
  }
  await align(bench);
  await alike(bench, "after the same report at once");
}

/** What is about an order pull goes on as it came, and so does what is too large or odd here. */
export async function relayed(bench: Bench) {
  const { connection, access } = await paired(bench);
  const { body } = await takes(bench, connection, { listings: [{ outcome: unknown }], exports: whole() });
  const [listing, file] = body.outcomes as [Row, Row];
  const pairing = {} as Record<Side, string>;
  for (const side of sides) {
    const { rows } = await bench.databases.on(side, context).query<{
      one: string;
    }>("SELECT pairing_id AS one FROM channel_connector_pairings WHERE connection_id = $1 AND state = 'paired'", [named(connection)]);
    pairing[side] = rows[0]!.one;
  }
  const pulls = await takesOther(bench, "channel_order_pull_operations", connection, pairing);
  const torn = await takes(bench, connection, { orders: [{ outcome: { kind: "applied", message: "sent" } }] });
  await everywhere(bench, `UPDATE ${marked} SET payload = payload || '{"more":1}' WHERE reservation_id = $1`, [
    torn.body.reservationId,
  ]);
  const cases: readonly (readonly [name: string, status: number, body: unknown])[] = [
    ["an order pull", 400, { ...body, outcomes: [{ operationKind: "tcgplayer-order-pull" }] }],
    ["what an order pull holds that nobody can read", 400, { reservationId: pulls, outcomes: [listing] }],
    ["an order that is stored otherwise", 400, torn.body],
    ["half of JSON", 400, "{"],
    ["nothing", 400, ""],
    ["an export of a day there is none", 400, { ...body, outcomes: [listing, at(file, "2026-13-01T10:00:00Z")] }],
    ["a large report", 400, { ...body, more: "a".repeat(1_048_576) }],
    ["a report behind a mark", 200, `\ufeff${JSON.stringify(body)}`],
  ];
  for (const [name, status, sent] of cases)
    await bench.compare.same(name, status, reports(access, connection, sent), { relayed: true });
  await align(bench);
  await alike(bench, "after everything that went on");
}
const at = (file: Row, capturedAt: string) => ({ ...file, outcome: { ...(file.outcome as Row), capturedAt } });
