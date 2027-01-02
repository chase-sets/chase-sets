import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { path as earnings } from "./channels-earnings";
import { checks, more } from "./channels-orders";
import { one, publication, sales } from "./channels-reads";
import { connections, failsAlike, named, number, words, type Row } from "./channels-words";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { expected } from "./payments-reads";
import { ago, day, hour } from "./times";
import { writesIn } from "./writes";

const { selling, setup, gone, resting, quiet } = connections;
export const context = "channels";
export const doors = ["front", "back"] as const;
const turned = (n: number): readonly Door[] => (n % 2 ? ["back", "front"] : doors);

export const stream = (connection: number) => `channels.channel-publication-configuration-${named(connection)}`;
export const kindOf = (kind: string) => `channels.channel-publication-configuration.${kind}`;
export const { align, stored, dies, leaves, crowd, gaps } = writesIn(context);

export const toCheck = (connection: number | string) => `${one(connection)}/orders-to-check`;
export const settingsOf = (connection: number | string) => `${publication(connection)}/settings`;
export const messageOf = (connection: number | string) => `${publication(connection)}/shipped-message`;
export const decisionOf = (connection: number | string, dimension: string, key: string) =>
  `${publication(connection)}/mappings/${dimension}/${key}/decision`;
export const stampCost = `${earnings}/stamp-cost`;

export const put = ({ at }: Bench, path: string, body: unknown, caller: CallerName = "owner") =>
  at(path, caller, { method: "PUT", body });
export const post = ({ at }: Bench, path: string, body: unknown, caller: CallerName = "owner") =>
  at(path, caller, { method: "POST", body });

export const plain = {
  titlePrefix: "",
  titleSuffix: "",
  descriptionFooter: "",
  categoryAllowlist: null,
  excludedListingIds: [],
};
export const good = { enabled: true, template: "On its way: {trackingLink}" };
export const settings = (bench: Bench, seen: unknown, change: Row = {}, connection: number = selling) =>
  put(bench, settingsOf(connection), { expectedStreamVersion: seen, settings: { ...plain, ...change } });
export const message = (bench: Bench, seen: unknown, change: Row = {}, connection: number = selling) =>
  put(bench, messageOf(connection), { expectedStreamVersion: seen, shippedMessage: { ...good, ...change } });
export const turn = (bench: Bench, enabled: boolean, connection: number = selling) =>
  post(bench, sales(connection), { enabled });
export const answer = (bench: Bench, order: number, outcome: string, connection: number = selling) =>
  post(bench, toCheck(connection), { orderNumber: number(order), outcome });

export const stale = "stream-version-conflict";
/** What a change of a connection's configuration comes to: its version, or why nothing was changed. */
type Right = readonly [kind: "applied" | "unchanged", version: number] | readonly [kind: "refused", code: string];
type Said = Readonly<{ kind: string; streamVersion?: number; code?: string }>;
export async function said(bench: Bench, name: string, ask: Ask, right: Right, door: Door = "front") {
  const { native } = await bench.compare.same(`${name}, ${door}`, right[1] === stale ? 409 : 200, ask, { door });
  const told = () => {
    const { kind, streamVersion, code } = native.json<Said>();
    return [kind, streamVersion ?? code];
  };
  expected(bench, name, native, told, right);
}

export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};
/** The one number a query of the native side tells. */
export const count = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  const { rows } = await databases.on("native", context).query<{ count: string | null }>(sql, [...values]);
  return Number(rows[0]?.count ?? 0);
};
/** The version a connection's configuration has. */
export const seen = (bench: Bench, connection: number) =>
  count(bench, "SELECT current_version AS count FROM event_store_streams WHERE stream_id = $1", [stream(connection)]);

export const byOwner = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;

/** Stores events of a connection's configuration on both sides, the first ones unless they come after a version. */
async function tell(
  { databases }: Bench,
  connection: number,
  events: readonly (readonly [string, Readonly<Record<string, JsonValue>>])[],
  expectedVersion: number | "no_stream" = "no_stream",
) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, context) }).appendToStream({
      streamId: stream(connection),
      expectedVersion,
      context: byOwner,
      events: events.map(([kind, payload]) => ({
        eventType: kindOf(kind),
        payload: { connectionId: named(connection), ...payload },
      })),
    });
}

/** What changes without an event. */
const changed = [
  ["channel_order_absorption", "connection_id"],
  ["channel_order_history_members", "connection_id, order_number"],
  ["channel_order_history_scans", "connection_id"],
  ["channel_order_attention", "connection_id, order_reference, reason"],
  ["channel_order_observations", "provider_event_id"],
] as const;
/** Both sides have the same of it. */
export async function alike({ compare, databases }: Bench, when: string) {
  for (const [table, key] of changed)
    await compare.rows(
      `${table}, ${when}`,
      (side: Side) => databases.on(side, context),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}
/** All the native side has of it. */
export async function kept({ databases }: Bench) {
  const all = await Promise.all(
    changed.map(([table, key]) =>
      databases.on("native", context).query(`SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`),
    ),
  );
  return JSON.stringify(all.map(({ rows }) => rows));
}

/** One host stores what the other then reads, and what is said twice is stored once. */
export async function configured(bench: Bench) {
  let version = 0;
  const change = async (name: string, ask: (seen: number) => Ask) => {
    const [here, there] = turned(version);
    await said(bench, name, ask(version), ["applied", version + 1], here);
    for (const door of [there!, here!]) {
      await said(bench, `${name}, as it was seen before`, ask(version), ["refused", stale], door);
      await said(bench, `${name}, again`, ask(version + 1), ["unchanged", version + 1], door);
      await said(bench, `${name}, as nobody has seen it`, ask(version + 2), ["refused", stale], door);
    }
    version += 1;
  };
  for (const [name, own] of [
    ["no settings", {}],
    ["numbers", { publishQuantityCap: 1_000, lowStockWithholdUnits: 1, priceIncreasePercent: 100 }],
    ["other numbers", { publishQuantityCap: 1, lowStockWithholdUnits: null, priceIncreasePercent: 1 }],
    ["words", { titlePrefix: words, titleSuffix: " \u00a0", descriptionFooter: `${words}\r\n\u2028` }],
    ["words that are long", { titlePrefix: "🐉".repeat(1_000), descriptionFooter: "é".repeat(5_000) }],
    ["no category", { categoryAllowlist: [] }],
    ["categories", { categoryAllowlist: ["b", "a", "A", " a", "🐉".repeat(128)] }],
    ["categories in another order", { categoryAllowlist: ["a", "b", "A", " a", "🐉".repeat(128)] }],
    ["listings", { excludedListingIds: Array.from({ length: 1_000 }, (_, n) => id("lst", n)) }],
  ] as const)
    await change(name, (seen) => settings(bench, seen, own));
  for (const [name, own] of [
    ["a message", {}],
    ["a message with space around it", { template: ` \t\u00a0${good.template}!\ufeff\n` }],
    ["a message that is not sent", { enabled: false }],
    ["a message that is long", { template: `${"🐉".repeat(193)}{trackingLink}` }],
    ["an odd message", { template: `“é” & "x" \\ {trackingLink}\r\n🐉` }],
  ] as const)
    await change(name, (seen) => message(bench, seen, own));
  // Numbers are what they are, however they are written.
  const written = JSON.stringify({ ...plain, publishQuantityCap: 7 }).replace(":7", ":0.7e1");
  await change("numbers written another way", (seen) =>
    put(bench, settingsOf(selling), `{"settings":${written},"expectedStreamVersion":${seen}.0}`),
  );
  // What only an event can say of the settings goes with the next ones, and saying it is off says nothing.
  const event = async (more: Readonly<Record<string, JsonValue>>) => {
    await tell(bench, selling, [["settings-replaced", { settings: { ...plain, ...more } }]], version);
    version += 1;
  };
  await event({ minimumPriceAmountMinor: 75, unmatchedCondition: "skip" });
  await change("settings without the rules of an event", (seen) => settings(bench, seen, {}));
  await event({ minimumPriceAmountMinor: null, unmatchedCondition: null });
  for (const door of doors)
    await said(bench, "settings whose rules are off", settings(bench, version, {}), ["unchanged", version], door);
  const events = await count(bench, "SELECT count(*) FROM event_store_events WHERE stream_id = $1", [stream(selling)]);
  bench.compare.note("what was said of a connection", events === version ? null : `is ${events} events`);
}

const candidate = (sourceKey: string, change: Readonly<Record<string, JsonValue>> = {}) => ({
  dimension: "category",
  sourceKey,
  proposedTargetKey: "proposed",
  confidenceTier: "high",
  evidence: { listingId: id("lst", 1), derivedFrom: "item title" },
  ...change,
});
const oddKeys = ["Singles/Foil", "100% cotton", "a b", "Pokémon 🐉", "x%2Fy", "a+b&c=d?e#f"] as const;
const decoded = (path: string) => {
  try {
    return decodeURIComponent(decodeURIComponent(path));
  } catch {
    return null;
  }
};

/** A mapping goes from one state to the next, whatever its key looks like in a path. */
export async function mapped(bench: Bench) {
  const { compare } = bench;
  await tell(bench, quiet, [
    [
      "mapping-candidate-recorded",
      {
        provenance: "export-discovered",
        candidates: ["walk", "straight", "low", ...oddKeys].map((key) => candidate(key)),
      },
    ],
    [
      "mapping-candidate-recorded",
      {
        provenance: "compose-discovered",
        candidates: [
          candidate("low", { confidenceTier: "low", proposedTargetKey: null }),
          candidate("walk", { dimension: "condition" }),
        ],
      },
    ],
  ]);
  const decide = (seen: number, key: string, decision: string, targetKey: string | null) =>
    post(bench, decisionOf(quiet, "category", key), { decision, targetKey, expectedStreamVersion: seen });
  let version = 2;
  const steps: readonly (readonly [key: string, decision: string, target: string | null, code?: string])[] = [
    ["walk", "revoke", null, "not-decided"],
    ["walk", "auto-accept", "one"],
    ["walk", "auto-accept", "one", "already-decided"],
    ["walk", "accept", "two"],
    ["walk", "accept", "three", "already-decided"],
    ["walk", "auto-accept", "three", "already-decided"],
    ["walk", "reject", null],
    ["walk", "reject", null, "already-decided"],
    ["walk", "auto-accept", "one", "not-proposed"],
    ["walk", "revoke", null, "not-accepted"],
    ["walk", "accept", words],
    ["walk", "revoke", "kept?"],
    ["walk", "revoke", null, "already-revoked"],
    ["walk", "auto-accept", "one", "not-proposed"],
    ["walk", "reject", "kept?"],
    ["straight", "auto-accept", "🐉".repeat(512)],
    ["straight", "revoke", null],
    ["straight", "accept", " "],
    ["low", "auto-accept", "one"],
    ["low", "reject", null],
    ["nobody", "accept", "one", "unknown-mapping"],
  ];
  for (const [n, [key, decision, target, code]] of steps.entries()) {
    const [here, there] = turned(n);
    const name = `${decision} of ${key}, step ${n}`;
    const ask = decide(version, key, decision, target);
    await said(bench, name, ask, code ? ["refused", code] : ["applied", version + 1], here);
    if (code) continue;
    await said(bench, `${name}, again`, ask, ["refused", stale], there);
    version += 1;
  }

  // The router decodes a key, and the route does so once more.
  for (const [n, key] of oddKeys.entries()) {
    let isAccepted = false;
    const once = encodeURIComponent(key);
    for (const path of [once, encodeURIComponent(once)]) {
      const ask = decide(version, path, "accept", `target of ${n}`);
      const door = doors[n % 2]!;
      const found = decoded(path);
      const name = `a key written ${path}`;
      if (found === null) await compare.same(name, 400, ask, { door });
      else if (found !== key) await said(bench, name, ask, ["refused", "unknown-mapping"], door);
      else if (isAccepted) await said(bench, name, ask, ["refused", "already-decided"], door);
      else {
        await said(bench, name, ask, ["applied", version + 1], door);
        version += 1;
        isAccepted = true;
      }
    }
  }
}

/** A configuration nobody can read is not changed. */
export async function damaged(bench: Bench) {
  await tell(bench, resting, [["parked", {}]]);
  await tell(bench, setup, [["settings-replaced", { settings: { ...plain, more: 1 } }]]);
  for (const connection of [resting, setup])
    for (const version of [0, 1])
      await failsAlike(
        bench,
        `settings over ${version} of what nobody can read, ${connection}`,
        settings(bench, version, {}, connection),
      );
}

/** Automatic sales are turned on and off, on connections with and without an export whose time is known. */
export async function absorbed(bench: Bench) {
  const { compare, at } = bench;
  await everywhere(
    bench,
    `INSERT INTO channel_order_history_members (connection_id, order_number, scan_id, signature, recorded_signature)
      SELECT c, order_number, '00000000-0000-4000-8000-000000000001', 'a', 'b'
      FROM channel_order_history, unnest($1::text[]) AS c WHERE account_id = $2`,
    [[named(selling), named(quiet)], accounts.owner],
  );
  const step = async (name: string, enabled: boolean, connection: number) => {
    // The orders that wait to ship were read up to the second page.
    await everywhere(
      bench,
      "UPDATE channel_order_history_scans SET new_orders_read = true, new_orders_due_at = $1, new_orders_offset = 50",
      [ago(-hour)],
    );
    for (const door of doors) {
      const { native } = await compare.same(`${name}, ${door}`, 200, turn(bench, enabled, connection), { door });
      expected(bench, name, native, () => native.json<Readonly<{ enabled: boolean }>>().enabled, enabled);
      await alike(bench, `${name}, ${door}`);
    }
    await compare.same(`${name}, as it is read`, 200, at(sales(connection), "owner"));
  };
  await step("sales that are on already", true, selling);
  await step("sales that are turned off", false, selling);
  await step("sales without an export whose time is known", true, selling);
  await step("sales that were never on", false, resting);
  await step("sales of a connection that is paused", true, resting);
  await step("sales that were off", true, quiet);
  await step("no sales of a connection that ended", false, gone);
  for (const [generation, captured, source, surface] of [
    [11, ago(10 * day), "connector-captured", "live"],
    [12, ago(-hour), "operator-declared", "live"],
    [13, ago(hour), "connector-captured", "staged"],
  ] as const) {
    await everywhere(
      bench,
      `INSERT INTO channel_inventory_snapshots (snapshot_id, snapshot_generation, connection_id, provider_key, surface,
          parsed_row_count, completeness, ingested_at, captured_at, captured_at_source)
        VALUES ($1, $2, $3, 'tcgplayer', $4, 3, 'unverified', $5, $5, $6)`,
      [`snapshot-${generation}`, generation, named(selling), surface, captured, source],
    );
    await step(`no sales before export ${generation}`, false, selling);
    await everywhere(bench, "UPDATE channel_order_history_members SET recorded_signature = 'b'");
    await step(`sales since export ${generation}`, true, selling);
  }
}

/** What a seller answers of the orders they had to look at. */
export async function looked(bench: Bench) {
  const { compare } = bench;
  await everywhere(
    bench,
    "UPDATE channel_order_observations SET line_outcomes = $1 WHERE connection_id = $2 AND order_reference = $3",
    [
      JSON.stringify([{ reason: "tcgplayer-order-in-snapshot-interval", line: 1 }]),
      named(selling),
      number(checks.reread),
    ],
  );
  const open = "SELECT count(*) FROM channel_order_attention WHERE resolved_at IS NULL AND account_id = $1";
  for (const [name, order, outcome, closes, connection] of [
    ["one that is handled", checks.whole, "handled", 1, selling],
    ["one with two reasons", checks.twice, "handled", 2, selling],
    ["one that is no matter of the count", checks.place, "record", 0, selling],
    ["one that is recorded", checks.reread, "record", 1, selling],
    ["one that is somebody else's sale", checks.foreign, "handled", 1, selling],
    ["one of another connection, asked here", checks.unread, "handled", 0, selling],
    ["one of another connection", checks.unread, "handled", 1, quiet],
    ["one nobody asked about", 999, "record", 0, selling],
    ["one among many", more[0]!, "handled", 1, selling],
  ] as const) {
    const before = await count(bench, open, [accounts.owner]);
    for (const door of turned(order))
      await compare.same(`${name}, ${door}`, 200, answer(bench, order, outcome, connection), { door });
    const closed = before - (await count(bench, open, [accounts.owner]));
    compare.note(name, closed === closes ? null : `closed ${closed}`);
    await alike(bench, name);
  }
  const state = (from: string, to: string) =>
    everywhere(
      bench,
      `UPDATE channel_order_observations SET state = $1
        WHERE connection_id = $2 AND order_reference = $3 AND state = $4`,
      [to, named(selling), number(checks.mixed), from],
    );
  await state("completed", "processing");
  for (const door of doors)
    await compare.same(`one that is worked on, ${door}`, 409, answer(bench, checks.mixed, "handled"), { door });
  await state("processing", "completed");
  await alike(bench, "one that was worked on");
}

/** The last figure a seller saved is what a stamp costs. */
export async function stamped(bench: Bench) {
  const { compare, at } = bench;
  for (const caller of ["owner", "stranger"] as const)
    for (const [n, [amount, told, events]] of (
      [
        ["0.78", "0.78", 1],
        [" 0.78 ", "0.78", 0],
        ["\u00a01\n", "1.00", 1],
        [null, null, 1],
        [null, null, 0],
        ["010.00", "10.00", 1],
        ["0.01", "0.01", 1],
      ] as const
    ).entries()) {
      const name = `a stamp for ${JSON.stringify(amount)}, by the ${caller}`;
      const before = await stored(bench);
      for (const door of turned(n)) {
        const ask = put(bench, stampCost, { amount, more: n }, caller);
        const { native } = await compare.same(`${name}, ${door}`, 200, ask, { door });
        expected(bench, name, native, () => native.json<Readonly<{ stampCost: string | null }>>().stampCost, told);
      }
      const added = (await stored(bench)) - before;
      compare.note(name, added === events ? null : `stored ${added}`);
      await compare.same(`what sales earned with ${name}`, 200, at(earnings, caller));
    }
}
