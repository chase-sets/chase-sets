import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { blocking, committing, inserted, waiting } from "./identity-attempts";
import { locations } from "./inventory-fixtures";
import { place, places } from "./inventory-reads";

const created = "inventory.storage-location.created";
const updated = "inventory.storage-location.updated";
const archived = "inventory.storage-location.archived";

/** What a place is told as. None of it may be logged. */
export const unlogged = ["Maren's back room", "Rosewood Lane"] as const;
const [backRoom, lane] = unlogged;

const shop = {
  name: backRoom,
  company: null,
  line1: `12 ${lane}`,
  line2: " ",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "us",
};
const whole = { name: ` ${backRoom}\u00a0`, description: " by the door ", shipFromCode: "BACK", shipFromAddress: shop };

/** One name of an attempt for a number, the same in every run. */
const named = (n: number) => `1c9e6679-7425-40de-944b-${String(n).padStart(12, "0")}`;
let last = 0;
const next = () => named((last += 1));

type Sent = Readonly<{ body?: unknown; attempt?: string | null; caller?: CallerName }>;
const headers = (attempt: string | null): Readonly<Record<string, string>> =>
  attempt === null ? {} : { "Inventory-Mutation-Attempt": attempt };
const add = ({ at }: Bench, { body = whole, attempt = next(), caller = "owner" }: Sent = {}) =>
  at(places, caller, { method: "POST", body, headers: headers(attempt) });
const change = ({ at }: Bench, path: string, { body = whole, attempt = next(), caller = "owner" }: Sent = {}) =>
  at(path, caller, { method: "PATCH", body, headers: headers(attempt) });

type Told = Readonly<{ id: string; version: number }>;
type Both = Readonly<Record<Side, Answer>>;
const pathOf = (made: Both) => (side: Side) => `${places}/${made[side].json<Told>().id}`;

/** Adds a place on both sides, and says where it is on each. */
const added = async (bench: Bench, name: string, sent: Sent = {}) =>
  pathOf(await bench.compare.same(name, 201, add(bench, sent)));

/** Changes the same place on both sides, with one attempt, and notes the version it has then. */
async function changedTo(
  bench: Bench,
  name: string,
  path: (side: Side) => string,
  sent: Sent,
  version: number,
  door: "front" | "back" = "front",
) {
  const once = { attempt: next(), ...sent };
  const { native } = await bench.compare.same(name, 200, (side) => change(bench, path(side), once), { door });
  const found = native.json<Told>().version;
  bench.compare.note(name, found === version ? null : `is version ${found}, not ${version}`);
}

const says = (bench: Bench, name: string, { native }: Both, word: string) =>
  bench.compare.note(name, native.text.includes(word) ? null : `says ${native.text}`);

const count = async ({ databases }: Bench, sql = "event_store_events", side: Side = "native") =>
  Number(
    (await databases.on(side, "inventory").query<{ count: string }>(`SELECT count(*) FROM ${sql}`)).rows[0]!.count,
  );

export async function refused(bench: Bench) {
  const { compare } = bench;
  const [before, attempts] = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  const mine = place(locations.main);
  const refusals: readonly (readonly [string, Sent])[] = [
    ["a body that is no JSON", { body: "{" }],
    ["no body", { body: "" }],
    ["null", { body: "null" }],
    ["a list", { body: [] }],
    ["a text", { body: '"x"' }],
    ["a field nobody knows", { body: { ...whole, accountId: accounts.owner } }],
    ["an address with a field nobody knows", { body: { ...whole, shipFromAddress: { ...shop, verification: null } } }],
    ["an address that is a list", { body: { ...whole, shipFromAddress: [] } }],
    ["an address that is a text", { body: { ...whole, shipFromAddress: "here" } }],
    ["a flag that is a text", { body: { ...whole, isArchived: "true" } }],
    ["a flag that is null", { body: { ...whole, isArchived: null } }],
    ["no attempt", { attempt: null }],
    ["an empty attempt", { attempt: "" }],
    ["an attempt of another version", { attempt: named(1).replace("-4", "-7") }],
    ["an attempt that is too short", { attempt: `iat_${"a".repeat(31)}` }],
    ["an attempt with an odd sign", { attempt: `iat_${"a".repeat(40)}.` }],
  ];
  for (const [name, sent] of refusals)
    for (const [verb, ask] of [
      ["added", add(bench, sent)],
      ["changed", change(bench, mine, sent)],
    ] as const) {
      const title = `a place ${verb} with ${name}`;
      says(bench, title, await compare.same(title, 400, ask), "inventory_mutation_refused");
    }
  for (const [name, status, body] of [
    ["no address", 500, { ...whole, shipFromAddress: null }],
    ["nothing at all", 500, {}],
    ["no street", 500, { ...whole, shipFromAddress: { ...shop, line1: " " } }],
    ["no country", 500, { ...whole, shipFromAddress: { ...shop, country: "" } }],
    ["a name that has no text", 500, { ...whole, name: { toString: 1 } }],
    ["a name that cannot be stored", 500, JSON.stringify(whole).replace("BACK", "\\u0000")],
  ] as const)
    await compare.same(`a place added with ${name}`, status, add(bench, { body }));
  for (const [name, path, word] of [
    ["nobody knows", place(999), "Storage location not found."],
    ["of another", place(locations.ofStranger), "Storage location not found."],
    ["whose events are gone", mine, "Storage location must be created first."],
    ["that was put away", place(locations.left), "Storage location must be created first."],
  ] as const)
    for (const isArchived of [false, true]) {
      const title = `a place ${name}, ${isArchived ? "put away" : "told anew"}`;
      const answers = await compare.same(title, 400, change(bench, path, { body: { ...whole, isArchived } }));
      says(bench, title, answers, word);
    }
  compare.note("refused changes", (await count(bench)) === before ? null : "stored events");
  const kept = (await count(bench, "inventory_mutation_attempts")) - attempts;
  compare.note("refused changes", kept === 0 ? null : `kept ${kept} receipts`);
}

export async function callers(bench: Bench) {
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    const turned = refusal(caller, "inventory.manage");
    await bench.compare.same(`a place added by ${name}`, turned ?? 201, add(bench, who));
    await bench.compare.same(
      `a place added by ${name}, without a body`,
      turned ?? 400,
      add(bench, { ...who, body: "" }),
    );
    await bench.compare.same(`a place changed by ${name}`, turned ?? 400, change(bench, place(999), who));
  }
}

export async function changed(bench: Bench) {
  const { compare, at } = bench;
  const first = next();
  const made = await compare.same("a place", 201, add(bench, { attempt: first }));
  const path = pathOf(made);
  const before = await count(bench);
  for (const door of ["front", "back"] as const) {
    const again = await compare.same(`the same place again, ${door}`, 201, add(bench, { attempt: first }), { door });
    const isOld = again.native.text === made.native.text;
    compare.note(`the same place again, ${door}`, isOld ? null : "is another");
    for (const [name, sent, word] of [
      ["for another place", { body: { ...whole, shipFromCode: "FRONT" } }, "conflicts with its accepted intent"],
      ["by a colleague", { caller: "manager" }, "Inventory mutation is not authorized."],
      ["by a stranger", { caller: "stranger" }, "Inventory mutation is not authorized."],
    ] as const) {
      const title = `the same attempt ${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, add(bench, { attempt: first, ...sent }), { door }), word);
    }
    const title = `the same attempt for a change, ${door}`;
    const asked = await compare.same(title, 400, (side) => change(bench, path(side), { attempt: first }), { door });
    says(bench, title, asked, "conflicts with its accepted intent");
    // The space around a text is no part of what was asked for.
    const spaced = {
      ...whole,
      name: backRoom,
      isArchived: true,
      shipFromAddress: { ...shop, phone: "", country: "US " },
    };
    const same = await compare.same(
      `the same place in other words, ${door}`,
      201,
      add(bench, { attempt: first, body: spaced }),
      { door },
    );
    compare.note(title, same.native.text === made.native.text ? null : "is another");
  }
  compare.note("the same place again", (await count(bench)) === before ? null : "stored events");
  await compare.same("what became of it", 200, at(`/mutation-attempts/${first}`, "owner"));
  // Its name is told apart by the case of its letters.
  await compare.same("the same attempt in capitals", 201, add(bench, { attempt: first.toUpperCase() }));
  await compare.same("a derived attempt", 201, add(bench, { attempt: `IAT_${"aB-_".repeat(8)}` }));

  const theirs = await compare.same("the places, with the new ones", 200, at(places, "owner"));
  says(bench, "the places, with the new ones", theirs, backRoom);
  const events = await count(bench);
  await compare.same("the places before the worker saw them", 503, after(bench, places, { inventory: events }));

  await changedTo(bench, "told anew", path, { body: { ...whole, name: "Front", shipFromCode: 7 } }, 2);
  const third = { attempt: next(), body: { ...whole, description: null } };
  await changedTo(bench, "told anew by the host behind", path, third, 3, "back");
  await changedTo(bench, "told anew once more", path, third, 3);
  const away = { attempt: next(), body: { ...whole, name: "Gone", isArchived: true } };
  await changedTo(bench, "put away", path, away, 5);
  for (const door of ["front", "back"] as const) {
    await changedTo(bench, `put away again, ${door}`, path, away, 5, door);
    await changedTo(bench, `told anew before that, ${door}`, path, third, 3, door);
    for (const isArchived of [true, false]) {
      const title = `changed when it is away: ${isArchived}, ${door}`;
      const body = { ...whole, isArchived };
      const asked = await compare.same(title, 400, (side) => change(bench, path(side), { body }), { door });
      says(bench, title, asked, "Archived storage locations cannot be updated.");
    }
  }
  await compare.same("the places without it", 200, at(places, "owner"));
  await compare.same("the places with those that are away", 200, at(`${places}?includeArchived=true`, "owner"));

  // What JavaScript makes a text of.
  const odd = "\u00e9\u{1f0a1}\u2028<&>'\"\\ %25 \r\n\t.";
  for (const [name, body] of [
    [
      "numbers",
      { ...whole, name: 1.5, shipFromCode: 1e21, description: 7, shipFromAddress: { ...shop, postalCode: 78_701 } },
    ],
    [
      "what is no text",
      { ...whole, name: [1, [null, "a"]], shipFromCode: {}, shipFromAddress: { ...shop, state: true } },
    ],
    ["no name", { shipFromAddress: { ...shop, country: null, email: 5, phone: false } }],
    [
      "odd signs",
      { ...whole, name: odd, description: odd, shipFromAddress: { ...shop, line2: odd, country: "stra\u00dfe" } },
    ],
    ["nulls", { ...whole, name: null, shipFromCode: null, description: null }],
  ] as const) {
    const other = await added(bench, `a place with ${name}`, { body });
    await changedTo(bench, `a place told anew with ${name}`, other, { body }, 2);
  }
  await compare.same("all of them", 200, at(`${places}?includeArchived=true`, "owner"));

  // The worker applies the same events again, which changes nothing.
  const rows = async () => {
    const sql =
      "SELECT string_agg(row::text, ' ' ORDER BY storage_location_id) AS row FROM inventory_storage_locations row";
    return (await bench.databases.on("native", "inventory").query<{ row: string }>(sql)).rows[0]!.row;
  };
  const shown = await rows();
  await bench.sync();
  compare.note("the places once the worker saw them", (await rows()) === shown ? null : "are others");
}

export async function damaged(bench: Bench) {
  const { compare, databases } = bench;
  const attempt = next();
  const path = await added(bench, "a place with a receipt", { attempt });
  const receipts = async (sql: string) => {
    for (const side of sides) await databases.on(side, "inventory").query(sql);
  };
  const key = `attempt_key = encode(sha256(convert_to('${attempt}' || chr(10), 'UTF8')), 'hex')`;
  await receipts(`CREATE TABLE receipt_as_it_was AS SELECT * FROM inventory_mutation_attempts WHERE ${key}`);
  for (const [name, set, word] of [
    [
      "that was never finished",
      "status = 'accepted', result = NULL, result_hash = NULL, completed_at = NULL",
      "reconciliation",
    ],
    ["of another version", "receipt_version = 2", "reconciliation"],
    ["with another result", "result = result || '{\"version\": 2}'", "reconciliation"],
    ["of another intent", "intent_hash = repeat('a', 64)", "accepted intent"],
    ["of a later intent", "fingerprint_version = 2", "accepted intent"],
    ["of another kind", "family = 'location-update'", "accepted intent"],
    ["of another thing", "target_id = 'other'", "accepted intent"],
    ["of another tenant", "tenant_id = 'tnt_other'", "not authorized"],
    ["asked for by another", `requesting_account_id = '${accounts.stranger}'`, "not authorized"],
  ] as const) {
    await receipts(`UPDATE inventory_mutation_attempts SET ${set} WHERE ${key}`);
    for (const door of ["front", "back"] as const) {
      const title = `a receipt ${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, add(bench, { attempt }), { door }), word);
    }
    await receipts(
      `DELETE FROM inventory_mutation_attempts WHERE ${key}; INSERT INTO inventory_mutation_attempts SELECT * FROM receipt_as_it_was`,
    );
  }
  await receipts("DROP TABLE receipt_as_it_was");
  await compare.same("a receipt as it was", 201, add(bench, { attempt }));

  // A part that has a receipt of its own is not done twice.
  const away = { attempt: next(), body: { ...whole, isArchived: true } };
  await changedTo(bench, "a place put away", path, away, 3);
  await receipts(
    `DELETE FROM inventory_mutation_attempts
      WHERE attempt_key = encode(sha256(convert_to('${away.attempt}' || chr(10), 'UTF8')), 'hex')`,
  );
  const before = await count(bench);
  await changedTo(bench, "a place whose parts alone have receipts", path, away, 2);
  compare.note("a place whose parts alone have receipts", (await count(bench)) === before ? null : "stored events");
}

export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  const path = await added(bench, "a place that is held");
  const ids = { typescript: path("typescript"), native: path("native") };
  const streamOf = (side: Side) => `inventory.storage-location-${ids[side].split("/").at(-1)}`;
  const row = (client: PgPoolClient, side: Side) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamOf(side)]);
  const sent = { attempt: next(), body: { ...whole, name: "Held" } };
  const ask = (side: Side) => change(bench, path(side), sent);
  const conflict = ({ text }: Answer) => (text.includes('"code":"conflict"') ? "" : text);
  await blocking(bench, row, () => compare.same("a place held for long", 409, ask, { told: conflict }), "inventory");
  await blocking(
    bench,
    row,
    async (release) => {
      const asked = changedTo(bench, "a place held for a moment", path, sent, 2);
      await waiting(bench, "inventory");
      await release();
      await asked;
    },
    "inventory",
  );
  const lock = (client: PgPoolClient) =>
    client.query("LOCK TABLE inventory_mutation_attempts IN ACCESS EXCLUSIVE MODE");
  const late = { attempt: next() };
  await blocking(
    bench,
    lock,
    () => compare.same("a receipt held for long", 409, (side) => change(bench, path(side), late)),
    "inventory",
  );
  // Somebody else is first.
  const another = (client: PgPoolClient, side: Side) =>
    client.query("UPDATE event_store_streams SET current_version = current_version + 1 WHERE stream_id = $1", [
      streamOf(side),
    ]);
  await blocking(
    bench,
    another,
    async (release) => {
      const asked = compare.same("a place somebody else changes first", 409, (side) => change(bench, path(side), late));
      await waiting(bench, "inventory");
      await release();
      await asked;
    },
    "inventory",
  );
  for (const side of sides)
    await databases
      .on(side, "inventory")
      .query("UPDATE event_store_streams SET current_version = current_version - 1 WHERE stream_id = $1", [
        streamOf(side),
      ]);
  await changedTo(bench, "a place somebody else changed first, again", path, late, 3);
  await align(bench);
}

/** Gives the next event the same position on both sides. One that nobody uses means nothing. */
async function align({ databases }: Bench) {
  const sequence = "event_store_events_global_position_seq";
  const next = await Promise.all(
    sides.map(async (side) => {
      const { rows } = await databases
        .on(side, "inventory")
        .query<{ next: string }>(`SELECT nextval('${sequence}')::text AS next`);
      return Number(rows[0]!.next);
    }),
  );
  for (const side of sides)
    await databases.on(side, "inventory").query(`SELECT setval('${sequence}', $1)`, [Math.max(...next)]);
}

const finished: Caught = {
  table: "inventory_mutation_attempts",
  on: "BEFORE UPDATE ON inventory_mutation_attempts",
  when: "NEW.status = 'succeeded'",
};

/** The host dies before or while a change is committed, and the change is asked for again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const path = await added(bench, "a place that meets a crash");
  let version = 1;
  for (const [word, write, isStored, isArchived] of [
    ["at its event", inserted(updated), false, false],
    ["at its receipt", finished, false, false],
    ["at its commit", committing(updated), true, false],
    ["between its parts", inserted(archived), false, true],
    ["at the commit of both", committing(archived), true, true],
  ] as const) {
    // One that is put away is put away once.
    const where = isArchived ? await added(bench, `a place that is cut off ${word}`) : path;
    const sent = { attempt: next(), body: { ...whole, name: word, isArchived } };
    const ask = (side: Side) => change(bench, where(side), sent);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(
      `cut off ${word}, on the other side`,
      "typescript",
      ask("typescript"),
      "front",
      isStored ? 200 : 500,
    );
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask("native")).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died ${word}`, await answer);
    });
    await until("the end of the write", async () => {
      const { rows } = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await align(bench);
    await bench.restart();
    if (!isArchived) version += 1;
    const right = isArchived ? 3 : version;
    await changedTo(bench, `cut off ${word}, again`, where, sent, right);
    await changedTo(bench, `cut off ${word}, once more`, where, sent, right, "back");
  }
  const sent = { attempt: next() };
  const undo = [await trap(native, false, committing(created))];
  await compare.alone("a place added on the other side", "typescript", add(bench, sent), "front", 201);
  await holding(native, async (caught) => {
    const answer = send(bench.native().port, add(bench, sent)).then(
      ({ status }) => `answered ${status}`,
      () => null,
    );
    await caught();
    await bench.native().stop("SIGKILL");
    compare.note("the caller of the host that died at the commit of a place", await answer);
  });
  const isStored = "event_store_events WHERE event_type = 'inventory.storage-location.created'";
  await until("the place", async () => (await count(bench, isStored)) === (await count(bench, isStored, "typescript")));
  for (const drop of undo) await drop();
  await bench.restart();
  const before = await count(bench);
  await compare.same("a place whose answer was lost, again", 201, add(bench, sent));
  compare.note("a place whose answer was lost, again", (await count(bench)) === before ? null : "is another");
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const many = (ask: () => Ask) => Array.from({ length: crowded }, ask);
  const crowd = async (name: string, asks: readonly Ask[], told = [200, 201, 409]) => {
    const before = await count(bench);
    const answers = await atOnce(bench, name, told, asks);
    return { answers: answers.filter(({ status }) => status < 400), stored: (await count(bench)) - before };
  };
  let where = "";
  for (let n = 0; n < 3; n += 1) {
    const attempt = next();
    const { answers, stored } = await crowd(
      "one place many times",
      many(() => add(bench, { attempt })),
    );
    must("one place many times: events", stored, 1);
    must("one place many times: answers", answers.length, crowded);
    must("one place many times: places", new Set(answers.map(({ text }) => text)).size, 1);
    where = `${places}/${answers[0]!.json<Told>().id}`;
  }
  const changes = await crowd(
    "one place changed many times",
    many(() => change(bench, where)),
  );
  must("one place changed many times: events", changes.stored, changes.answers.length);
  compare.note("one place changed many times", changes.answers.length > 0 ? null : "nobody was first");
  // Whoever comes after it was put away is refused.
  const mixed = await crowd(
    "one place put away while it is told anew",
    [...many(() => change(bench, where)), change(bench, where, { body: { ...whole, isArchived: true } })],
    [200, 400, 409],
  );
  compare.note("one place put away while it is told anew", mixed.stored >= mixed.answers.length ? null : "lost events");
  const gaps = await count(
    bench,
    `(SELECT stream_id FROM event_store_events WHERE stream_id LIKE 'inventory.storage-location-%' GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s
              WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  must("gaps in a stream", gaps, 0);
  // The one that was there from the start.
  const open = await count(bench, "inventory_mutation_attempts WHERE status = 'accepted'");
  must("changes without an end", open, 1);

  // Half a character is no JSON to the native host, and to PostgreSQL behind the other.
  const half = add(bench, { body: JSON.stringify(whole).replace("BACK", "\\ud800") });
  await compare.alone("a code of half a character", "typescript", half, "front", 500);
  await compare.alone("a code of half a character", "native", half, "front", 400);
}
