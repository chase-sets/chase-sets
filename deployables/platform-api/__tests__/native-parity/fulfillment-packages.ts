import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { cut, noObject, refused } from "./fulfillment-choices";
import type { Data } from "./fulfillment-histories";
import * as parcels from "./fulfillment-parcels";
import { attemptOf, plain, recordNamed, type BatchName } from "./fulfillment-parcels";
import * as held from "./identity-attempts";

const context = "fulfillment";
const [view, manage] = ["fulfillment.view", "fulfillment.manage"] as const;
const invalid = "validation_failed";
const packages = "/account/sales/channel-postage/packages";

const post = ({ at }: Bench, path: string, body: unknown, caller: CallerName = "owner"): Ask =>
  at(`${packages}${path}`, caller, { method: "POST", body });
const packing = (bench: Bench, box: string, expectedVersion: unknown, more: Data = {}, batch: BatchName = "usual") =>
  post(bench, `/${recordNamed(box)}/pack`, { attempt: attemptOf(batch), expectedVersion, ...more });
const sending = (bench: Bench, boxes: readonly string[], batch: BatchName = "usual") =>
  post(bench, "/ship", { attempt: attemptOf(batch), packageIds: boxes.map(recordNamed) });
const keyOf = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const asking = (bench: Bench, box: string, expectedVersion: unknown, more: Data = {}, record = box) =>
  post(bench, `/${recordNamed(box)}/write-back/${recordNamed(record)}/retry`, {
    attempt: attemptOf("usual"),
    expectedVersion,
    attemptKey: keyOf(1),
    ...more,
  });

/** They differ in one header: the 500 of the native host is that of every route. */
async function failed({ compare }: Bench, name: string, ask: Ask) {
  const [typescript, native] = await Promise.all(sides.map((side) => compare.alone(name, side, ask, "front", 500)));
  compare.note(name, typescript!.text === native!.text ? null : `${typescript!.text} is ${native!.text}`);
}

const short = "A package line is short and the package was not packed.";
const changed = "A package line changed while it was being packed.";
const incomplete = "Every line in the package must be packed before completion.";
const sent = "A dispatched package cannot be packed again.";
const lost = "A confirmed postage batch is missing a part.";
const mixed = "All orders in a package must use one channel connection.";
const unnamed = "A package label needs a reference and a non-negative order.";
const foreign = "The write-back result does not belong to this package label.";
const missing = "package_not_found";

/** What a seller packs, before anything is sent. */
export async function packed(bench: Bench) {
  const { compare, fixture } = bench;
  const attempt = attemptOf("usual");
  for (const [name, path, right] of [
    ["to pack", `/${recordNamed("packed")}/pack`, { attempt, expectedVersion: 9 }],
    ["to send", "/ship", { attempt, packageIds: ["x"] }],
    ["to ask again", "/x/write-back/y/retry", { attempt, expectedVersion: 9, attemptKey: keyOf(1) }],
  ] as const) {
    for (const body of noObject) await refused(bench, `${name}: ${body}`, 400, invalid, post(bench, path, body));
    for (const other of [undefined, null, "", 7, attempt.toUpperCase(), ` ${attempt}`, `${attempt}0`, attempt.slice(1)])
      await refused(
        bench,
        `${name}: the attempt ${String(other)}`,
        400,
        invalid,
        post(bench, path, { ...right, attempt: other }),
      );
    for (const [who, caller] of Object.entries(fixture.callers)) {
      const status = refusal(caller, view) ?? refusal(caller, manage) ?? 400;
      await compare.same(`${name}: by ${who}`, status, post(bench, path, {}, who as CallerName));
    }
  }
  const odd: readonly (readonly [string, Data])[] = [
    ...[undefined, null, -1, 0.5, "0", 9_007_199_254_740_992].map(
      (version) => [`the version ${version}`, { expectedVersion: version }] as const,
    ),
    ...["", "ALL", 1, true].map((mode) => [`the mode ${JSON.stringify(mode)}`, { mode }] as const),
    ...[null, [], 1, { a: 0.5 }, { a: "1" }, { a: null }].map(
      (counts) => [`the counts ${JSON.stringify(counts)}`, { counts }] as const,
    ),
  ];
  for (const [name, change] of odd)
    await refused(bench, `${name} of a package`, 400, invalid, packing(bench, "counted", 0, change));

  const pack = async (name: string, status: number, code: string, ask: Ask) => {
    if (status === 409) return refused(bench, name, status, code, ask);
    const { native } = await compare.same(name, status, ask);
    const { version } = native.json<Readonly<{ version: number }>>();
    compare.note(name, String(version) === code ? null : `is at ${version}, not ${code}`);
  };
  const counts = (...of: readonly number[]) => Object.fromEntries(of.map((n, line) => [`counted/${line}`, n]));
  for (const [name, status, code, box, version, more] of [
    ["nothing of it is packed", 409, incomplete, "counted", 0, { mode: "line" }],
    ["too many of a line", 409, changed, "counted", 0, { mode: "line", counts: counts(3) }],
    ["one of a line", 200, "1", "counted", 0, { mode: "line", counts: counts(1) }],
    ["the version before", 409, "stale_package", "counted", 0, { mode: "line", counts: counts(1) }],
    ["the version after", 409, "stale_package", "counted", 2, {}],
    ["what is packed in part", 409, short, "counted", 1, {}],
    ["counts that are not asked for", 409, short, "counted", 1, { mode: "all", counts: counts(2, 2) }],
    ["fewer than there were", 409, changed, "counted", 1, { mode: "line", counts: counts(0) }],
    ["the same again, and what is no line", 200, "2", "counted", 1, { mode: "line", counts: { ...counts(1), x: -1 } }],
    ["the rest of it", 200, "3", "counted", 2, { mode: "line", counts: counts(2, 2) }],
    ["what is packed", 200, "4", "counted", 3, { mode: null }],
    ["what is packed, line by line", 200, "5", "counted", 4, { mode: "line" }],
    ["all of it", 200, "1", "counted by hand", -0, {}],
    ["two orders", 200, "1", "together 1", 0, { mode: "all" }],
    ["the second of two orders", 409, missing, "together 2", 0, {}],
    ["with another label before", 200, "2", "packed with another label", 1, {}],
    ["what was unpacked", 200, "3", "packed less", 2, {}],
    ["what was sent", 409, sent, "sent before", 1, {}],
    ["what was sent, line by line", 409, sent, "sent before", 1, { mode: "line" }],
    ["with a test label", 200, "1", "for a test", 0, {}],
    ["while its label is asked back", 200, "1", "asked back", 0, {}],
    ["with a label that was replaced", 200, "1", "replaced", 0, {}],
    ["without a label", 200, "1", "without a label", 0, {}],
    ["with a blank reference", 409, unnamed, "with a blank reference", 0, {}],
    ["of two channels", 409, mixed, "of two channels", 0, {}],
    ["answered for another label", 409, foreign, "answered for another label", 2, {}],
    ["never bought", 409, missing, "never bought", 0, {}],
    ["perhaps bought", 409, missing, "perhaps bought", 0, {}],
    ["given up", 409, missing, "given up", 0, {}],
    ["of another key", 409, missing, "of another key", 0, {}],
    ["of an order nobody knows", 409, missing, "of an order nobody knows", 0, {}],
    ["of an order that was cancelled", 409, missing, "of an order that was cancelled", 0, {}],
    ["of an order that was sent", 200, "1", "of an order that was sent", 0, {}],
  ] as const)
    await pack(`${name}, packed`, status, code, packing(bench, box, version, more));

  for (const [batch, box, status, code] of [
    ["in parts", "in parts 3", 200, "1"],
    ["of long ago", "long ago 1", 200, "1"],
    ["of long ago", "long ago 3", 200, "1"],
    ["without a part", "without a part 1", 409, lost],
    ["with a part twice", "with a part twice 1", 409, lost],
    ["of no parts", "of no parts 1", 409, lost],
    ["with parts it does not name", "unnamed 1", 409, lost],
    ["of nothing", "packed", 409, missing],
    ["of somebody else", "of somebody else", 409, missing],
    ["of another tenant", "of another tenant", 409, missing],
    ["with an order that is not ours", "beside a stranger's", 409, missing],
    ["with an order nobody owns", "beside nobody's", 409, missing],
    ["in parts", "packed", 409, missing],
  ] as const)
    await pack(`${box} of a batch ${batch}`, status, code, packing(bench, box, 0, {}, batch));
  const another = { attempt: attemptOf("of another label"), expectedVersion: 0 };
  await pack("another label", 200, "1", post(bench, "/box%202/pack", another));
  await pack("another label by its order", 409, missing, packing(bench, "another label", 0, {}, "of another label"));
  const nobody = { ...another, attempt: keyOf(9) };
  await pack("a batch nobody confirmed", 409, missing, post(bench, "/box%202/pack", nobody));
}

type Shipped = Readonly<{ shipped: number; left: readonly Readonly<{ packageId: string; reason: string }>[] }>;
/** The TypeScript names those it left as they come. */
const sorted = ({ text }: Readonly<{ text: string }>) => {
  const { shipped, left } = JSON.parse(text) as Shipped;
  return JSON.stringify({ shipped, left: [...left].sort((a, b) => (a.packageId < b.packageId ? -1 : 1)) });
};

async function send(bench: Bench, name: string, reason: string | null, ask: Ask, door: "front" | "back" = "front") {
  const { native } = await bench.compare.same(name, 200, ask, { door });
  const { left } = native.json<Shipped>();
  const is = left[0]?.reason ?? null;
  bench.compare.note(name, is === reason ? null : `is ${is}, not ${reason}`);
}

/** What a seller sends off, each once. */
export async function shipped(bench: Bench) {
  const { compare } = bench;
  const attempt = attemptOf("usual");
  for (const [name, packageIds] of [
    ["nothing", []],
    ["no list", "x"],
    ["a number", [1]],
    ["one without a name", [""]],
    ["a long name", ["x".repeat(201)]],
    ["too many", Array.from({ length: 501 }, () => "x")],
  ] as const)
    await refused(bench, `${name} to send`, 400, invalid, post(bench, "/ship", { attempt, packageIds }));

  for (const [reason, boxes] of [
    [
      null,
      [
        "together 1",
        "counted by hand",
        "cheap",
        "dear",
        "in another currency",
        "without a price",
        "beyond a price",
        "letter from eBay",
        "parcel from eBay",
        "without a carrier",
        "by another carrier",
        "with a link",
        "asked back in vain",
        "replaced in vain",
        "packed",
        "sent before",
        "noted",
        "of an order that was sent",
      ],
    ],
    ["short", ["packed in part"]],
    ["test-label", ["for a test"]],
    ["no-tracking", ["without a number", "with a blank number"]],
    [
      "changed",
      [
        "together 2",
        "without a reference",
        "without a label",
        "never bought",
        "perhaps bought",
        "given up",
        "asked back",
        "replaced",
        "perhaps replaced",
        "of an order nobody knows",
        "of an order that was cancelled",
      ],
    ],
  ] as const)
    for (const box of boxes) {
      await send(bench, `${box}, sent`, reason, sending(bench, [box]));
      if (reason === null) await send(bench, `${box}, sent again`, null, sending(bench, [box]), "back");
    }
  for (const [name, batch, box] of [
    ["of two channels", "usual", "of two channels"],
    ["answered for another label", "usual", "answered for another label"],
    ["with a blank reference", "usual", "with a blank reference"],
    ["without a part", "without a part", "without a part 1"],
  ] as const)
    await failed(bench, `${name}, sent`, sending(bench, [box], batch));
  await send(bench, "somebody else's, sent", "changed", sending(bench, ["of somebody else"], "of somebody else"));
  await send(bench, "in parts, sent", null, sending(bench, ["in parts 1", "in parts 2"], "in parts"));
  await send(bench, "long ago, sent", null, sending(bench, ["long ago 1", "long ago 2", "long ago 3"], "of long ago"));

  const many = ["packed", "replaced", ...plain.slice(0, 6), "packed in part", "replaced", "never bought", "x"];
  await compare.same("many, sent", 200, sending(bench, many), { told: sorted });
  // The order went with its first box, so another of its boxes is all that leaves.
  const second = { attempt: attemptOf("of another label"), packageIds: ["box 2", "another label"] };
  await compare.same("another box, sent", 200, post(bench, "/ship", second), { told: sorted });
}

/** Channels that are to be told once more. */
export async function askedAgain(bench: Bench) {
  const { compare } = bench;
  const rejected = "Only a proven rejected tracking write-back can be retried.";
  const unavailable = "Tracking write-back retry is unavailable.";
  const refusedBefore = "refused by its channel";
  for (const other of [undefined, null, "", keyOf(1).toUpperCase().replace("1", "A"), `${keyOf(1)} `])
    await refused(
      bench,
      `the key ${String(other)}`,
      400,
      invalid,
      asking(bench, refusedBefore, 2, { attemptKey: other }),
    );
  await refused(bench, "no version", 400, invalid, asking(bench, refusedBefore, undefined));
  for (const [box, version, code, record] of [
    [refusedBefore, 1, "stale_package"],
    [refusedBefore, 2, unavailable, "packed"],
    ["counted", 5, unavailable],
    ["never bought", 0, missing],
    ["may have told its channel", 2, rejected],
    ["told its channel", 2, rejected],
    ["answered out of turn", 2, rejected],
    ["asked again", 3, rejected],
    ["letter refused by eBay", 2, null],
    ["refused without a carrier", 2, "A tracking retry needs the existing label identifier and carrier."],
    ["answered for another label", 2, foreign],
    [refusedBefore, 2, null],
    [refusedBefore, 2, "stale_package"],
    ["letter refused by its channel", 2, null],
    ["refused twice", 4, null],
  ] as const) {
    const name = `${box} at ${version}, asked again`;
    const ask = asking(bench, box, version, {}, record);
    if (code) await refused(bench, name, 409, code, ask);
    else await compare.same(name, 200, ask);
  }
  await compare.same("the same key again", 200, asking(bench, refusedBefore, 3), { door: "back" });
  await refused(bench, "another key", 409, rejected, asking(bench, refusedBefore, 3, { attemptKey: keyOf(2) }));
}

/** Somebody else changes an order or its label while its package is sent. */
export async function parcelsHeldUp(bench: Bench) {
  const [moved, taken, given, later] = plain.slice(6) as [string, string, string, string];
  const during = async (
    name: string,
    hold: (client: PgPoolClient, side: Side) => Promise<unknown>,
    reason: string | null,
    box: string,
  ) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = send(bench, name, reason, sending(bench, [box]));
        await held.waiting(bench, context);
        await release();
        await answer;
      },
      context,
    );
    await held.align(bench, context);
    await send(bench, `${name}, again`, reason, sending(bench, [box]));
  };
  // Another box of the order leaves first, so this one is sent once more without it.
  const event = `INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name,
      stream_category, event_type, payload, occurred_at, recorded_at, performed_by_user_id, for_account_id)
    SELECT 'parity ' || $1, stream_id, 2, tenant_id, stream_context_name, stream_category, $2, '{}', occurred_at,
      recorded_at, performed_by_user_id, for_account_id
    FROM event_store_events WHERE stream_id = $1`;
  const leaves = async (client: PgPoolClient) => {
    const stream = parcels.recordStream(moved);
    await client.query("UPDATE event_store_streams SET current_version = 2 WHERE stream_id = $1", [stream]);
    await client.query(event, [stream, "fulfillment.channel-fulfillment-record.dispatched"]);
  };
  await during("an order that leaves meanwhile", leaves, null, moved);
  const other = async (client: PgPoolClient) => {
    const stream = parcels.recordStream(taken);
    await client.query("UPDATE event_store_streams SET current_version = 2 WHERE stream_id = $1", [stream]);
    await client.query(event, [stream, "fulfillment.channel-fulfillment-record.parity-noted"]);
  };
  await during("an order that is changed meanwhile", other, "changed", taken);
  const lock = (client: PgPoolClient, box: string) =>
    client.query("SELECT FROM fulfillment_postage_label_operations WHERE operation_id = $1 FOR UPDATE", [
      parcels.purchaseOf(box),
    ]);
  const isVoided = async (client: PgPoolClient) => {
    await lock(client, given);
    const row = parcels.operation(
      `void of ${given}`,
      recordNamed(given),
      parcels.voidKeyOf(parcels.purchaseOf(given)),
      {
        operation_kind: "void-label",
        status: "reserved",
      },
    );
    const columns = Object.keys(row);
    await client.query(
      `INSERT INTO fulfillment_postage_label_operations (${columns.join(", ")})
       VALUES (${columns.map((_, n) => `$${n + 1}`).join(", ")})`,
      Object.values(row),
    );
  };
  await during("a label that is asked back meanwhile", isVoided, "changed", given);
  await during("a label that somebody looks at", (client) => lock(client, later), null, later);
}

/** The host dies before or while a package is sent. */
export async function parcelsCut(bench: Bench) {
  const [first, second] = plain.slice(10) as [string, string];
  await cut(bench, "a package on its way", sending(bench, [first]), held.inserted(parcels.dispatched), 500);
  const last = "fulfillment.channel-fulfillment-record.dispatched";
  await cut(bench, "the commit of a package", sending(bench, [second]), held.committing(last), 200);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function parcelsAtOnce(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  const count = async (type: string, boxes: readonly string[]) => {
    const text = "SELECT count(*) FROM event_store_events WHERE event_type = $1 AND stream_id = ANY($2)";
    const names = boxes.flatMap((box) => [parcels.recordStream(box), parcels.packageStream(recordNamed(box))]);
    return Number((await native.query<{ count: string }>(text, [type, names])).rows[0]!.count);
  };
  const must = (name: string, found: number, right: number) =>
    compare.note(name, found === right ? null : `${found}, not ${right}`);
  const crowd = (name: string, ask: (n: number) => Ask, allowed: readonly number[] = [200]) =>
    atOnce(
      bench,
      name,
      allowed,
      Array.from({ length: 10 }, (_, n) => ask(n)),
    );
  const boxes = plain.slice(12, 28);
  const answers = await crowd("the same packages", (n) => sending(bench, n % 3 ? boxes : [...boxes].reverse()));
  for (const answer of answers) must("the same packages", answer.json<Shipped>().shipped, boxes.length);
  must("the same packages", await count(parcels.dispatched, boxes), boxes.length);
  must(
    "the orders of the same packages",
    await count("fulfillment.channel-fulfillment-record.dispatched", boxes),
    boxes.length,
  );
  const [box] = plain.slice(28) as [string];
  const packs = await crowd("one package", () => packing(bench, box, 0), [200, 409]);
  must("one package", packs.filter(({ status }) => status === 200).length, 1);
  must("one package", await count("fulfillment.channel-package.packed", [box]), 1);
}
