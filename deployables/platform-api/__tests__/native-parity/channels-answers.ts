import type { JsonValue } from "@chase-sets/primitives/json";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { fact, link, operation } from "./channels-listings";
import { differences, drift } from "./channels-reads";
import { connections, listing, named, onChannel, print, words, type Row } from "./channels-words";
import { byOwner, context, count, doors, everywhere, post, stored } from "./channels-writes";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import * as feedback from "./platform-operations-feedback";
import { ago, hour, minute } from "./times";

const { selling, ebay, setup, gone, resting, ofStranger } = connections;
const align = (bench: Bench) => feedback.align(bench, context);

let last = 1_999;
const next = () => (last += 1);
/** Listings that differ from their channel. A case takes those nobody answered yet. */
const open = Array.from({ length: 70 }, next);
let taken = 0;
const fresh = () => open[(taken += 1) - 1]!;
/** One that stays as it is, and those that are special. */
const untouched = next();
const odd = {
  structural: next(),
  accepted: next(),
  another: next(),
  unlisted: next(),
  unwanted: next(),
  eventless: next(),
  delisted: next(),
  over: next(),
  busy: next(),
  sent: next(),
  overtaken: next(),
  unread: next(),
  untrue: next(),
} as const;
/** From here on there are none. */
const nobodys = 2_900;

const observed = (n: number) => print(`observed ${n}`);
const wanted = (n: number) => print(`wanted ${n}`);
const later = (n: number) => print(`wanted later ${n}`);
type Seen = Readonly<{ observed?: string; wanted?: string }>;
const keyOf = (n: number, revision: number | string = 0, change: Seen = {}) =>
  `${revision}.${change.observed ?? observed(n)}.${change.wanted ?? wanted(n)}.${onChannel(n)}`;

/** What Chase Sets wants of a listing, as its event says it. */
const desired = (connection: number, n: number, hash: string, isOver = false): Readonly<Record<string, JsonValue>> => ({
  connectionId: named(connection),
  channelListingId: onChannel(n),
  listingId: listing(n),
  listingRevision: 1,
  desiredStateSequence: 1,
  desiredStateHash: hash,
  ...(isOver
    ? {
        intent: "delist",
        delist: {
          channelListingId: onChannel(n),
          listingRevision: 1,
          lastPublishedPrice: { amountMinor: 1_000, currency: "USD" },
          lastPublishedQuantity: 3,
          delistReasons: ["sold-out"],
        },
      }
    : {
        intent: "update",
        draft: {
          channelListingId: onChannel(n),
          listingRevision: 1,
          title: words,
          description: `${words}\r\n\u2028`,
          categoryKey: "Pokémon",
          conditionKey: "near-mint",
          price: { amountMinor: 1_000 + n, currency: "USD" },
          quantity: 3,
          attributes: [
            { key: "zeta", value: words },
            { key: "alpha", value: "" },
          ],
        },
      }),
});

async function tell(
  { databases }: Bench,
  streamId: string,
  eventType: string,
  payload: Readonly<Record<string, JsonValue>>,
) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context: byOwner,
      events: [{ eventType, payload }],
    });
}
const wants = (bench: Bench, connection: number, n: number, hash: string, isOver = false) =>
  tell(
    bench,
    `channels.channel-listing-${onChannel(n)}`,
    "channels.channel-listing.desired-state-changed",
    desired(connection, n, hash, isOver),
  );
async function into({ databases }: Bench, table: string, rows: readonly Row[]) {
  for (const side of sides) for (const row of rows) await insert(databases.on(side, context), table, row);
}

const member = (n: number, change: Row = {}) => ({
  identity: `listing:${onChannel(n)}`,
  kind: "foreign-edit",
  expectedFingerprint: wanted(n),
  observedFingerprint: observed(n),
  settlement: "open",
  decisionRevision: 0,
  recoveryRequested: false,
  ...change,
});
/** What a run left for the seller, with the digest it is kept under. */
const generation = (members: readonly ReturnType<typeof member>[]) => {
  const told = members.map((one) => [one.identity, one.kind, one.expectedFingerprint, one.observedFingerprint]);
  return { generation: 7, fingerprint: print(JSON.stringify([7, told])), members, resolution: null };
};

const values = (amountMinor: number) => ({ amountMinor, currency: "USD", quantity: 3 });
const succeeded = {
  status: "succeeded",
  claimant_kind: "inline",
  attempt_count: 1,
  terminal_at: ago(minute),
  link_write_state: "applied",
};

/** What a run found of a store whose listings somebody changed, and what Chase Sets wants of each. */
export async function found(bench: Bench) {
  const { compare, at } = bench;
  const every = [...open, untouched, ...Object.values(odd)];
  const wish = (n: number) => {
    const isOver = n === odd.delisted || n === odd.over;
    return [n === odd.unwanted ? later(n) : wanted(n), isOver] as const;
  };
  for (const n of every) if (n !== odd.eventless) await wants(bench, resting, n, ...wish(n));
  await into(
    bench,
    "channels_channel_listing_links",
    every.map((n) => {
      const [hash, isOver] = wish(n);
      return link(n, {
        connection_id: named(resting),
        last_desired_listing_revision: 1,
        last_desired_state_sequence: 1,
        last_desired_state_hash: hash,
        last_desired_intent: isOver ? "delist" : "update",
        last_desired_payload: desired(resting, n, hash, isOver),
        publish_state: n === odd.over ? "delisted" : "published",
        last_stream_version: 1,
      });
    }),
  );
  await into(
    bench,
    "channels_listing_publication_facts",
    every.map((n) => fact(n)),
  );
  await into(
    bench,
    "channel_reconciliation_items",
    every.map((n) => ({
      connection_id: named(resting),
      channel_listing_id: onChannel(n),
      listing_id: listing(n),
      run_generation: 3,
      classification: n === odd.structural ? "structural" : "foreign-edit",
      observed_fingerprint: observed(n),
      expected_material_fingerprint: wanted(n),
      settled: false,
      updated_at: ago(hour),
      revision: 1,
      compared_values: { observed: values(1_205 + n), expected: values(1_000 + n) },
    })),
  );
  const waiting = (n: number, change: Row) => operation(n, { connection_id: named(resting), ...change });
  await into(bench, "channel_outbound_operations", [
    waiting(odd.busy, { source_desired_state_sequence: 1, source_stream_version: 1 }),
    waiting(odd.sent, { ...succeeded, source_desired_state_sequence: 1, source_stream_version: 1 }),
    waiting(odd.overtaken, { ...succeeded, source_desired_state_sequence: 2 }),
  ]);
  const changes: Readonly<Record<number, Row>> = {
    [odd.structural]: { kind: "structural" },
    [odd.accepted]: { settlement: "accepted" },
    [odd.another]: { observedFingerprint: print("something else") },
  };
  const members = every.filter((n) => n !== odd.unlisted).map((n) => member(n, changes[n]));
  await everywhere(bench, "UPDATE channel_reconciliation_state SET drift_generation = $1 WHERE connection_id = $2", [
    JSON.stringify(generation(members)),
    named(resting),
  ]);
  const { native } = await compare.same("a store somebody changed", 200, at(differences(resting), "owner"));
  const keys = native.json<Readonly<{ rows: readonly Readonly<{ key: string }>[] }>>().rows.map(({ key }) => key);
  const isRight = keys.length === 50 && keys.every((key) => every.some((n) => keyOf(n) === key));
  compare.note("the keys of a store", isRight ? null : `are ${keys.length} others`);
}

/** When a look is due next is after now, on each side after its own, which `looks` looks at. */
const tables = [
  ["channel_drift_decisions", "connection_id, channel_listing_id"],
  ["channel_drift_decision_operations", "operation_id"],
  ["channel_outbound_operations", "operation_id"],
  ["channel_outbound_lanes", "connection_id, channel_listing_id"],
  ["channels_ebay_listing_looks", "connection_id, external_listing_id, variation"],
].map(([table, key]) => [
  table!,
  `SELECT (to_jsonb(row) - 'due_at')::text AS row FROM ${table} row ORDER BY ${key}`,
]) as readonly (readonly [table: string, sql: string])[];
async function alike({ compare, databases }: Bench, when: string) {
  for (const [table, sql] of tables)
    await compare.rows(`${table}, ${when}`, (side: Side) => databases.on(side, context), sql);
}
async function kept({ databases }: Bench) {
  const all = await Promise.all(tables.map(([, sql]) => databases.on("native", context).query(sql)));
  return JSON.stringify(all.map(({ rows }) => rows));
}

type Choice = "accept" | "repush";
const pathOf = (connection: number | string, which: string, choice: Choice) =>
  `${drift(connection)}/${which}/${choice}`;
const seenOf = (n: number) => ({ observedFingerprint: observed(n), expectedMaterialFingerprint: wanted(n) });
const keep = (
  bench: Bench,
  n: number,
  revision: unknown,
  operationId: unknown,
  change: Row = {},
  on: number = resting,
) =>
  post(bench, pathOf(on, onChannel(n), "accept"), {
    expectedDecisionRevision: revision,
    operationId,
    ...seenOf(n),
    ...change,
  });
const restore = (
  bench: Bench,
  n: number,
  revision: unknown,
  operationId: unknown,
  change: Row = {},
  on: number = resting,
) => post(bench, pathOf(on, onChannel(n), "repush"), { operationId, expectedDecisionRevision: revision, ...change });
const all = (bench: Bench, decision: unknown, keys: unknown, on: number | string = resting, more: Row = {}) =>
  post(bench, differences(on), { decision, keys, ...more });

const statuses = {
  "invalid-command": 400,
  "not-found": 404,
  "operation-reused": 409,
  "stale-decision": 409,
  "stale-fingerprints": 409,
  ineligible: 409,
  unavailable: 503,
} as const;
type Code = keyof typeof statuses;
/** How many answers there are, and whether the seller keeps what the channel shows. */
type Stands = readonly [revision: number, isKept: boolean];
type Said = Readonly<{
  revision: number;
  accepted: unknown;
  repushRequested: boolean;
  error?: Readonly<{ code: string }>;
}>;

async function answered(bench: Bench, name: string, ask: Ask, right: Stands | Code, door: Door = "front") {
  const status = typeof right === "string" ? statuses[right] : 200;
  const { native } = await bench.compare.same(`${name}, ${door}`, status, ask, { door });
  const said = () => {
    const { error, revision, accepted, repushRequested } = native.json<Said>();
    return error ? error.code : [revision, accepted !== null, repushRequested];
  };
  expected(bench, name, native, said, typeof right === "string" ? right : [...right, false]);
}
async function settled(bench: Bench, name: string, ask: Ask, right: Row, door: Door = "front") {
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, ask, { door });
  expected(bench, name, native, () => native.json<Row>(), right);
}

/** One listing after the other, where either host goes on with what the other stored. */
export async function oneByOne(bench: Bench) {
  const { compare, at } = bench;
  for (let round = 0; round < 4; round += 1) {
    const n = fresh();
    const [here, there]: readonly [Door, Door] = round % 2 ? ["back", "front"] : ["front", "back"];
    const name = (word: string) => `${word} of ${round} ${words}`;
    const step = (what: string, ask: Ask, right: Stands | Code, door: Door = here) =>
      answered(bench, `${what}, round ${round}`, ask, right, door);
    const first = keep(bench, n, 0, name("one"));
    await step("a change that is kept", first, [1, true]);
    const before = await stored(bench);
    for (const door of [there, here]) await step("kept again", first, [1, true], door);
    for (const door of doors) {
      const reused = "operation-reused";
      await step("the same name for another answer", restore(bench, n, 0, name("one")), reused, door);
      await step("the same name for another listing", keep(bench, untouched, 0, name("one")), reused, door);
      for (const revision of [0, 2])
        await step(`an answer after ${revision}`, keep(bench, n, revision, name("two")), "stale-decision", door);
      for (const change of [{ observedFingerprint: print("no") }, { expectedMaterialFingerprint: print("no") }]) {
        const ask = keep(bench, n, 1, name("two"), change);
        await step("an answer to something else", ask, "stale-fingerprints", door);
      }
    }
    compare.note("what was answered before", (await stored(bench)) === before ? null : "stored something");
    await alike(bench, `kept, round ${round}`);

    const second = restore(bench, n, 1, name("two"));
    await step("a listing that is restored", second, [3, false], there);
    for (const door of [here, there]) await step("restored again", second, [3, false], door);
    await step("the answer before", first, "stale-decision", there);
    for (const door of doors)
      await step("restored while it is on its way", restore(bench, n, 3, name("three")), "unavailable", door);
    await align(bench);
    await alike(bench, `restored, round ${round}`);
    await step("kept after all", keep(bench, n, 3, name("three")), [4, true]);
    await step("the answer before that", second, "stale-decision", there);
    await alike(bench, `kept after all, round ${round}`);
  }
  await compare.same("the store after it", 200, at(differences(resting), "owner"));

  const both = [keep, restore];
  for (const [name, n, ways, right] of [
    ["one that is not the seller's to settle", odd.structural, both, "ineligible"],
    ["one that is settled", odd.accepted, both, "ineligible"],
    ["one that a run found otherwise", odd.another, both, "ineligible"],
    ["one that no run left", odd.unlisted, both, "ineligible"],
    ["one nobody compared", nobodys, both, "not-found"],
    ["one nothing is wanted of", odd.eventless, [restore], "unavailable"],
    ["one that is over", odd.over, [restore], "unavailable"],
    ["one that is being sent", odd.busy, [restore], "unavailable"],
    ["one that something newer was sent of", odd.overtaken, [restore], "unavailable"],
    ["one that is wanted otherwise by now", odd.unwanted, [keep], [1, true]],
    ["one that was sent before", odd.sent, [restore], [2, false]],
    ["one that ends", odd.delisted, [restore], [2, false]],
  ] as const satisfies readonly (readonly [string, number, readonly (typeof keep)[], Stands | Code])[]) {
    for (const way of ways)
      for (const door of doors) await answered(bench, name, way(bench, n, 0, `odd ${n}`), right, door);
    await align(bench);
    await alike(bench, name);
  }
}

/** Histories and rows nobody writes. */
export async function unread(bench: Bench) {
  const stream = `channels.channel-drift-decision-${named(resting)}-${onChannel(odd.unread)}`;
  await tell(bench, stream, "channels.channel-drift.parked", { connectionId: named(resting) });
  await into(bench, "channel_drift_decisions", [
    {
      connection_id: named(resting),
      channel_listing_id: onChannel(odd.untrue),
      revision: 5,
      repush_requested: false,
      updated_at: ago(hour),
    },
  ]);
  // What the run of this store left is kept under another digest than its own.
  const seen = { observedFingerprint: print("observed 100"), expectedMaterialFingerprint: print("expected 100") };
  for (const [way, change] of [
    [keep, seen],
    [restore, {}],
  ] as const) {
    for (const revision of [0, 1])
      await answered(bench, "an answer nobody can read", way(bench, odd.unread, revision, "unread"), "unavailable");
    await answered(bench, "a row that says something else", way(bench, odd.untrue, 0, "untrue"), "unavailable");
    await answered(bench, "a row that says more", way(bench, odd.untrue, 5, "untrue"), "stale-decision");
    await answered(bench, "a run nobody can read", way(bench, 100, 0, "a run", change, selling), "unavailable");
  }
  await align(bench);
  await alike(bench, "what nobody can read");
}

/** Many at once, each of which stands by itself. */
export async function together(bench: Bench) {
  const { compare } = bench;
  const some = () => [fresh(), fresh(), fresh()] as const;
  const [[a, b, c], [d, e, f]] = [some(), some()];
  const kept = [
    keyOf(a),
    keyOf(b),
    keyOf(c, 3),
    keyOf(c, 0, { observed: print("no") }),
    keyOf(c, 0, { wanted: print("no") }),
    ...[odd.unlisted, odd.structural, nobodys].map((n) => keyOf(n)),
  ];
  // The key of what a seller kept names the answers before it, so it has moved on by now.
  const restored = [keyOf(c), keyOf(odd.busy), keyOf(d), keyOf(a, 1), keyOf(b)];
  for (const [name, decision, keys, right, order] of [
    ["some that are kept", "keep", kept, { settled: 2, changed: 6 }, ["front", "back"]],
    ["some that are restored", "restore", restored, { settled: 3, changed: 2 }, ["back", "front"]],
  ] as const)
    for (const door of order) {
      await settled(bench, name, all(bench, decision, keys), right, door);
      await align(bench);
      await alike(bench, `${name}, ${door}`);
    }

  // One that fails ends the rest, and what was settled before it stands.
  const failing = all(bench, "restore", [keyOf(e), keyOf(odd.eventless), keyOf(f)]);
  for (const door of doors) {
    await answered(bench, "one that fails among others", failing, "unavailable", door);
    await align(bench);
    await alike(bench, `one that fails among others, ${door}`);
  }
  const page = [...Array.from({ length: 12 }, fresh), ...Array.from({ length: 38 }, (_, n) => nobodys + n)];
  const keys = page.map((n) => keyOf(n));
  for (const door of doors) {
    const right = { settled: 12, changed: 38 };
    await settled(bench, "a whole page", all(bench, "keep", keys), right, door);
  }
  await alike(bench, "a whole page");
  await compare.same("the store after a page", 200, bench.at(differences(resting), "owner"));
}

/** Listings on eBay, whose last look is what is answered. */
const onEbay = {
  kept: [1_800, 1_801],
  restored: [1_802, 1_803],
  sending: 1_873,
  once: 1_871,
  wordless: 1_810,
  // For the cases after `looks`.
  spare: [1_804, 1_805, 1_806, 1_807, 1_808, 1_809],
} as const;
const lookOf = (n: number, finding: string = print(`finding ${n}`), hash: string = wanted(n)) =>
  `0.${finding}.${hash}.${onChannel(n)}`;
/** Sets when each look of the store is due to one time on both sides. */
const evenly = (bench: Bench) =>
  everywhere(bench, "UPDATE channels_ebay_listing_looks SET due_at = $1 WHERE connection_id = $2", [
    ago(0),
    named(setup),
  ]);

export async function looks(bench: Bench) {
  const { compare, at, databases } = bench;
  const { kept, restored, sending, once, wordless, spare } = onEbay;
  for (const n of [...kept, ...restored, sending, ...spare]) {
    await wants(bench, setup, n, wanted(n));
    await everywhere(
      bench,
      `UPDATE channels_channel_listing_links SET last_desired_listing_revision = 1, last_desired_state_sequence = 1,
          last_desired_intent = 'update', last_desired_payload = $1 WHERE channel_listing_id = $2`,
      [JSON.stringify(desired(setup, n, wanted(n))), onChannel(n)],
    );
  }
  const looked = named(setup);
  await everywhere(bench, "UPDATE channels_ebay_listing_looks SET answer = NULL WHERE connection_id = $1", [looked]);
  type Keys = Readonly<{ rows: readonly Readonly<{ key: string }>[] }>;
  const read = async (when: string) => {
    const { native } = await compare.same(`eBay ${when}`, 200, at(differences(setup), "owner"));
    return native.json<Keys & Readonly<{ ended: Keys }>>();
  };
  const { rows, ended } = await read("before an answer");
  const isRight = rows.some(({ key }) => key === lookOf(1_820));
  compare.note("a key of eBay's", isRight ? null : `is ${rows[0]?.key}`);
  const [one, other] = ended.rows.map(({ key }) => key) as [string, string];
  /** `again` is what the second host answers, where that is something else. */
  const step = async (name: string, decision: string, keys: readonly string[], right: Row, again = right) => {
    for (const [door, answer] of [
      ["front", right],
      ["back", again],
    ] as const) {
      await settled(bench, name, all(bench, decision, keys, setup), answer, door);
      await alike(bench, `${name}, ${door}`);
    }
  };
  const some = (...listings: readonly number[]) => listings.map((n) => lookOf(n));
  const sent = { settled: 1, changed: 0, sending: true };
  await step("kept on eBay", "keep", some(...kept, once), { settled: 2, changed: 1 });
  const mixed = some(...restored, sending, wordless, once, nobodys);
  await step("restored on eBay", "restore", mixed, { settled: 2, changed: 4, sending: true });
  await step("kept once it was restored", "keep", some(restored[0]), { settled: 1, changed: 0 });
  await step("restored once it was kept", "restore", some(kept[0]), sent);
  const elsewhere = [lookOf(1_811, print("something else")), lookOf(1_811, undefined, print("no"))];
  for (const decision of ["keep", "restore"])
    await step("changed since", decision, elsewhere, { settled: 0, changed: 2 });
  await step("an end that is restored", "restore", [one], { settled: 0, changed: 1 });
  const wrong = one.replace(/\.[0-9a-f]{64}\./u, `.${print("no")}.`);
  await step("an end that was another", "keep", [wrong], { settled: 0, changed: 1 });
  const ends = [one, lookOf(1_812)];
  await step("an end that is seen", "keep", ends, { settled: 2, changed: 0 }, { settled: 1, changed: 1 });

  // What is no key ends the rest, and what was settled before it stands.
  const broken = all(bench, "keep", [lookOf(1_813), other, "0.1.2.3", lookOf(1_814)], setup);
  for (const door of doors) {
    await answered(bench, "one that is no key", broken, "invalid-command", door);
    await alike(bench, `one that is no key, ${door}`);
  }
  await read("after all of it");
  await settled(bench, "eBay's without a look", all(bench, "keep", some(1_800), ebay), { settled: 0, changed: 1 });

  // What was sent is looked at after a quarter of an hour.
  for (const side of sides) {
    const { rows } = await databases.on(side, context).query<{ off: string | null }>(
      `SELECT max(abs(extract(epoch FROM due_at - now()) - 900))::text AS off FROM channels_ebay_listing_looks
        WHERE answer = 'restore' AND connection_id = $1`,
      [looked],
    );
    const off = Number(rows[0]!.off ?? 900);
    compare.note(`the next look of ${side}`, off < 300 ? null : `is ${off} s off`);
  }
  await evenly(bench);
}

/** What cannot be said stores nothing, and is refused in the same words. */
export async function refusals(bench: Bench) {
  const { compare, at } = bench;
  const [events, rows] = [await stored(bench), await kept(bench)];
  const n = untouched;
  const refused = (name: string, ask: Ask, code: Code = "invalid-command") => answered(bench, name, ask, code);
  for (const way of [keep, restore]) {
    for (const revision of [-1, 0.5, "0", null, 2 ** 53, undefined])
      await refused(`an answer after ${revision}`, way(bench, n, revision, "refused"));
    for (const operation of ["", 7, null, undefined, "🐉".repeat(257)])
      await refused(`an answer called ${operation}`, way(bench, n, 0, operation));
    await refused("an answer that says more", way(bench, n, 0, "refused", { more: 1 }));
    for (const [whose, on] of [
      ["nobody", 99],
      ["another account", ofStranger],
      ["one that ended", gone],
    ] as const)
      await refused(`an answer of ${whose}`, way(bench, n, 0, "refused", {}, on), "not-found");
  }
  for (const change of [
    { observedFingerprint: undefined },
    { observedFingerprint: null },
    { observedFingerprint: "a" },
    { observedFingerprint: observed(n).toUpperCase() },
    { expectedMaterialFingerprint: `${wanted(n)}0` },
    { expectedMaterialFingerprint: `${wanted(n)}\n` },
  ])
    await refused(`a change kept with ${JSON.stringify(change)}`, keep(bench, n, 0, "refused", change));
  await refused("a listing restored with more", restore(bench, n, 0, "refused", seenOf(n)));
  const body = { operationId: "refused", expectedDecisionRevision: 0 };
  for (const [which, code] of [
    ["x".repeat(513), "invalid-command"],
    ["x".repeat(512), "not-found"],
    ["%F0%9F%90%89", "not-found"],
    [`%20${onChannel(n)}`, "not-found"],
    [onChannel(n).toLowerCase(), "not-found"],
  ] as const)
    await refused(`the listing ${which}`, post(bench, pathOf(resting, which, "repush"), body), code);
  await refused("a connection with a long name", post(bench, pathOf("x".repeat(513), "x", "repush"), body));

  const good = keyOf(n);
  for (const on of [resting, setup]) {
    for (const [name, decision, keys] of [
      ["no decision", undefined, [good]],
      ["a decision nobody knows", "leave", [good]],
      ["no keys", "keep", undefined],
      ["one key", "keep", good],
      ["a number", "keep", [good, 7]],
      ["none", "keep", []],
      ["the same twice", "keep", [good, keyOf(nobodys), good]],
      ["more than a page", "keep", Array.from({ length: 51 }, (_, more) => keyOf(nobodys + more))],
    ] as const)
      await refused(`answers to ${name}, ${on}`, all(bench, decision, keys, on));
    await refused(`answers with more, ${on}`, all(bench, "keep", [good], on, { more: 1 }));
  }
  for (const key of [
    "",
    "0",
    keyOf(n, "00"),
    keyOf(n, "-1"),
    keyOf(n, "1e3"),
    keyOf(n, "1".repeat(16)),
    keyOf(n, 0, { observed: observed(n).toUpperCase() }),
    `${good} `,
    `${good}\u00a0x`,
    `0.${observed(n)}.${wanted(n)}.`,
    `0.${observed(n)}.${wanted(n)}.${"x".repeat(513)}`,
  ]) {
    await refused(`an answer to ${JSON.stringify(key)}`, all(bench, "restore", [good, key]));
    await refused(`an answer on eBay to ${JSON.stringify(key)}`, all(bench, "restore", [key], setup));
  }
  for (const on of [99, ofStranger, gone]) {
    await refused(`answers of ${on}`, all(bench, "keep", [good], on), "not-found");
    await refused(`no answers of ${on}`, all(bench, "keep", [], on));
  }
  for (const path of [
    pathOf(resting, onChannel(n), "accept"),
    pathOf(resting, onChannel(n), "repush"),
    differences(resting),
  ])
    for (const body of [undefined, "", "{", "null", "[]", '"x"', "7", "{}"])
      await refused(`${path} of ${body}`, at(path, "owner", { method: "POST", body }));

  // The TypeScript API fails at what the database cannot store, and the native host refuses it.
  for (const [name, ask, status, code] of [
    ["a name with a zero", restore(bench, n, 0, "a\0"), 503, "invalid_input"],
    ["a name with half a character", restore(bench, n, 0, "a\ud83d"), 503, "invalid-command"],
    ["a key with a zero", all(bench, "keep", [`${good}\0`]), 503, "invalid_input"],
    ["a key of eBay with a zero", all(bench, "keep", [`${good}\0`], setup), 503, "invalid_input"],
    ["a key with half a character", all(bench, "keep", [`${good}\ud83d`]), 200, "invalid-command"],
  ] as const) {
    await compare.alone(name, "typescript", ask, "front", status);
    const { text } = await compare.alone(name, "native", ask, "front", 400);
    compare.note(name, text.includes(`"${code}"`) ? null : "is refused as something else");
  }
  await align(bench);
  compare.note("what was refused", (await stored(bench)) === events ? null : "was stored");
  compare.note("what was refused", (await kept(bench)) === rows ? null : "changed a table");
}

export async function writers(bench: Bench) {
  const body = { operationId: "nobody's", expectedDecisionRevision: 0 };
  await everyCaller(bench, "channels.manage", [
    ["POST", pathOf("nobody", "x", "accept"), 400],
    ["POST", pathOf("nobody", "x", "accept"), 404, { body: { ...body, ...seenOf(untouched) } }],
    ["POST", pathOf("nobody", "x", "repush"), 404, { body }],
    ["POST", differences("nobody"), 404, { body: { decision: "keep", keys: [keyOf(untouched)] } }],
  ]);
}

/** Somebody else has what an answer needs for a moment, or takes its name first. */
export async function heldUp(bench: Bench) {
  const wait = async (
    name: string,
    right: Stands | Code,
    ask: Ask,
    hold: (client: PgPoolClient, side: Side) => Promise<unknown>,
  ) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const done = answered(bench, name, ask, right);
        await held.waiting(bench, context);
        await release();
        await done;
      },
      context,
    );
    await align(bench);
    await alike(bench, name);
  };
  const [a, b, c] = [fresh(), fresh(), fresh()];
  const locked = (table: string, n: number) => (client: PgPoolClient) =>
    client.query(`SELECT FROM ${table} WHERE channel_listing_id = $1 FOR UPDATE`, [onChannel(n)]);
  const behind = "a change kept behind a run";
  await wait(behind, [1, true], keep(bench, a, 0, behind), locked("channel_reconciliation_items", a));
  await into(bench, "channel_outbound_lanes", [{ connection_id: named(resting), channel_listing_id: onChannel(b) }]);
  const lane = "a listing restored behind its lane";
  await wait(lane, [2, false], restore(bench, b, 0, lane), locked("channel_outbound_lanes", b));
  await wait("a name somebody took", "operation-reused", keep(bench, c, 0, "taken"), (client) =>
    insert(client, "channel_drift_decision_operations", {
      operation_id: "taken",
      connection_id: named(resting),
      channel_listing_id: onChannel(c),
      command_kind: "accept",
      command_fingerprint: print("taken"),
      resulting_revision: 1,
      recorded_at: ago(minute),
    }),
  );
}

/** The host dies before or while an answer is stored, a caller leaves, and a host has one connection. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const kinds = feedback.deaths("channels.channel-drift.accepted");
  for (const death of kinds) {
    const name = `kept after a death at ${death[0]}`;
    const ask = keep(bench, fresh(), 0, name);
    await feedback.dies(bench, death, ask, 503, context);
    for (const door of doors) await answered(bench, name, ask, [1, true], door);
  }
  const table = "channel_outbound_operations";
  const queue = ["the queue", { table, on: `BEFORE INSERT ON ${table}`, when: "true" }, false] as const;
  const one = restore(bench, fresh(), 0, "a death at the queue");
  await feedback.dies(bench, queue, one, 503, context);
  await alike(bench, "after a death at the queue");
  for (const door of doors) await answered(bench, "restored after a death", one, [2, false], door);
  const look = all(bench, "restore", [lookOf(onEbay.spare[0])], setup);
  await feedback.dies(bench, queue, look, 503, context);
  const sent = { settled: 1, changed: 0, sending: true };
  for (const door of doors) await settled(bench, "restored on eBay after a death", look, sent, door);
  await alike(bench, "after every death");

  const left = keep(bench, fresh(), 0, "of a caller who left");
  await feedback.leaves(bench, kinds[0][1], left, 1, context);
  await answered(bench, "the answer of a caller who left, again", left, [1, true]);

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await answered(bench, "kept with one connection", keep(bench, fresh(), 0, "one connection"), [1, true]);
  await answered(bench, "restored with one connection", restore(bench, fresh(), 0, "one more"), [2, false]);
  const some = all(bench, "restore", [keyOf(fresh()), keyOf(fresh())]);
  await settled(bench, "some with one connection", some, { settled: 2, changed: 0 });
  const looked = all(bench, "restore", [lookOf(onEbay.spare[1]), lookOf(1_815)], setup);
  await settled(bench, "eBay's with one connection", looked, { settled: 1, changed: 1, sending: true });
  await compare.same("a store with one connection", 200, bench.at(differences(setup), "owner"));
  await bench.restart();
  await align(bench);
  await alike(bench, "with one connection");
  await evenly(bench);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  for (let round = 0; round < 3; round += 1) {
    const [a, b, c] = [fresh(), fresh(), fresh()];
    const same = feedback.times(() => keep(bench, a, 0, `kept ${round}`));
    await feedback.crowd(bench, "one answer many times", [200], same, () => 1, context);
    const again = feedback.times(() => restore(bench, b, 0, `restored ${round}`));
    await feedback.crowd(bench, "one listing restored many times", [200], again, () => 2, context);
    const many = feedback.times((n) => keep(bench, c, 0, `many ${round} ${n}`));
    await feedback.crowd(bench, "many answers to one", [200, 409], many, (done) => done, context);

    const looked = onEbay.spare[2 + round]!;
    const restored = feedback.times(() => all(bench, "restore", [lookOf(looked)], setup));
    await feedback.crowd(bench, "one look answered many times", [200, 503], restored, () => 0, context);
    for (const n of [b, looked]) {
      const queued = "SELECT count(*) FROM channel_outbound_operations WHERE channel_listing_id = $1";
      const sent = await count(bench, queued, [onChannel(n)]);
      compare.note("what many restored", sent === 1 ? null : `is sent ${sent} times`);
    }
  }
  const untrue = await count(
    bench,
    `SELECT count(*) FROM channel_drift_decisions d JOIN event_store_streams s
        ON s.stream_id = 'channels.channel-drift-decision-' || d.connection_id || '-' || d.channel_listing_id
      WHERE d.connection_id = $1 AND d.revision <> s.current_version`,
    [named(resting)],
  );
  compare.note("the rows of answers", untrue === 0 ? null : `${untrue} say something else than their events`);
  await feedback.gaps(bench, context);
}
