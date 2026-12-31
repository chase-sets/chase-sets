import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Seen, Subscribed } from "./freshness";
import { operatorReads } from "./fulfillment-choices";
import { noted, parcels, sellerWords } from "./fulfillment-fixtures";
import { key } from "./fulfillment-histories";
import { readyPicks } from "./fulfillment-picks";
import { bySide, commandCenter, packingSlips, received, sent } from "./fulfillment-reads";
import { intakeReads } from "./fulfillment-returns";
import { channelPreferences, listHeader, recovery, setup } from "./fulfillment-settings";

/** Runs one statement on the fulfillment database of both sides. */
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "fulfillment").query(sql, [...values]);
};

/** What nobody writes: a time without an end, and a plan that is none. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  const bare = id("shp", parcels.bare);
  const set = (column: string, value: string) =>
    everywhere(bench, `UPDATE fulfillment_shipment_pages SET ${column} = $1 WHERE shipment_id = $2`, [value, bare]);
  const asks: readonly (readonly [string, Ask])[] = [
    ["a buyer's list", at(`${bySide.bought}?limit=250`, "owner")],
    ["what one bought", at(received(parcels.bare), "owner")],
    ["what one sold", at(sent(parcels.bare), "stranger")],
    ["a packing slip", at(packingSlips(bare), "stranger")],
  ];
  for (const time of ["infinity", "-infinity"]) {
    await set("delivered_at", time);
    // The TypeScript API answers null for it.
    for (const [name, ask] of asks) {
      const answer = await compare.alone(`${name} at ${time}`, "typescript", ask, "front", 200);
      compare.note(`${name} at ${time}`, answer.text.includes('"delivered_at":null') ? null : "is told");
      await compare.alone(`${name} at ${time}`, "native", ask, "front", 500);
    }
    await compare.same(`what needs one at ${time}`, 200, at(commandCenter, "stranger"));
  }
  await set("delivered_at", "2026-12-01T00:00:00.000001Z");
  for (const [name, ask] of asks) await compare.same(`${name} at a time`, 200, ask);

  for (const [stored, told] of [
    [[sellerWords], '{"missingProductIds":[]}'],
    [{ letterEligibility: sellerWords }, '{"letterEligibility":{"reasons":[]},"missingProductIds":[]}'],
  ] as const) {
    await set("shipping_plan_snapshot", JSON.stringify(stored));
    const name = `a plan that is ${JSON.stringify(stored)}`;
    const { text } = await compare.alone(name, "native", at(received(parcels.bare), "owner"), "front", 200);
    compare.note(name, text.includes(`"shipping_plan_snapshot":${told}`) ? null : "is told otherwise");
    await compare.same(`${name}, for its seller`, 200, at(sent(parcels.bare), "stranger"));
  }
  await set("shipping_plan_snapshot", "{}");
  for (const [name, ask] of asks) await compare.same(`${name} with a plan`, 200, ask);
}

const shipments = "fulfillment-shipment-projection";
/** The other projections of Fulfillment's own events. */
const beside: readonly Subscribed[] = [
  ["fulfillment-shipment-transactional-email-projection", 1],
  ["fulfillment-return-shipment-projection", 1],
  ["fulfillment-channel-record-projection", 1],
];
/** What follows each of the other contexts. */
const abroad: Readonly<Partial<Record<PlatformApiContextName, readonly Subscribed[]>>> = {
  identity: [["fulfillment-account-projection", 1]],
  ordering: [
    ["fulfillment-order-group-admission-subscription", 1],
    ["fulfillment-order-source-projection", 1],
  ],
  payments: [
    ["fulfillment-payment-fraud-source-projection", 1],
    ["fulfillment-payment-dispute-source-projection", 1],
  ],
  "platform-operations": [["fulfillment-support-return-source-projection", 2]],
  channels: [
    ["fulfillment-channel-observation-subscription", 1],
    ["fulfillment-channel-tracking-writeback-subscription", 1],
  ],
};

/** Several contexts share the prefix, and the apps name the one they read. */
const reading =
  (bench: Bench) =>
  (path: string, sources: Readonly<Record<string, Seen>>, reads = "fulfillment"): Ask => {
    const caller: CallerName = [...intakeReads, ...operatorReads].includes(path) ? "platform admin" : "owner";
    const ask = fresh.after(bench, path, sources, caller);
    const own = { "idempotency-key": key(1), [listHeader]: "anon_enabled" };
    return { ...ask, headers: { ...ask.headers, ...own, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: reads } };
  };

/** Reads that wait for the shipments alone, and those that wait for all Fulfillment follows. */
const exact = [sent(101), commandCenter, packingSlips(id("shp", 101)), recovery(101)];
const whole = [
  ...[bySide.bought, received(1), bySide.sold, readyPicks, channelPreferences, setup.account, setup.guest],
  ...intakeReads,
  ...operatorReads,
];

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const after = reading(bench);
  const applied = (source: string, position: number, ...projections: readonly Subscribed[]) =>
    fresh.applied(bench, "fulfillment", source, position, projections);
  const named = { fulfillment: noted.fulfillment };

  for (const path of [...exact, ...whole]) await compare.same(`${path} before it began`, 503, after(path, named));
  await applied("fulfillment", noted.fulfillment - 1, [shipments, 1]);
  await compare.same("one event behind", 503, after(sent(101), named));
  await compare.same("up to the event before", 200, after(sent(101), { fulfillment: noted.fulfillment - 1 }));
  await applied("fulfillment", noted.fulfillment, [shipments, 1]);
  for (const path of exact) await compare.same(`${path} is there`, 200, after(path, named));
  for (const path of whole) await compare.same(`${path} waits for the others`, 503, after(path, named));
  await applied("fulfillment", noted.fulfillment, ...beside);
  for (const path of whole) await compare.same(`${path} when all is there`, 200, after(path, named));

  for (const [source, projections] of Object.entries(abroad)) {
    const change = { [source]: noted[source as keyof typeof noted] };
    for (const path of exact) await compare.same(`${path} does not wait for ${source}`, 200, after(path, change));
    for (const path of whole) await compare.same(`${path} after a change in ${source}`, 503, after(path, change));
    await applied(source, change[source]!, ...projections);
    for (const path of whole) await compare.same(`${path} with the change in ${source}`, 200, after(path, change));
  }
  // Nothing here follows it.
  for (const path of [...exact, ...whole])
    await compare.same(`${path} does not wait for Catalog`, 200, after(path, { catalog: 99 }));

  // The TypeScript API waits for whichever context is named, and the native host for the one it reads.
  const another = after(commandCenter, { ordering: noted.ordering }, "ordering");
  await compare.alone("a read that names another context", "typescript", another, "front", 503);
  await compare.alone("a read that names another context", "native", another, "front", 200);
}

/** With the setting on, a read waits only for the events its projections handle. */
export async function handledEvents(bench: Bench) {
  const { compare } = bench;
  const after = reading(bench);
  await bench.waitForHandledEvents(true);
  await bench.firstRun();
  const read = async (when: string, position: number, waiting: readonly string[]) => {
    for (const path of [...exact, ...whole])
      await compare.same(`${path} ${when}`, waiting.includes(path) ? 503 : 200, after(path, { fulfillment: position }));
  };
  const append = (stream: string, ...types: readonly string[]) =>
    fresh.append(bench, "fulfillment", `fulfillment.${stream}`, types);
  const applied = (position: number, ...projections: readonly Subscribed[]) =>
    fresh.applied(bench, "fulfillment", "fulfillment", position, projections);

  await read("after an event nobody handles", await append("parity-idle", "fulfillment.parity.noted"), []);
  const created = await append("shipment-parity", "fulfillment.shipment.created", "fulfillment.parity.noted");
  await read("before a shipment is there", created, [...exact, ...whole]);
  await applied(created - 1, [shipments, 1], ...beside);
  await read("once the shipment is there", created, []);
  await bench.waitForHandledEvents(false);
  await read("by the checkpoint", created, [...exact, ...whole]);
  await applied(created, [shipments, 1], ...beside);
  await read("at the checkpoint", created, []);
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["labels that are bought", 401, at("/account/sales/channel-postage/buy", "nobody", post)],
    ["a picture of a return", 401, at("/operations/return-intake/evidence/evidence-1", "nobody")],
    ["a return that is taken in", 401, at(`/operations/return-intake/${id("rsh", 1)}/complete`, "nobody", post)],
    ["a label that is bought", 400, at(`${sent(101)}/label/purchase`, "nobody", post)],
    ["a label that is given back", 400, at(`${sent(101)}/label/void`, "nobody", post)],
    ["a path with a slash at its end", 404, at(`${bySide.bought}/`, "owner")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 404, at(`${bySide.bought}/no%2Dshipment`, "owner")],
    ["a method the path does not have", 404, at(received(1), "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/sales/shipments/command-center" });
  await compare.same("handed back", 200, at(commandCenter, "owner"), relay);
  await compare.same("not handed back", 200, at(sent(101), "owner"));
  // What one host did under a key, the other finds.
  const packing = at(`${sent(102)}/packing/start`, "owner", { ...post, headers: { "idempotency-key": key(901) } });
  await compare.same("a change", 200, packing);
  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "fulfillment:writes" });
  await compare.same("a change, handed back", 200, packing, relay);
  await compare.same("a read beside it", 200, at(sent(102), "owner"));
  await bench.restart();
}

const sentAtOnce = "'fulfillment.channel-package', 'fulfillment.channel-fulfillment-record'";

/** Everything stored is the same on both sides, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["fulfillment_shipment_pages", "shipment_id"],
    ["fulfillment_shipment_line_pages", "shipment_id, line_id"],
    ["fulfillment_order_source_lines", "order_id, line_id"],
    ["fulfillment_shipment_exception_pages", "shipment_id, raised_at"],
    ["fulfillment_shipment_conflict_pages", "shipment_id, order_id, conflict_kind, origin"],
    ["fulfillment_label_address_override_audit_pages", "shipment_id, recorded_at"],
    ["fulfillment_postage_label_operations", "operation_key"],
    ["fulfillment_postage_provider_events", "provider_event_id"],
    ["fulfillment_shipment_tenant_resolutions", "shipment_id"],
    ["fulfillment_payment_fraud_review_holds", "provider_review_id"],
    ["fulfillment_payment_dispute_holds", "provider_dispute_id"],
    ["fulfillment_channel_fulfillment_record_tenant_resolutions", "channel_fulfillment_record_id"],
    ["fulfillment_return_shipment_operator_pages", "return_shipment_id"],
    ["fulfillment_unidentified_return_package_pages", "unidentified_package_id"],
    ["event_store_streams", "stream_id"],
    // Packages are sent several at once, so what is told of them and of their orders is in no order of its own.
    [
      "event_store_events",
      `CASE WHEN stream_category IN (${sentAtOnce}) THEN stream_id END NULLS FIRST, global_position`,
    ],
  ] as const) {
    const on = (side: Side) => databases.on(side, "fulfillment");
    const row = "(to_jsonb(row) - 'global_position')::text AS row";
    const rows = await compare.rows(table, on, `SELECT ${row} FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/sales/shipments/{id}"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [n, secret] of [...fixture.secrets, accounts.owner].entries())
      compare.note(name, text.includes(secret) ? `hold secret ${n}` : null);
  }
}
