import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { imports, inForce, withdrawn } from "./channels-closures";
import { link, operation } from "./channels-listings";
import { named, onChannel, print, type Row } from "./channels-words";
import { context, doors, everywhere } from "./channels-writes";
import { trap } from "./collections-failures";
import type { AskOf, Door } from "./compare";
import * as held from "./connector-pairing";
import { alike, granted, oauth, paired, past, type Both } from "./connector-pairing";
import { sides, type Side } from "./databases";
import { ago, hour, minute } from "./times";

const path = `${oauth}/tcgplayer-staged-import-dispatch-policy`;
const pace = "channels.tcgplayer-staged-import-dispatch";
const nonce = "0123456789abcdef0123456789abcdef";
const nowhere = "staged-import-policy-unavailable";

const sends = (access: Both, query: string, method = "GET"): AskOf => {
  const headers = (side: Side) => ({ authorization: `Bearer ${access[side]}` });
  return (side) => ({ method, path: `${path}?${query}`, headers: headers(side) });
};
const asks = (access: Both, reservation: string, basis?: string) =>
  sends(access, `${new URLSearchParams({ reservationId: reservation, requestNonce: nonce, ...(basis && { basis }) })}`);

/** Both sides refuse it with this word. */
async function says(bench: Bench, name: string, status: number, code: string, ask: AskOf, door: Door) {
  const { native } = await bench.compare.same(`${name}, ${door}`, status, ask, { door });
  bench.compare.note(name, native.text === JSON.stringify({ code }) ? null : `says ${native.text}, not ${code}`);
}

/** The pace is this, from then until then, and somebody has said so. */
async function paces(bench: Bench, value: unknown, { from, until, by = "evt_pace" }: Row = {}) {
  await inForce(bench, pace, value);
  await everywhere(
    bench,
    `UPDATE platform_policy_documents SET effective_from = COALESCE($2::timestamptz, '2026-11-01T00:00:00Z'), effective_until = $3
      WHERE document_id = $1`,
    [pace, from ?? null, until ?? null],
  );
  await everywhere(bench, "DELETE FROM platform_policy_document_history WHERE document_id = $1", [pace]);
  if (by === null) return;
  for (const [n, event] of ["evt_before", by].entries())
    await everywhere(
      bench,
      `INSERT INTO platform_policy_document_history (history_id, event_id, document_id, policy_key, event_type,
          actor_user_id, status, value, effective_from, recorded_at)
        SELECT $3, $2, document_id, policy_key, 'made', 'usr_1', status, value, effective_from, updated_at
        FROM platform_policy_documents WHERE document_id = $1`,
      [pace, event, 700 + n],
    );
}
const goodPace = { minimumRequestStartIntervalSeconds: 90 };
async function unpaced(bench: Bench) {
  await everywhere(bench, "DELETE FROM platform_policy_document_history WHERE document_id = $1", [pace]);
  await withdrawn(bench, pace);
}

type Member = Readonly<{ n: number; external?: string | null; operation?: Row; link?: Row }>;
let listings = 8_000;
let reservations = 0;
/** The extension has taken these. Who it is differs from side to side. */
export async function takes(
  { databases }: Bench,
  connection: number,
  pairing: Both,
  members: readonly Member[],
  change: Row = {},
) {
  reservations += 1;
  const reservation = `res-pace-${reservations}`;
  for (const [index, member] of members.entries()) {
    const row = operation(member.n, {
      connection_id: named(connection),
      reservation_id: reservation,
      status: "in-flight",
      attempt_id: `try-${index}`,
      attempt_count: 1,
      claim_generation: 3,
      claimed_until: ago(-hour),
      claimant_kind: "connector",
      ...change,
      ...member.operation,
    });
    for (const side of sides) {
      const db = databases.on(side, context);
      await insert(db, "channel_outbound_operations", { claim_owner_id: pairing[side], ...row });
      if (member.external === undefined && !member.link) continue;
      const linked = link(member.n, {
        connection_id: named(connection),
        last_desired_listing_revision: 1,
        last_desired_intent: "update",
        external_listing_id: member.external ?? null,
        ...member.link,
      });
      await insert(db, "channels_channel_listing_links", linked);
    }
  }
  return reservation;
}
export const one = () => [{ n: (listings += 1) }];

/** Without a pace that somebody has said there is no upload. */
export async function policies(bench: Bench) {
  const { compare } = bench;
  for (const door of doors) {
    const { connection, pairing, access } = await paired(bench, door);
    const reservation = await takes(bench, connection, pairing, one());
    const ask = asks(access, reservation);
    const none = (name: string) => says(bench, name, 503, nowhere, ask, door);
    await unpaced(bench);
    await none("no pace");
    for (const value of [
      { minimumRequestStartIntervalSeconds: 59 },
      { minimumRequestStartIntervalSeconds: 601 },
      { minimumRequestStartIntervalSeconds: 90.5 },
      { minimumRequestStartIntervalSeconds: "90" },
      { minimumRequestStartIntervalSeconds: null },
      { ...goodPace, more: 1 },
      {},
      [90],
      null,
    ]) {
      await paces(bench, value);
      await none(`a pace of ${JSON.stringify(value)}`);
    }
    await paces(bench, goodPace, { by: null });
    await none("a pace nobody has said");
    await paces(bench, goodPace, { from: ago(-hour) });
    await none("a pace that is still to come");
    await paces(bench, goodPace, { until: ago(minute) });
    await none("a pace that is over");
    for (const [value, change] of [
      [goodPace, {}],
      [goodPace, { by: "evt_another" }],
      [goodPace, { from: ago(hour), until: ago(-hour) }],
      [{ minimumRequestStartIntervalSeconds: 60 }, {}],
      [{ minimumRequestStartIntervalSeconds: 600 }, {}],
    ] as const) {
      await paces(bench, value, change);
      const { native } = await compare.same(`a pace, ${door}`, 200, ask, { door });
      const { policy } = native.json<{ policy: { value: unknown } }>();
      compare.note("a pace", JSON.stringify(policy.value) === JSON.stringify(value) ? null : native.text);
    }
    await paces(bench, goodPace);
    const look = sends(access, `reservationId=${reservation}&requestNonce=${nonce}`, "HEAD");
    await compare.same(`a look at the pace, ${door}`, 200, look, { door });
  }
  await alike(bench, "after every pace");
}

export const sku = (product: number, condition = "Near Mint") =>
  `tcgplayer:${`product:${product}`.length}:product:${product}:${condition.length}:${condition}`;
/** A listing as a Live export has it, for 1.50 and four of it unless told otherwise. */
export const exported = (connection: number, generation: number, product: number, row: number, change: Row = {}) => ({
  snapshot_id: `pace-${connection}-${generation}`,
  snapshot_generation: generation,
  connection_id: named(connection),
  provider_key: "tcgplayer",
  surface: "live",
  external_key: `product:${product}`,
  condition_text: "Near Mint",
  total_quantity: 4,
  pending_quantity_delta: 0,
  price_amount_text: "1.50",
  price_amount_minor: 150,
  currency: "USD",
  reference_columns: { "Product Name": "Glurak: \u201cR\u00fanir\u201d \ud83d\udc09", Number: "4/102", "": "x" },
  row_number: row,
  ingested_at: ago(hour),
  captured_at: ago(hour),
  captured_at_source: "connector-captured",
  ...change,
});
const columns = { "Product Name": "Glurak: \u201cR\u00fanir\u201d \ud83d\udc09", Number: "4/102" };

let runs = 90_000;
/** An upload of ours for one listing, and what was seen of it since. */
export const uploaded = (
  connection: number,
  n: number,
  product: number,
  [from, to, price]: readonly [number, number, number],
  seen: "nothing" | "staged" | "moving" | "live",
  moved = 2 * hour,
) => {
  runs += 1;
  const run_id = id("csr", runs);
  const isMoved = seen === "moving" || seen === "live";
  const states = {
    nothing: "application-unknown",
    staged: "staged-applied",
    moving: "awaiting-live-verification",
    live: "applied",
  };
  const run = {
    run_id,
    revision: 0,
    sequence: runs,
    connection_id: named(connection),
    provider_key: "tcgplayer",
    reservation_id: `res-run-${runs}`,
    claimant_kind: "connector",
    claimant_id: "extension",
    lease_expires_at: ago(-hour),
    state: states[seen],
    basis_kind: "connector-readback",
    basis_digest: print("basis"),
    csv_header: ["TCGplayer Id"],
    member_count: 1,
    member_digest: print("members"),
    created_at: ago(5 * hour),
    updated_at: ago(hour),
    last_stream_version: 1,
    upload_attempted_at: ago(4 * hour),
    upload_file_name: "upload.csv",
    ...(seen !== "nothing" && { staged_readback: { rows: 1 } }),
    ...(isMoved && { move_attempted_at: ago(moved) }),
    ...(seen === "live" && { live_readback: { rows: 1 } }),
  };
  const row = {
    run_id,
    operation_id: `operation-${runs}`,
    ordinal: 0,
    reservation_id: run.reservation_id,
    attempt_id: "try-1",
    claim_generation: 1,
    channel_listing_id: onChannel(n),
    listing_id: id("lst", n),
    desired_state_sequence: 1,
    listing_revision: 1,
    payload_digest: print("payload"),
    member_kind: "composed",
    external_key: `product:${product}`,
    condition_text: "Near Mint",
    basis_total_quantity: from,
    basis_price_amount_minor: 100,
    target_quantity: to,
    target_price_amount_minor: price,
    csv_row_json: { "TCGplayer Id": String(product) },
  };
  return [run, row] as const;
};

/** How what the extension took stands at TCGplayer, for each of the three that may be asked. */
export async function bases(bench: Bench) {
  const { compare, databases } = bench;
  await paces(bench, goodPace);
  const store = async (table: string, row: Row) => {
    for (const side of sides) await insert(databases.on(side, context), table, row);
  };
  for (const door of doors) {
    const { connection, pairing, access } = await paired(bench, door);
    const first = listings + 1;
    listings += 30;
    const wide = Object.fromEntries(Array.from({ length: 13 }, (_, n) => [`c${n}`, "x".repeat(1_000)]));
    type Case = readonly [name: string, state: string, member: Omit<Member, "n">, row?: Row | null];
    const cases: readonly Case[] = [
      ["there", "fresh", {}],
      ["not there", "missing", {}, null],
      ["with something that waits", "stale", {}, { pending_quantity_delta: 1 }],
      ["linked to nothing", "missing", { external: null }],
      ["linked to what is no listing", "missing", { external: "product:5" }],
      ["no longer wanted so", "missing", { link: { last_desired_state_sequence: 3 } }],
      ["blocked", "missing", { link: { publish_state: "blocked" } }],
      ["too wide", "stale", {}, { reference_columns: wide }],
      ["with a column without a name", "stale", {}, { reference_columns: { "": "x" } }],
      ["without a price", "fresh", {}, { price_amount_minor: null, price_amount_text: "" }],
      ["without a condition", "fresh", { external: sku(first + 10, "") }, { condition_text: null }],
      ["in another condition", "missing", { external: sku(first + 11, "Damaged") }],
      ["moved since", "stale", {}],
      ["moved before", "fresh", {}],
      ["uploaded and not seen", "fresh", {}],
      ["uploaded and seen", "fresh", {}],
      ["uploaded to another listing", "fresh", {}],
      [
        "sent before",
        "fresh",
        { operation: { sent_claim_generation: 3, sent_payload: {}, sent_payload_digest: print("sent") } },
      ],
      [
        "sent in an earlier claim",
        "fresh",
        { operation: { sent_claim_generation: 2, sent_payload: {}, sent_payload_digest: print("sent") } },
      ],
      ["without a link", "missing", { external: undefined }],
    ];
    const members = cases.map(([, , member], index) => {
      const n = first + index;
      return "external" in member ? { n, ...member } : { n, external: sku(n), ...member };
    });
    const reservation = await takes(bench, connection, pairing, members);
    const snapshot = (generation: number, change: Row = {}) => ({
      snapshot_id: `pace-${connection}-${generation}`,
      snapshot_generation: generation,
      connection_id: named(connection),
      provider_key: "tcgplayer",
      surface: "live",
      parsed_row_count: 30,
      completeness: "unverified",
      ingested_at: ago(hour),
      captured_at: ago(hour),
      captured_at_source: "connector-captured",
      ...change,
    });
    const asked = async (basis: string, when: string) => {
      const ask = asks(access, reservation, basis);
      const { native } = await compare.same(`${basis}, ${when}, ${door}`, 200, ask, { door });
      return native.json<{ maxRows: number; seller: string | null; members: readonly Row[] }>();
    };
    const every = async (when: string) => {
      for (const basis of ["current", "sparse-staged", "staged-leftovers"]) await asked(basis, when);
    };
    await every("without an export");

    await store("channel_inventory_snapshots", snapshot(1));
    await store("channel_inventory_snapshot_rows", exported(connection, 1, first + 1, 2));
    await store("channel_inventory_snapshots", snapshot(2));
    for (const [index, [, , , row]] of cases.entries())
      if (row !== null)
        await store(
          "channel_inventory_snapshot_rows",
          exported(connection, 2, first + index, index + 2, { reference_columns: columns, ...row }),
        );
    const at = (name: string) => first + cases.findIndex(([told]) => told === name);
    for (const [run, row] of [
      uploaded(connection, at("moved since"), at("moved since"), [4, 2, 140], "moving", minute),
      uploaded(connection, at("moved before"), at("moved before"), [4, 9, 110], "staged"),
      uploaded(connection, at("moved before"), at("moved before"), [4, 2, 140], "live"),
      uploaded(connection, at("uploaded and seen"), at("uploaded and seen"), [4, 9, 110], "nothing"),
      uploaded(connection, at("uploaded and seen"), at("uploaded and seen"), [4, 1, 130], "staged"),
      uploaded(connection, at("uploaded to another listing"), first + 29, [4, 1, 130], "staged"),
      // More than are looked at, and the newest two alike.
      uploaded(connection, at("uploaded and not seen"), at("uploaded and not seen"), [4, 8, 99], "staged"),
      ...[1, 2, 3, 4, 5, 6, 7, 7].map((n) =>
        uploaded(connection, at("uploaded and not seen"), at("uploaded and not seen"), [4, 4 + n, 100 + n], "nothing"),
      ),
    ]) {
      await store("channel_sync_runs", run);
      await store("channel_sync_run_rows", row);
    }
    const told = await asked("staged-leftovers", "with an export");
    for (const [index, [name, state]] of cases.entries()) {
      const member = told.members.find((row) => row.channelListingId === onChannel(first + index));
      const said = (member?.liveBasis as Row | undefined)?.state;
      compare.note(`a listing ${name}`, said === state ? null : `is ${String(said)}, not ${state}`);
    }
    const left = (name: string) => {
      const member = told.members.find((row) => row.channelListingId === onChannel(at(name)));
      return [member?.chaseSetsPriceAmountMinor, (member?.stagedLeftovers as readonly Row[] | undefined)?.length];
    };
    for (const [name, right] of [
      ["moved since", [140, 1]],
      ["moved before", [140, 0]],
      ["uploaded and seen", [130, 1]],
      ["uploaded and not seen", [null, 7]],
      ["uploaded to another listing", [null, 0]],
    ] as const)
      compare.note(`what is left of a listing ${name}`, `${left(name)}` === `${right}` ? null : `${left(name)}`);
    await every("with an export");

    await store("channel_tcgplayer_seller_bindings", {
      connection_id: named(connection),
      account_id: accounts.owner,
      seller_digest: print("seller"),
      bound_at: ago(hour),
    });
    const { seller } = await asked("current", "of a seller");
    compare.note("the seller", seller === print("seller") ? null : `${seller}`);

    for (const [most, shown] of [
      [2, 3],
      [500, cases.length],
    ] as const) {
      await inForce(bench, imports, { maxRowsPerBatch: most });
      const { maxRows, members: some } = await asked("staged-leftovers", `of ${most}`);
      compare.note(
        "how many",
        maxRows === Math.min(most, 250) && some.length === shown ? null : `${maxRows} ${some.length}`,
      );
    }
    await inForce(bench, imports, { maxRowsPerBatch: 0 });
    await says(bench, "a batch of none", 503, "unavailable", asks(access, reservation, "current"), door);
    await compare.same(`the pace alone, ${door}`, 200, asks(access, reservation), { door });
    await withdrawn(bench, imports);

    for (const captured of [ago(8 * hour), ago(-hour), ago(-4 * minute), ago(6 * hour)]) {
      await everywhere(bench, "UPDATE channel_inventory_snapshots SET captured_at = $1 WHERE snapshot_id = $2", [
        captured,
        `pace-${connection}-2`,
      ]);
      await every(`with an export of ${captured}`);
    }
  }
  await alike(bench, "after every basis");
}

/** Only the extension that took something, and that may still, is told of it. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  await paces(bench, goodPace);
  for (const door of doors) {
    const { connection, pairing, access, refresh } = await paired(bench, door);
    const reservation = await takes(bench, connection, pairing, [...one(), ...one()]);
    const good = `reservationId=${reservation}&requestNonce=${nonce}`;
    await compare.same(`what it took, ${door}`, 200, sends(access, good), { door });
    const no = (name: string, ask: AskOf) => says(bench, name, 403, "authorization-refused", ask, door);
    for (const header of [
      undefined,
      "",
      "Bearer",
      "Bearer ",
      "bearer x",
      "Bearer a b",
      "Bearer a+b",
      "Basic abc",
      "Bearer cc_at_none",
    ])
      await no(`the header ${header}`, {
        path: `${path}?${good}`,
        headers: header === undefined ? {} : { authorization: header },
      });
    await no("a refresh token", sends(refresh, good));
    for (const query of [
      "",
      `reservationId=${reservation}`,
      `requestNonce=${nonce}`,
      `${good}&more=1&more=1`,
      `${good}&basis=`,
      `${good}&basis=mirror`,
      `${good}&basis=current&basis=current`,
      `${good}&reservationId=${reservation}`,
      `${good}&more=1`,
      `${good}0`,
      `reservationId=${reservation}&requestNonce=${nonce.toUpperCase()}`,
    ])
      await says(bench, `a question with ${query.slice(0, 80)}`, 400, "invalid-input", sends(access, query), door);
    const long = { typescript: "t".repeat(513), native: "t".repeat(513) };
    // What is no word is told as anything else that went wrong.
    for (const query of [
      `reservationId=a+b&requestNonce=${nonce}`,
      `reservationId=&requestNonce=${nonce}`,
      `reservationId=${"r".repeat(513)}&requestNonce=${nonce}`,
      `reservationId=${reservation}&requestNonce=`,
      `reservationId=${reservation}&reservationId=${reservation}`,
      `reservationId=${reservation}&more=1`,
      `reservationId=${reservation}&basis=current&basis=mirror`,
    ])
      await says(bench, `a question with ${query.slice(0, 80)}`, 503, "unavailable", sends(access, query), door);
    await says(bench, "a token that is too long", 503, "unavailable", sends(long, good), door);

    await no("what nobody took", asks(access, "res-none"));
    for (const [name, change] of [
      ["what it had", { claimed_until: ago(minute) }],
      ["what the seller took", { claimant_kind: "manual" }],
      ["what another took", { claim_owner_id: "pair_another" }],
      [
        "what is done",
        { status: "pending", claimed_until: null, claimant_kind: null, attempt_id: null, claim_owner_id: null },
      ],
      ["what is of another connection", { connection_id: named(connection - 1) }],
    ] as const) {
      const part = await takes(bench, connection, pairing, [...one(), { ...one()[0]!, operation: change }]);
      await no(name, asks(access, part));
    }

    await held.belongs(bench, 1, "revoked");
    await no("what somebody took who left", sends(access, good));
    await held.belongs(bench, 1, "active");
    await held.goesOn(bench, connection, "paused");
    await no("what it took before a pause", sends(access, good));
    for (const change of [`access_expires_at = ${past}`, `expires_at = ${past}`, `revoked_at = ${past}`]) {
      const over = await paired(bench, door);
      const its = asks(over.access, await takes(bench, over.connection, over.pairing, one()));
      await compare.same(`before ${change.split(" ")[0]}, ${door}`, 200, its, { door });
      await granted(bench, over.connection, change);
      await no(`after ${change.split(" ")[0]}`, its);
      await held.shows(bench, over.connection, change.startsWith("access") ? "paired" : "unpaired", door);
    }
    const lost = await paired(bench, door);
    const its = asks(lost.access, await takes(bench, lost.connection, lost.pairing, one()));
    await held.changed(bench, lost.connection, `grant_id = 'another-${lost.connection}'`);
    await no("a pairing with another grant", its);
    const ended = await paired(bench, door);
    const before = asks(ended.access, await takes(bench, ended.connection, ended.pairing, one()));
    await held.goesOn(bench, ended.connection, "disconnected");
    await no("a connection that ended", before);
  }
  await alike(bench, "after every pace that was refused");
}

/** What cannot be read is told as that, so the extension waits and asks again. */
export async function unanswered(bench: Bench) {
  const { compare, databases } = bench;
  await paces(bench, goodPace);
  for (const door of doors) {
    const { connection, pairing, access } = await paired(bench, door);
    const reservation = await takes(bench, connection, pairing, one());
    for (const [name, table, basis, code] of [
      ["auth", "auth_connector_grants", undefined, "unavailable"],
      [context, "channel_connector_pairings", undefined, "unavailable"],
      [context, "channel_outbound_operations", undefined, "unavailable"],
      [context, "platform_policy_documents", undefined, nowhere],
      [context, "platform_policy_document_history", undefined, nowhere],
      [context, "channel_tcgplayer_seller_bindings", "current", "unavailable"],
      [context, "channels_channel_listing_links", "current", "unavailable"],
      [context, "channel_inventory_snapshots", "sparse-staged", "unavailable"],
      [context, "channel_sync_runs", "staged-leftovers", "unavailable"],
    ] as const) {
      await held.away(bench, name, table, () =>
        says(bench, `a pace without ${table}`, 503, code, asks(access, reservation, basis), door),
      );
    }
    const undo = await Promise.all(
      sides.map((side) =>
        trap(databases.on(side, context), true, {
          table: "channel_connector_audit",
          on: "BEFORE INSERT ON channel_connector_audit",
          when: "true",
        }),
      ),
    );
    await says(bench, "a pace without a note", 503, "unavailable", asks(access, reservation), door);
    for (const drop of undo) await drop();
    await compare.same(`a pace after all, ${door}`, 200, asks(access, reservation, "staged-leftovers"), { door });
  }
  await alike(bench, "after every pace that was not told");
}
