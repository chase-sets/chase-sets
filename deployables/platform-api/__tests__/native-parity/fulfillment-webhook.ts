import { createHmac } from "node:crypto";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { reportSecret } from "./carrier";
import { holding, strike, trap, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { did, known, ofStream, seedStreams, type Data, type Stored } from "./fulfillment-histories";
import { everywhere, labelOf, labelled, ready, sold, soldPage } from "./fulfillment-labels";
import { requested, returned as returnedPage, streamOf } from "./fulfillment-returns";
import * as held from "./identity-attempts";
import { ago, day, hour } from "./times";
import { crowded, deaths, writesIn } from "./writes";

const context = "fulfillment";
const { align, crowd, gaps } = writesIn(context);
const path = "/api/fulfillment/provider/postage/webhooks";
const table = "fulfillment_postage_provider_events";
const doors = ["back", "front"] as const;
const second = 1_000;

/** The time as the carrier writes it. */
const mailed = (ms: number) => new Date(ms).toUTCString().replace("GMT", "-0000");
type Signed = Readonly<{ at?: string; for?: string; secret?: string; body?: string }>;
const signature = (body: string, { at = mailed(Date.now()), for: of = path, secret = reportSecret }: Signed = {}) =>
  createHmac("sha256", secret).update(`${at}POST${of}${body}`).digest("hex");

/** A delivery, signed now as the carrier would unless it is said how. A header that is null is not there. */
function delivery(report: unknown, signed: Signed = {}, headers: Readonly<Record<string, string | null>> = {}): Ask {
  const body = typeof report === "string" ? report : JSON.stringify(report);
  const at = signed.at ?? mailed(Date.now());
  const all = {
    "x-timestamp": at,
    "x-path": signed.for ?? path,
    "x-hmac-signature-v2": `hmac-sha256-hex=${signature(signed.body ?? body, { ...signed, at })}`,
    ...headers,
  };
  const given = Object.entries(all).filter((one): one is [string, string] => one[1] !== null);
  return { method: "POST", path, headers: Object.fromEntries(given), body };
}

let reports = 0;
/** One report under a name of its own. */
const report = (description: string, result: unknown, more: Data = {}): Data => ({
  id: `evt_parity_${(reports += 1)}`,
  object: "Event",
  mode: "test",
  description,
  created_at: ago(hour),
  result,
  ...more,
});
const scan = (tracking: string | null, status: string | null, more: Data = {}) =>
  report("tracker.updated", {
    id: `trk_${tracking}`,
    object: "Tracker",
    mode: "test",
    tracking_code: tracking,
    shipment_id: null,
    status,
    status_detail: null,
    public_url: "https://track.example.test/1",
    updated_at: ago(hour),
    ...more,
  });
const refund = (n: number, status: string, more: Data = {}) =>
  report("refund.successful", {
    id: `rfnd_${n}`,
    object: "Refund",
    tracking_code: `9400${n}`,
    shipment_id: `eps_old_${n}`,
    status,
    updated_at: ago(hour),
    ...more,
  });

const resultOf = (text: string) => (JSON.parse(text) as Readonly<{ processingResult?: string }>).processingResult;

/** Both sides take a report in to this end. A repeat finds it, at either host: both know a report by the same hash. */
async function hears(bench: Bench, name: string, told: unknown, result: string, repeated: string = result) {
  const { compare } = bench;
  const { native } = await compare.same(name, 200, delivery(told));
  compare.note(name, resultOf(native.text) === result ? null : `is ${native.text}`);
  for (const door of doors) {
    const again = await compare.same(`${name}, again at the ${door}`, 200, delivery(told), { door });
    compare.note(`${name}, again`, resultOf(again.native.text) === repeated ? null : `is ${again.native.text}`);
  }
}

const count = async ({ databases }: Bench, side: Side) => {
  const { rows } = await databases
    .on(side, context)
    .query<{
      count: string;
    }>(`SELECT count(*)::text AS count FROM ${table} WHERE provider_event_id LIKE 'evt_parity_%'`);
  return Number(rows[0]!.count);
};

/** Nothing is stored of a report that cannot be proven to be the carrier's. */
export async function unproven(bench: Bench) {
  const { compare } = bench;
  const told = scan("nobody", "delivered");
  const text = JSON.stringify(told);
  const right = signature(text);
  const now = Date.now();
  for (const [name, status, ask, relayed] of [
    ["no time", 400, delivery(told, {}, { "x-timestamp": null })],
    ["a time that is blank", 400, delivery(told, {}, { "x-timestamp": " " })],
    ["no path", 400, delivery(told, {}, { "x-path": null })],
    ["no signature", 400, delivery(told, {}, { "x-hmac-signature-v2": null })],
    ["a signature that is none", 400, delivery(told, {}, { "x-hmac-signature-v2": "none" })],
    ["half a signature", 400, delivery(told, {}, { "x-hmac-signature-v2": right.slice(32) })],
    ["another prefix", 400, delivery(told, {}, { "x-hmac-signature-v2": `sha256=${right}` })],
    ["another secret", 400, delivery(told, { secret: "another" })],
    ["another body", 400, delivery(told, { body: `${text} ` })],
    ["a signature of another time", 400, delivery(told, {}, { "x-timestamp": mailed(now - 5 * second) })],
    ["another path", 500, delivery(told, { for: "/api/marketplace" })],
    ["an old time", 500, delivery(told, { at: mailed(now - 90 * second) })],
    ["a time to come", 500, delivery(told, { at: mailed(now + 60 * second) })],
    ["a time nobody can read", 500, delivery(told, { at: "yesterday" }), true],
    ["a body that is no JSON", 500, delivery("{", {}), true],
    ["a body that is null", 500, delivery("null")],
    ["no body", 500, delivery(""), true],
  ] as const satisfies readonly (readonly [string, number, Ask, true?])[])
    await compare.same(name, status, ask, { relayed: relayed ?? false });
  for (const side of sides) compare.note(`what is stored on ${side}`, (await count(bench, side)) ? "something" : null);
}

export async function shapes(bench: Bench) {
  const { compare } = bench;
  const tracker = { id: "trk_1", object: "Tracker" };
  for (const [name, told] of [
    ["a number", 5],
    ["a list", []],
    ["no name", report("tracker.updated", tracker, { id: null })],
    ["no description", report(" ", tracker)],
    ["no result", report("tracker.updated", null)],
  ] as const) {
    const { native } = await compare.same(name, 200, delivery(told));
    compare.note(name, resultOf(native.text) === "ignored" ? null : native.text);
  }
  const numbers = '"numbers":{"whole":1.0,"small":1e-7,"large":1e21,"exact":12345678901234567890,"minus":-0.0}';
  const twice = `{"id":"evt_parity_text","description":"batch.created","created_at":"${ago(hour)}","result":{"id":"batch_1"},`;
  for (const [name, told] of [
    ["something else", report("batch.created", { id: "batch_1", object: "Batch" }, { status: "pending" })],
    ["a tracker that is called otherwise", report("tracker.updated", { id: "trk_1", object: "tracker" })],
    ["a refund without a name", report("refund.successful", { status: "refunded" })],
    ["a result that is a text", report("refund.successful", "refunded")],
    [
      "numbers and names in another order",
      `${twice}"b":[2,1],"10":"x","2":"y","a":{"é":null,"~":"\\u0001"},${numbers}}`,
    ],
    ["a scan of nobody's", scan("nobody", "delivered")],
    ["a scan that names nothing", scan(null, "delivered")],
    ["a refund of nobody's", refund(1, "refunded")],
  ] as const)
    await hears(bench, name, told, "unmatched", "pending");
  // It is as old as its delivery, so each delivery is another report.
  const timeless = report("batch.created", { id: "batch_2" }, { created_at: null });
  await hears(bench, "a report without a time", timeless, "unmatched", "quarantined-hash-mismatch");
  const known = report("batch.created", { id: "batch_3" });
  await hears(bench, "a report that is told again", known, "unmatched", "pending");
  await compare.same("another report under the same name", 200, delivery({ ...known, status: "x" }));
  // As the carrier signs in other ways of writing the same.
  for (const [name, ask] of [
    ["a signature in capitals", (body: Data) => delivery(body, {}, capitals(body))],
    ["a time as JavaScript writes it", (body: Data) => delivery(body, { at: new Date().toISOString() })],
    [
      "a time of another zone",
      (body: Data) => delivery(body, { at: `${mailed(Date.now() + 2 * hour).slice(0, -5)}+0200` }),
    ],
  ] as const)
    await compare.same(name, 200, ask(scan("nobody", "delivered")));
  for (const [name, told] of [
    ["a character no row takes", report("batch.created", { id: "batch_4", name: "\u0000" })],
    ["a time that is none", report("batch.created", { id: "batch_5", updated_at: "some day" })],
  ] as const)
    await compare.same(name, 500, delivery(told));
  const odd = JSON.stringify(report("batch.created", { id: "batch_6" })).replace("batch_6", "\\ud800");
  await compare.same("half a character", 500, delivery(odd), { relayed: true });
}
function capitals(body: Data) {
  const at = mailed(Date.now());
  const signed = signature(JSON.stringify(body), { at }).toUpperCase();
  return { "x-timestamp": at, "x-hmac-signature-v2": `HMAC-SHA256-HEX=${signed}` };
}

/** A shipment that has a label, as its page says too: a report finds it only where both name one tenant. */
const parcel = (bench: Bench, kept: Parameters<typeof sold>[1] = {}, page: Data = {}) =>
  sold(bench, kept, { tenant_id: known(0, {}).tenant_id, ...page });
const sent = did("dispatched", { dispatchedAt: ago(4 * day) });
const arrived = did("delivered", { deliveredAt: ago(2 * day) });

export async function scans(bench: Bench) {
  for (const [name, events, status, more, result] of [
    ["a parcel on its way", [], "in_transit", {}, "dispatched"],
    ["a parcel that arrived", [], "delivered", { status_detail: "left at the door" }, "delivered"],
    ["a parcel that arrived later", [sent], "delivered", {}, "delivered"],
    ["a parcel that is on its way still", [sent], "in_transit", {}, "recorded"],
    ["a parcel that came back", [sent], "return_to_sender", { public_url: null }, "returned"],
    ["a parcel that got lost", [sent], "unknown", { status_detail: " Package lost " }, "exception-raised"],
    ["a parcel that failed", [sent], "failure", {}, "exception-raised"],
    ["a parcel that failed after it arrived", [sent, arrived], "failure", {}, "recorded"],
    ["a parcel nobody has yet", [], "pre_transit", {}, "recorded"],
    ["a scan without a status", [], null, {}, "recorded"],
  ] as const satisfies readonly (readonly [string, readonly Stored[], string | null, Data, string])[]) {
    const n = await parcel(bench, { events: (n) => [...labelled(n), ...events] });
    await hears(bench, name, scan(`9400${n}`, status, more), result);
  }
  const twice = await parcel(bench);
  await hears(bench, "the last scan first", scan(`9400${twice}`, "delivered"), "delivered");
  await hears(bench, "the first scan last", scan(`9400${twice}`, "in_transit"), "recorded");
  const third = await parcel(bench);
  const named = { shipment_id: ` eps_old_${third} ` };
  await hears(bench, "a parcel by its shipment", scan(null, "in_transit", named), "dispatched");
  // Its label came off, or is not there yet, or was bought with an account of another mode.
  const without = await ready(bench, { page: soldPage(0) });
  await everywhere(
    bench,
    "UPDATE fulfillment_shipment_pages SET tracking_identifier = $2, tenant_id = $3 WHERE shipment_id = $1",
    [id("shp", without), `9400${without}`, known(0, {}).tenant_id],
  );
  await hears(bench, "a label the shipment does not have", scan(`9400${without}`, "delivered"), "unmatched", "pending");
  const live = await parcel(bench);
  const real = scan(`9400${live}`, "delivered", { mode: "production" });
  await hears(bench, "a parcel of another mode", real, "unmatched", "pending");
}

/** What the carrier was asked to void. */
const work = (n: number, change: Data = {}) => {
  const name = `parity-void-${n}`;
  return {
    operation_key: name,
    operation_id: `pop_${name}`,
    operation_kind: "void-label",
    subject_kind: "shipment",
    subject_id: id("shp", n),
    tenant_id: known(n, {}).tenant_id,
    seller_account_id: accounts.owner,
    key_digest: name,
    request_hash: name,
    target_key: `void:${n}`,
    provider_name: "easypost",
    provider_mode: "test",
    idempotency_key: name,
    request_json: {},
    status: "effect-applied",
    provider_invoked: true,
    provider_shipment_id: `eps_old_${n}`,
    provider_label_id: `pl_old_${n}`,
    tracking_identifier: `9400${n}`,
    provider_result_json: { refundStatus: "submitted" },
    created_at: ago(day),
    updated_at: ago(day),
    ...change,
  };
};
const voided = did("label-voided", { refundStatus: "submitted", refundReference: "rfnd_0", voidedAt: ago(day) });

export async function refunds(bench: Bench) {
  const { databases } = bench;
  for (const [name, events, change, told] of [
    ["a refund that was asked for", [voided], {}, "refunded"],
    ["a refund that is refused", [voided], {}, "rejected"],
    ["a refund that waits", [voided], {}, "submitted"],
    ["a refund the shipment does not know", [], {}, "refunded"],
    ["a refund of a label nobody uses", [], { operation_kind: "orphan-label-void" }, "refunded"],
    ["a refund without a void", [voided], null, "refunded"],
    ["a refund after another label", [voided, did("label-attached", labelOf(9))], {}, "refunded"],
  ] as const satisfies readonly (readonly [string, readonly Stored[], Data | null, string])[]) {
    const n = await parcel(bench, { events: (n) => [...labelled(n), ...events] });
    if (change)
      for (const side of sides)
        await insert(databases.on(side, context), "fulfillment_postage_label_operations", work(n, change));
    const { native } = await bench.compare.same(name, 200, delivery(refund(n, told)));
    bench.compare.note(name, resultOf(native.text) === "unmatched" ? "found nothing" : null);
    await bench.compare.same(`${name}, told otherwise`, 200, delivery(refund(n, "rejected")));
    await bench.compare.same(`${name}, told twice`, 200, delivery(refund(n, "refunded")));
  }
}

let returns = 400;
/** A return whose label the carrier knows. Its number. */
async function comesBack({ databases }: Bench, after: readonly Stored[] = [], change: Data = {}) {
  const n = (returns += 1);
  const labels = { tracking_identifier: `parity-scan-${n}`, postage_provider_shipment_id: `eps_back_${n}` };
  for (const side of sides) {
    const db = databases.on(side, context);
    await seedStreams(db, [{ stream: streamOf(n), events: [requested(n), ...after] }]);
    await insert(db, "fulfillment_return_shipment_operator_pages", returnedPage(n, { ...labels, ...change }));
  }
  return n;
}
const expired: Stored = ["fulfillment.return-shipment.expired.v1", { reason: "x", expiredAt: ago(day) }];

export async function returned(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, status, more, result] of [
    ["a return somebody took", "pre_transit", {}, "return:carrier-accepted"],
    ["a return on its way", "in_transit", { status_detail: " On its way " }, "return:in-transit"],
    ["a return that arrived", "delivered", {}, "return:delivered"],
    ["a return that arrived damaged", "delivered", { status_detail: "Arrived damaged" }, "return:exception"],
    ["a scan of a return that says nothing", "unknown", {}, "return:ignored"],
  ] as const)
    await hears(bench, name, scan(`parity-scan-${await comesBack(bench)}`, status, more), result);
  const n = await comesBack(bench);
  await hears(bench, "the last scan first", scan(`parity-scan-${n}`, "delivered"), "return:delivered");
  await hears(bench, "the first scan last", scan(`parity-scan-${n}`, "in_transit"), "return:in-transit");
  const parcel = await comesBack(bench);
  const named = scan(null, "in_transit", { shipment_id: `eps_back_${parcel}` });
  await hears(bench, "a return by its shipment", named, "return:in-transit");
  const refunded = refund(1, "refunded", { tracking_code: `parity-scan-${n}` });
  await hears(bench, "a refund of a return", refunded, "unmatched", "pending");
  // What the return refuses is told in other words, and only the TypeScript keeps a receipt of it that says nothing.
  for (const [name, events, change] of [
    ["a return that expired", [expired], {}],
    ["a return of another remedy", [], { remedy_id: id("rem", 999) }],
  ] as const satisfies readonly (readonly [string, readonly Stored[], Data])[]) {
    const told = scan(`parity-scan-${await comesBack(bench, events, change)}`, "in_transit");
    const code = ({ text }: Readonly<{ text: string }>) =>
      (JSON.parse(text) as Readonly<{ error?: Readonly<{ code: string }> }>).error?.code ?? text;
    await compare.same(name, 500, delivery(told), { told: code });
    await databases
      .on("typescript", context)
      .query("DELETE FROM fulfillment_return_shipment_provider_events WHERE provider_event_id = $1", [told.id]);
    await compare.same(`${name}, again`, 200, delivery(told));
  }
}

/** Reports about what is not as its rows say. Each is set aside. */
export async function contradicted(bench: Bench) {
  const tenant = "tnt_other";
  const theirs = await parcel(bench, { tenant: { tenant_id: tenant } }, { tenant_id: tenant });
  await hears(
    bench,
    "a shipment of another tenant",
    scan(`9400${theirs}`, "delivered"),
    "quarantined",
    "authority-mismatch",
  );
  const another = await parcel(
    bench,
    { tenant: { seller_account_id: accounts.stranger } },
    {
      seller_account_id: accounts.stranger,
    },
  );
  await hears(
    bench,
    "a shipment of another seller",
    scan(`9400${another}`, "delivered"),
    "quarantined",
    "authority-mismatch",
  );
  const two = [await parcel(bench), await parcel(bench)];
  for (const n of two)
    await everywhere(
      bench,
      "UPDATE fulfillment_shipment_pages SET tracking_identifier = 'both' WHERE shipment_id = $1",
      [id("shp", n)],
    );
  await hears(bench, "two shipments", scan("both", "delivered"), "quarantined", "multiple-authority-matches");
}

/** Without the secret, or an account it belongs to, the host leaves reports to the TypeScript API. */
export async function withoutSecret(bench: Bench) {
  for (const settings of [{ EASYPOST_WEBHOOK_SECRET: " " }, { EASYPOST_API_KEY: "" }] as readonly Readonly<
    Record<string, string>
  >[]) {
    await bench.restart(settings);
    const told = scan(`9400${await parcel(bench)}`, "in_transit");
    await bench.compare.same(`a host with ${JSON.stringify(settings)}`, 200, delivery(told), { relayed: true });
  }
  await bench.restart();
}

const dispatched = "fulfillment.shipment.dispatched";
const settling: Caught = { table, on: `BEFORE UPDATE ON ${table}`, when: "NEW.handoff_state = 'completed'" };

/** The database refuses a write. The sender is told that it failed, and that it is under way when it sends the report at once. */
export async function failing(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, write] of [
    ["the event", held.inserted(dispatched)],
    ["the report", { ...settling, on: `BEFORE INSERT ON ${table}`, when: "NEW.handoff_state = 'reserved'" }],
  ] as const satisfies readonly (readonly [string, Caught])[]) {
    const told = scan(`9400${await parcel(bench)}`, "in_transit");
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, context), true, write)));
    await compare.same(`${name} is refused`, 500, delivery(told));
    for (const drop of undo) await drop();
    // The native host tried more than once.
    await align(bench);
    const { native } = await compare.same(`${name} was refused`, 200, delivery(told));
    const result = name === "the event" ? "pending" : "dispatched";
    compare.note(`${name} was refused`, resultOf(native.text) === result ? null : native.text);
  }
  // The connection is lost while the host commits. It looks, and does it again.
  const native = databases.on("native", context);
  const told = scan(`9400${await parcel(bench)}`, "in_transit");
  const drop = await trap(native, false, deaths(dispatched)[1][1]);
  let answer: ReturnType<typeof compare.alone> | undefined;
  await holding(native, async (caught) => {
    answer = compare.alone("a commit without an answer", "native", delivery(told), "front", 200);
    await caught();
    await native.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE usename = 'platform_api_native' AND datname = current_database() AND wait_event = 'advisory'`,
    );
  });
  const { text } = await answer!;
  await drop();
  compare.note("a commit without an answer", resultOf(text) === "dispatched" ? null : text);
  await compare.alone("a commit without an answer", "typescript", delivery(told), "front", 200);
}

export async function stored({ compare, databases, fixture, hosts }: Bench) {
  const on = (side: Side) => databases.on(side, context);
  for (const [name, order, row] of [
    [
      table,
      "provider_event_id",
      `to_jsonb(row) - '{claim_token,claim_expires_at}'::text[] || jsonb_build_object('is_claimed', claim_token IS NOT NULL,
        'payload_hash', CASE WHEN occurred_at = received_at THEN 'of its own time' ELSE payload_hash END)`,
    ],
    ["fulfillment_return_shipment_provider_events", "provider_event_id", "to_jsonb(row)"],
    ["fulfillment_postage_label_operations", "operation_key", "to_jsonb(row)"],
    ["fulfillment_shipment_tenant_resolutions", "shipment_id", "to_jsonb(row)"],
    ["event_store_streams", "stream_id", "to_jsonb(row)"],
    ["event_store_events", "stream_id, stream_version", "to_jsonb(row) - 'global_position'"],
  ] as const) {
    const rows = await compare.rows(name, on, `SELECT (${row})::text AS row FROM ${name} row ORDER BY ${order}`);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), path],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [n, secret] of [...fixture.secrets, reportSecret, "hmac-sha256-hex", "parity-scan-"].entries())
      compare.note(name, text.includes(secret) ? `hold secret ${n}` : null);
  }
}

/** The host dies before or after all is stored. The report is taken in once, by a repeat or by the worker. */
export async function cut(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  for (const [name, write, isStored] of deaths(dispatched)) {
    const n = await parcel(bench);
    const told = scan(`9400${n}`, "in_transit");
    await strike(bench, context, name, delivery(told), write, isStored);
    const first = await compare.alone(`${name}, again`, "native", delivery(told), "front", 200);
    compare.note(name, resultOf(first.text) === (isStored ? "dispatched" : "pending") ? null : first.text);
    // Its claim lapses.
    await native.query(`UPDATE ${table} SET claim_expires_at = now() WHERE provider_event_id = $1`, [told.id]);
    const later = await compare.alone(`${name}, later`, "native", delivery(told), "front", 200);
    compare.note(name, resultOf(later.text) === "dispatched" ? null : later.text);
    const { rows } = await native.query<{ version: string }>(
      "SELECT current_version::text AS version FROM event_store_streams WHERE stream_id = $1",
      [ofStream(n)],
    );
    compare.note(name, rows[0]?.version === String(labelled(n).length + 2) ? null : `is at ${rows[0]?.version}`);
  }
}

/** One report many times, and many reports of one parcel, half of them at either host. */
export async function atOnce(bench: Bench) {
  for (let round = 0; round < 3; round += 1) {
    const told = scan(`9400${await parcel(bench)}`, "in_transit");
    const same = Array.from({ length: crowded }, () => delivery(told));
    await crowd(bench, "one report", [200], same, () => 1);
    const tracking = `9400${await parcel(bench)}`;
    const different = Array.from({ length: crowded }, () => delivery(scan(tracking, "in_transit")));
    // The TypeScript answers 500 to one that another came before.
    await crowd(bench, "many reports", [200, 500], different, () => 1);
  }
  await gaps(bench);
}
