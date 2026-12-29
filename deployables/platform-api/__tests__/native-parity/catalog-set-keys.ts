import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { changing, heldStream, inTurn, whileHeld, type Lock } from "./catalog-changes";
import { referenceRecord } from "./catalog-fixtures";
import type { Answer, Door } from "./compare";
import { sides } from "./databases";

type Own = Readonly<Record<string, unknown>>;
const record = (n: number) => id("ref", 1_000 + n);
const isPartOf = (referenceId: string) => ({ relationshipType: "part-of", referenceId });

/** Runs on both sides at once what a request cannot do. */
const onBoth = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  await Promise.all(sides.map((side) => databases.on(side, "catalog").query(sql, [...values])));
};

const stream = (referenceRecordId: string) => `catalog.reference-record-${referenceRecordId}`;
const creation = (referenceRecordId: string, about: JsonObject) => ({
  streamId: stream(referenceRecordId),
  expectedVersion: "no_stream" as const,
  context: {
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
  } as unknown as EventStoreContext,
  events: [{ eventType: "catalog.reference-record.created", payload: { referenceRecordId, ...about } }],
});

/** A record written past the routes, as promotions, seeds and earlier releases do. */
async function written({ databases }: Bench, referenceRecordId: string, about: JsonObject) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "catalog") }).appendToStream(
      creation(referenceRecordId, about),
    );
}

const authoring = (bench: Bench) => {
  const change = changing(bench);
  const about = (referenceRecordId: string, typeKey: string, key: string, own: Own) => ({
    typeKey,
    key,
    name: `Record ${referenceRecordId.slice(-4)}`,
    ...own,
  });
  type Of = readonly [referenceRecordId: string, typeKey: string, key: string, own?: Own];
  return {
    create: (name: string, status: number, [referenceRecordId, typeKey, key, own = {}]: Of, door: Door = "front") =>
      change(
        name,
        status,
        ["POST", "/reference-records"],
        { ...about(referenceRecordId, typeKey, key, own), referenceRecordId },
        { door },
      ),
    revise: (name: string, status: number, [referenceRecordId, typeKey, key, own = {}]: Of) =>
      change(
        name,
        status,
        ["PUT", `/reference-records/${referenceRecordId}`],
        about(referenceRecordId, typeKey, key, own),
      ),
  };
};

/** No two sets or expansions get keys that give one page address, whatever shows the first of them. */
export async function keys(bench: Bench) {
  const { create, revise } = authoring(bench);
  let n = 100;
  const fresh = () => record((n += 1));

  // The game of a record follows from its product line, however far up, or from what it says itself.
  const [pokemon, magic, series, loop] = [record(1), record(2), record(3), record(4)];
  await create("a product line", 201, [pokemon, "product-line", "pokemon-trading-card-game"]);
  await create("another product line", 201, [magic, "product-line", "Magic-The-Gathering"]);
  await create("a series", 201, [series, "series", "blocks", { relationships: [isPartOf(magic)] }]);
  await create("one that is part of itself", 201, [loop, "series", "loop", { relationships: [isPartOf(loop)] }]);
  const holders = [
    ["its line", "set", "Held By Line", "held-by-line", { relationships: [isPartOf(pokemon)] }],
    ["a line far up", "expansion", "held far up", "Held/Far/Up", { relationships: [isPartOf(series)] }],
    ["itself", "set", "Held & Said", "held and said", { attributes: { "product-domain": " MTG " } }],
    ["nothing", "set", "Pok\u00e9mon \uff11\u00bd", "pokemon 11 2", {}],
    ["a loop", "set", "round", "\u24e1\u24de\u24e4\u24dd\u24d3", { relationships: [isPartOf(loop)] }],
    [
      "the first that knows",
      "expansion",
      "held twice",
      "HELD  twice!",
      {
        attributes: { "product-domain": "lorcana" },
        relationships: [
          { relationshipType: "follows", referenceId: pokemon },
          isPartOf(record(999)),
          isPartOf(magic),
          isPartOf(pokemon),
        ],
      },
    ],
  ] as const;
  const held: string[] = [];
  for (const [game, typeKey, key, , own] of holders) {
    held.push(fresh());
    await create(`one whose game is told by ${game}`, 201, [held.at(-1)!, typeKey, key, own], "back");
  }
  const [byLine, farUp] = [held[0]!, held[1]!];

  // The first events of a record held a plain name and said nothing else.
  const [plain, later, sooner] = [fresh(), record(90), record(80)];
  await written(bench, plain, { typeKey: "set", key: "plain", name: " Plain " });
  // Two that have had one key since before it was refused. The one with the later id came first.
  for (const [referenceRecordId, parent] of [
    [later, magic],
    [sooner, pokemon],
  ] as const)
    await written(bench, referenceRecordId, {
      typeKey: "set",
      key: "shared",
      name: { defaultLocale: "en", values: { en: `Shared ${referenceRecordId.slice(-2)}`, ja: "\u5171" } },
      attributes: {},
      relationships: [isPartOf(parent)],
    });
  await written(bench, fresh(), {
    typeKey: "set",
    key: "nameless",
    name: { defaultLocale: "en", values: { ja: "\u540d" } },
  });

  const artist = fresh();
  await create("one that has no page", 201, [artist, "artist", "held by line"]);
  const mine = fresh();
  await create("a set of its own", 201, [mine, "set", "mine"]);

  for (const when of ["before it is shown", "when it is shown"]) {
    const refused = (name: string, referenceRecordId: string, typeKey: string, key: string, own: Own = {}) =>
      create(`${name}, ${when}`, 400, [referenceRecordId, typeKey, key, own]);
    for (const [game, typeKey, key, alike] of holders) {
      await refused(`the key of one whose game is told by ${game}`, fresh(), typeKey, key);
      await refused(`one like the key of one whose game is told by ${game}`, fresh(), " SET ", alike);
      await refused(`the same for an expansion, by ${game}`, fresh(), "Expansion", ` ${alike}\n`);
    }
    await refused("the key of one with a plain name", fresh(), "set", "plain");
    await refused("the key of one without a name", fresh(), "set", "nameless");
    await refused("the key that two have", fresh(), "set", "shared");
    // Who has the key is told before anything else that is wrong with the change.
    await refused("a held key without a name", fresh(), "set", "mine", { name: " " });
    await refused("a held key and what cannot be stored", fresh(), "set", "mine", {
      attributes: { " ": 1 },
      relationships: [isPartOf("a"), isPartOf("a")],
    });
    const undated = { attributes: { "release-date": "2024-02-30" } };
    await refused("a held key and no such release date", fresh(), "set", "mine", undated);
    await refused(
      "a new key and no such release date, for one that is there",
      byLine,
      "set",
      "nobody has this",
      undated,
    );
    await refused("a held key for one that is there", byLine, "set", "mine");
    await refused("a new key for one that is there", byLine, "set", "nobody has this");
    await refused("its own key for one that is there", byLine, "set", "held by line");

    await revise(`revised to a held key, ${when}`, 400, [mine, "set", "Held by line"]);
    await revise(`revised to a held key without a name, ${when}`, 400, [mine, "expansion", "shared", { name: "" }]);
    await revise(`one without a page that gets one, ${when}`, 400, [artist, "set", "held by line"]);
    await revise(`one that is not there, with a held key, ${when}`, 400, [record(999), "set", "mine"]);
    await revise(`one that is not there, with a new key, ${when}`, 400, [record(999), "set", "nobody has this"]);
    await revise(`one that is over, with a held key, ${when}`, 400, [referenceRecord.archived, "set", "mine"]);
    await revise(`one that is over, with a new key, ${when}`, 400, [referenceRecord.archived, "set", "nobody"]);
    await revise(`one that is over, with its own key, ${when}`, 400, [referenceRecord.archived, "set", "ATTIC"]);

    // One that keeps its address is not looked at, even if it shares it.
    await revise(`one of two with one key, ${when}`, 200, [sooner, "expansion", "Shared!"]);
    await revise(`the same again, ${when}`, 200, [sooner, "set", "shared"]);
    await revise(`written differently, ${when}`, 200, [mine, "set", "MINE."]);
    await revise(`written as before, ${when}`, 200, [mine, "set", "mine"]);

    // An address is free again once nobody has it.
    await revise(`one that gets another key, ${when}`, 200, [mine, "set", "moved"]);
    const next = fresh();
    await create(`the key it had, ${when}`, 201, [next, "expansion", "mine"]);
    await revise(`the key it had, asked for again, ${when}`, 400, [mine, "set", "mine"]);
    await revise(`one that has no page any more, ${when}`, 200, [next, "artist", "mine"]);
    await revise(`the key it had, once it is free, ${when}`, 200, [mine, "set", "mine"]);
    // Without a letter or a digit that search knows there is no address, and nothing to share.
    for (const key of ["\u62e1\u5f35", "\u62e1\u5f35", " - "])
      await create(`a key that gives no address, ${when}`, 201, [fresh(), "set", key]);

    if (when === "before it is shown") {
      // Without a finished first replay neither host goes by what is shown.
      await bench.firstRun();
      await bench.sync();
    }
  }

  // What is shown of a game is what the Scope Registry has. Nobody else has it like this.
  const domain = (one: string, was: string) =>
    onBoth(
      bench,
      `UPDATE catalog_scope_records SET product_domain = $1
        WHERE reference_record_id = ANY($2::text[]) AND product_domain = $3`,
      [one, [byLine, farUp], was],
    );
  await domain("one-piece", "pokemon");
  await create("the key of one that is registered for another game", 400, [fresh(), "set", "held by line"]);
  await domain("pokemon", "one-piece");
  await create("the key of one that is registered for its game", 400, [fresh(), "set", "held by line"]);
}

const lease = "catalog-scope-creation";

/** Whoever gives a set a key has the lease that every creation of one takes, or waits for it. */
export async function leased(bench: Bench) {
  const { create, revise } = authoring(bench);
  const { compare, databases } = bench;
  const taken = (key: string, ends: string) =>
    onBoth(
      bench,
      `INSERT INTO catalog_sync_fanout_leases VALUES ($1, 'someone else', clock_timestamp() + $2::interval)
        ON CONFLICT (lease_key) DO UPDATE SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at`,
      [key, ends],
    );
  const left = (name: string) =>
    compare.rows(
      name,
      (side) => databases.on(side, "catalog"),
      "SELECT concat_ws(' ', lease_key, holder_id) AS row FROM catalog_sync_fanout_leases ORDER BY lease_key",
    );
  const set = record(500);
  await create("a set while nobody has the lease", 201, [set, "set", "leased"]);
  compare.note("leases after a creation", (await left("leases after a creation")) === 0 ? null : "some are left");

  await taken("another lease", "-2 hours");
  await taken("a lease of others", "-1 minute");
  await taken(lease, "1 hour");
  await create("a set while someone else has the lease", 400, [record(501), "set", "late"]);
  await create("a held key while someone else has the lease", 400, [record(501), "set", "leased"]);
  await revise("a new key while someone else has the lease", 400, [set, "set", "late"]);
  await revise("the same key while someone else has the lease", 200, [set, "expansion", "Leased"]);
  await create("an artist while someone else has the lease", 201, [record(502), "artist", "late"]);
  await create("a key without an address while someone else has the lease", 201, [record(503), "set", "\u62e1"]);
  await left("leases of someone else");

  const waits = create("a set that waits for the lease", 201, [record(501), "set", "late"]);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await onBoth(bench, "DELETE FROM catalog_sync_fanout_leases WHERE lease_key = $1", [lease]);
  await waits;
  await left("leases after the wait");

  await taken(lease, "-1 second");
  await create("a set after someone else's lease has ended", 201, [record(504), "set", "later"]);
  await left("leases after one that had ended");
  await onBoth(bench, "DELETE FROM catalog_sync_fanout_leases");
}

/**
 * Whoever looks for a key waits for a record that is being written without the lease, as by a seed or
 * an earlier release, and lets everyone else write as soon as it has looked.
 */
export async function awaited(bench: Bench) {
  const { at, compare, databases } = bench;
  const ask = (n: number, key: string) =>
    at("/reference-records", "platform admin", {
      method: "POST",
      body: { referenceRecordId: record(n), typeKey: "set", key, name: `Awaited ${n}` },
    });
  const writing =
    (n: number, key: string): Lock =>
    (client) =>
      createPostgresEventStore({ pool: databases.on("native", "catalog") }).appendToStreamInTransaction(
        client,
        creation(record(n), { typeKey: "expansion", key, name: `Written ${n}` }),
      );

  const once = [["front", 400, ask(701, "awaited")]] as const;
  await inTurn(bench, "a key that is being written", writing(700, "Awaited!"), once);
  const undone = [["front", 201, ask(703, "undone")]] as const;
  await inTurn(bench, "a key whose writing is undone", writing(702, "undone"), undone, undefined, (client) =>
    client.query("ROLLBACK"),
  );

  const { create } = authoring(bench);
  await create("a set that gets another key", 201, [record(704), "set", "looked for"]);
  const revised = at(`/reference-records/${record(704)}`, "platform admin", {
    method: "PUT",
    body: { typeKey: "set", key: "found free", name: "Awaited 704" },
  });
  await inTurn(
    bench,
    "a change that waits once it has looked",
    heldStream(stream(record(704))),
    [["front", 200, revised]],
    undefined,
    async (_, side) => {
      const { rows } = await databases.on(side, "catalog").query<{
        free: boolean;
      }>("SELECT pg_try_advisory_xact_lock_shared($1::bigint) AS free", [EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY]);
      compare.note(`others write on the ${side} side meanwhile`, rows[0]!.free ? null : "they wait");
    },
  );

  // The native host says so before its own limit for a request ends the wait. It has written nothing.
  const name = "a key while something is written for long";
  let answer: Promise<Answer> | undefined;
  await whileHeld(
    bench,
    "native",
    ["SELECT pg_advisory_xact_lock_shared($1::bigint)", EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY],
    [() => (answer = compare.alone(name, "native", ask(705, "waited for"), "front", 400))],
    async () => {
      const { text } = await answer!;
      compare.note(name, text.includes("Other sets are being created right now") ? null : `is ${text}`);
    },
  );
  await create("the same key afterwards", 201, [record(705), "set", "waited for"]);
}

/** Many ask for one address at once, half at either host. One of them gets it. */
export async function raced(bench: Bench) {
  const { compare, at, databases } = bench;
  const asks = Array.from({ length: 8 }, (_, n) =>
    at("/reference-records", "platform admin", {
      method: "POST",
      body: {
        referenceRecordId: record(600 + n),
        typeKey: n % 3 ? "set" : "expansion",
        key: n % 2 ? "raced for" : "Raced-For",
        name: `Raced ${n}`,
      },
    }),
  );
  const answers = await atOnce(bench, "one key many times", [201, 400], asks);
  const created = answers.filter(({ status }) => status === 201).length;
  const { rows } = await databases.on("native", "catalog").query<{ count: string }>(
    `SELECT count(*)::text AS count FROM event_store_events
      WHERE event_type = 'catalog.reference-record.created' AND payload->>'key' IN ('raced for', 'raced-for')`,
  );
  compare.note("one key many times", created === 1 && rows[0]!.count === "1" ? null : `${created}, ${rows[0]!.count}`);
}
