import { request as httpRequest } from "node:http";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { holding, trap, until, type Caught } from "./collections-failures";
import { readable, send, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";
import { blocking, waiting } from "./identity-attempts";
import { expected } from "./payments-reads";
import type { Row } from "./public-presence-fixtures";
import { operator, paths } from "./public-presence-reads";
import { everywhere, own, tables } from "./public-presence-stored";

type Method = "POST" | "PUT" | "DELETE";
type List = Readonly<{ items: readonly Row[] }>;

const one = (id: string) => `${paths.messages}/${id}`;
const ask = ({ at }: Bench, method: Method, path: string, body?: unknown) => at(path, operator, { method, body });
const change = { method: "PUT", path: one("pbm_first") } as const;
const nobodys = one("pbm_nobody");
/** Each side mints ids of its own. */
const minted = /pbm_[0-9a-f]{32}/gu;
export const told = { told: ({ text }: Answer) => readable(text.replace(minted, "one")) };

/** Both lists are the same, whichever host is asked. */
async function listed({ compare, at }: Bench, when: string) {
  for (const door of ["front", "back"] as const) {
    await compare.same(`the messages to show ${when}, ${door}`, 200, at(paths.bar, "nobody"), { door, ...told });
    await compare.same(`all messages ${when}, ${door}`, 200, at(paths.messages, operator), { door, ...told });
  }
}

/** Every row but for its id and when it was written. */
async function rows({ databases }: Bench, side: Side, only = "TRUE") {
  const sql = `SELECT (to_jsonb(row) - 'id' - 'created_at' - 'updated_at')::text AS row
    FROM ${tables.messages} row WHERE ${only} ORDER BY 1`;
  return (await databases.on(side, own).query<{ row: string }>(sql)).rows.map(({ row }) => row);
}

export async function refusals(bench: Bench) {
  const { compare } = bench;
  const before = await rows(bench, "native");
  const title = "Refused";
  const each = [{ method: "POST", path: paths.messages }, change] as const;
  for (const { method, path } of each) {
    for (const [name, body] of [
      ["nothing", ""],
      ["no JSON", "{"],
      ["a list", []],
      ["a text", '"a"'],
      ["a number", "1"],
      ["no fields", {}],
      ["no title", { title: null, startsAt: "soon" }],
      ["an empty title", { title: "" }],
      ["a blank title", { title: " \ufeff\n" }],
      ["a title that is an empty list", { title: [] }],
      ["a start that is none", { title, startsAt: "soon" }],
      ["a start without its zone", { title, startsAt: "2026-01-01T00:00" }],
      ["a day alone", { title, endsAt: "2026-01-01" }],
      ["a month nobody has", { title, endsAt: "2026-13-01T00:00Z" }],
      ["an hour nobody has", { title, endsAt: "2026-01-01T25:00Z" }],
      ["a zone nobody has", { title, endsAt: "2026-01-01T00:00+24:00" }],
      ["a zone of hours alone", { title, endsAt: "2026-01-01T00:00+05" }],
      ["an end before its start", { title, startsAt: "2026-01-02T00:00Z", endsAt: "2026-01-01T00:00Z" }],
      ["an end at its start", { title, startsAt: "2026-01-01T01:00+01:00", endsAt: "2026-01-01 00:00Z" }],
      ["a link that is not safe", { title, href: "http://example.test" }],
      ["a link that is a script", { title, href: "javascript:alert(1)" }],
      ["a link to a word", { title, href: "browse" }],
      ["a link in capitals", { title, href: "HTTPS://example.test" }],
      ["null", "null"],
      ["a title without a text", { title: { toString: 1 } }],
      ["a place without a number", { title, displayOrder: { toString: 1 } }],
      ["a place too far down", { title, displayOrder: 2 ** 31 }],
      ["a place too far up", { title, displayOrder: "-2147483649" }],
      ["a place without an end", { title, displayOrder: 1e21 }],
      ["an end past the year 9999", { title, endsAt: "9999-12-31T23:59-05:00" }],
      ["a zero in the title", { title: "a\0b" }],
      ["a zero in a link", { title, href: "/a\0" }],
      ["a zero in a description", { title, description: "\0" }],
      ["a zero in a label", { title, linkLabel: "a\0" }],
      ["neither a title nor a number", { title: { toString: 1 }, displayOrder: { toString: 1 } }],
      ["a blank title and a place without a number", { title: " ", displayOrder: { toString: 1 } }],
      ["a wrong start and a place too far down", { title, startsAt: "soon", displayOrder: 2 ** 31 }],
      ["a wrong link and a place too far down", { title, href: "a", displayOrder: 2 ** 31 }],
      ["a place too far down and a zero", { title: "a\0b", displayOrder: 2 ** 31 }],
    ] as const)
      await compare.same(`${method} of ${name}`, 400, ask(bench, method, path, body), told);
  }
  // What only the native host refuses, of a message that is not there.
  for (const [name, body] of [
    ["a day the month does not have", { title, startsAt: "2026-02-30T00:00Z" }],
    ["a zone a day ahead", { title, startsAt: "2026-01-01 00:00+24:00" }],
    ["half a character", '{"title":"\\ud800"}'],
    ["a number no double holds", '{"title":"a","displayOrder":1e999}'],
  ] as const) {
    const put = ask(bench, "PUT", nobodys, body);
    await compare.alone(name, "typescript", put, "front", 404);
    await compare.alone(name, "native", put, "front", 400);
  }
  for (const id of ["pbm_nobody", "%20pbm_first", "PBM_FIRST", "%F0%9F%90%89", "a%2Fb"]) {
    await compare.same(`a change of ${id}`, 404, ask(bench, "PUT", one(id), { title }));
    await compare.same(`${id} taken away`, 404, ask(bench, "DELETE", one(id)));
    for (const verb of ["activate", "deactivate"])
      await compare.same(`${verb} ${id}`, 404, ask(bench, "POST", `${one(id)}/${verb}`));
  }
  // The native host leaves a path with a zero to the TypeScript API.
  await compare.same("a zero taken away", 500, ask(bench, "DELETE", one("pbm_%00")), { relayed: true });
  const after = await rows(bench, "native");
  compare.note("what was refused", JSON.stringify(after) === JSON.stringify(before) ? null : "was stored");
  await listed(bench, "after what was refused");
}

export async function writers(bench: Bench) {
  await everyCaller(bench, "public-presence.view", [
    ["POST", paths.messages, 400],
    ["PUT", nobodys, 400],
    ["PUT", nobodys, 404, { body: { title: "a" } }],
    ["DELETE", nobodys, 404],
    ["POST", `${nobodys}/activate`, 404],
    ["POST", `${nobodys}/deactivate`, 404],
  ]);
}

const card = "\u{1f0cf}";
const bodies: readonly (readonly [name: string, body: Row, holds: Row])[] = [
  ["that says the least", { title: " a\ufeff" }, { title: "a", tone: "info", is_active: true, display_order: 100 }],
  [
    "in other forms",
    {
      title: 5,
      description: " ",
      href: " /a ",
      linkLabel: 7,
      tone: "loud",
      isActive: "no",
      displayOrder: "-7.9",
      startsAt: " 2026-01-01 00:00+02 ",
      endsAt: "",
    },
    { title: "5", description: null, href: "/a", link_label: null, is_active: true, display_order: -7 },
  ],
  [
    "of lists",
    {
      title: ["a", null, [true, 1e21]],
      displayOrder: [5],
      startsAt: "2026-01-01t00:00:00.1239999999999z",
      endsAt: "2098-12-31T24:00:00.0Z",
    },
    { title: "a,,true,1e+21", starts_at: "2026-01-01T00:00:00.123Z", ends_at: "2099-01-01T00:00:00.000Z" },
  ],
  [
    "too long",
    {
      title: card.repeat(100),
      description: "\u00e9".repeat(300),
      href: `https://${card.repeat(200)}`,
      linkLabel: `a${card.repeat(50)}`,
      tone: "success",
      isActive: false,
      displayOrder: 2 ** 31 - 0.5,
      startsAt: "2026-01-01T00:00-0530",
    },
    {
      title: card.repeat(70),
      link_label: `a${card.repeat(39)}\ufffd`,
      is_active: false,
      display_order: 2 ** 31 - 1,
      starts_at: "2026-01-01T05:30:00.000Z",
    },
  ],
  [
    "with words for numbers",
    { title: {}, displayOrder: "Infinity", isActive: null, tone: ["info"] },
    { title: "[object Object]", display_order: 100, is_active: true },
  ],
  ["with a truth for a number", { title: false, displayOrder: true }, { title: "false", display_order: 1 }],
  ["with quotes", { title: "a'b\"c\\", displayOrder: -0.5 }, { title: "a'b\"c\\", display_order: 0 }],
];

/** One host changes what the other made. */
export async function across(bench: Bench) {
  const { compare } = bench;
  for (const [n, [name, body, holds]] of bodies.entries()) {
    const [here, there] = n % 2 ? (["back", "front"] as const) : (["front", "back"] as const);
    const made = await compare.same(`a message ${name}`, 201, ask(bench, "POST", paths.messages, body), {
      door: here,
      ...told,
    });
    const held = () => Object.keys(holds).map((key) => made.native.json<Row>()[key]);
    expected(bench, `a message ${name}`, made.native, held, Object.values(holds));
    const mine = (side: Side) => one(made[side].json<{ id: string }>().id);
    const say = (what: string, status: number, door: "front" | "back", method: Method, under = "", more?: unknown) =>
      compare.same(`${what} ${name}`, status, (side) => ask(bench, method, mine(side) + under, more), {
        door,
        ...told,
      });
    await listed(bench, `with one ${name}`);
    const [, next] = bodies[(n + 1) % bodies.length]!;
    await say("a change of one", 200, there, "PUT", "", next);
    // The answer was lost, say.
    await say("the same change of one", 200, here, "PUT", "", next);
    await say("shown, one", 200, here, "POST", "/activate", {});
    await say("shown again, one", 200, there, "POST", "/activate");
    await listed(bench, `with one changed ${name}`);
    await say("hidden, one", 200, there, "POST", "/deactivate", "{");
    await say("hidden again, one", 200, here, "POST", "/deactivate");
    await listed(bench, `with one hidden ${name}`);
    await say("taken away, one", 200, there, "DELETE");
    for (const door of [here, there]) await say(`taken away again, ${door}, one`, 404, door, "DELETE");
    await say("shown after all, one", 404, here, "POST", "/activate");
  }
  await listed(bench, "at the end");
}

const forget = (bench: Bench, title: string) =>
  everywhere(bench, `DELETE FROM ${tables.messages} WHERE title LIKE $1`, [`${title}%`]);

/** Somebody else has the message a change is of. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  const [title, id] = ["Held", "pbm_held"];
  await everywhere(
    bench,
    `INSERT INTO ${tables.messages} (id, title, created_at, updated_at) VALUES ($1, $2, now(), now())`,
    [id, title],
  );
  const put = ask(bench, "PUT", one(id), { title: `${title} no more` });
  const row = (sql: string) => (client: PgPoolClient) => client.query(`${sql} WHERE id = $1`, [id]);
  const locked = (client: PgPoolClient) =>
    client.query(`SELECT FROM ${tables.messages} WHERE id = $1 FOR UPDATE`, [id]);
  for (const [name, hold, status] of [
    ["held for a moment", locked, 200],
    ["changed by somebody else", row(`UPDATE ${tables.messages} SET tone = 'warning', href = '/a'`), 200],
    ["taken away by somebody else", row(`DELETE FROM ${tables.messages}`), 404],
  ] as const)
    await blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(`a message ${name}`, status, put);
        await waiting(bench, own);
        await release();
        await answer;
      },
      own,
    );
  await listed(bench, "after others changed them");
}

const written = (title: string, kind?: "CONSTRAINT"): Caught => ({
  table: tables.messages,
  on: kind ? `AFTER INSERT ON ${tables.messages} DEFERRABLE INITIALLY DEFERRED` : `BEFORE INSERT ON ${tables.messages}`,
  when: `NEW.title = '${title}'`,
  ...(kind ? { kind } : {}),
});

/** Asks the native host, and hangs up when its write is caught. */
export async function leaves(bench: Bench, { path, headers, body }: Ask, caught: () => Promise<void>) {
  const text = JSON.stringify(body);
  const request = httpRequest({
    host: "127.0.0.1",
    port: bench.native().port,
    agent: false,
    method: "POST",
    path,
    headers: {
      ...headers,
      host: publicHost,
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
    },
  });
  request.on("error", () => {});
  request.end(text);
  await caught();
  request.destroy();
  // Long enough for the host to see it.
  await new Promise((resolve) => setTimeout(resolve, 200));
}

/** The host dies before or while a message is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", own);
  const struck = "Struck";
  const there = async (side: Side) => (await rows(bench, side, `title LIKE '${struck}%'`)).length;
  const post = (title: string): Ask => ask(bench, "POST", paths.messages, { title, displayOrder: -3 });
  for (const [title, isStored] of [
    [`${struck} before`, false],
    [`${struck} after`, true],
  ] as const) {
    const before = await there("native");
    const write = written(title, isStored ? "CONSTRAINT" : undefined);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", own), true, write));
    const create = post(title);
    await compare.alone(`the other side, ${title}`, "typescript", create, "front", isStored ? 201 : 500);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, create).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died, ${title}`, await answer);
    });
    await until("the end of the write", async () => {
      const busy = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return busy.rows[0]?.busy === false;
    });
    await bench.restart();
    if (!isStored) await compare.alone(`refused by the database, ${title}`, "native", create, "front", 500);
    for (const drop of undo) await drop();
    const now = (await there("native")) - before;
    compare.note(`what is there, ${title}`, now === Number(isStored) ? null : `is ${now}`);
    await listed(bench, `after ${title}`);
    await compare.same(`made after all, ${title}`, 201, create, told);
  }

  const left = `${struck} by a caller who left`;
  const undo = await trap(native, false, written(left));
  const before = await there("native");
  await holding(native, (caught) => leaves(bench, post(left), caught));
  await until("the message of a caller who left", async () => (await there("native")) === before + 1);
  await undo();
  await compare.alone("the same message on the other side", "typescript", post(left), "front", 201);
  await listed(bench, "with the one of a caller who left");
  await forget(bench, struck);
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare, at } = bench;
  const title = "Crowded";
  const many = (path: string, method: Method, body: (n: number) => unknown) =>
    Array.from({ length: crowded }, (_, n) => ask(bench, method, path, body(n)));
  const say = (n: number) => ({ title: `${title} ${n}`, description: `${title} ${n}`, displayOrder: n });
  const made = await atOnce(bench, "many messages", [201], many(paths.messages, "POST", say));
  const ids = new Set(made.map((answer) => answer.json<Row>().id));
  compare.note("many messages", ids.size === crowded ? null : `have ${ids.size} ids`);
  const mine = one(String([...ids][0]));
  for (let round = 0; round < 3; round += 1) {
    await atOnce(bench, "one message changed many times", [200], many(mine, "PUT", say));
    const { items } = (await compare.alone("it", "native", at(paths.messages, operator), "front", 200)).json<List>();
    const now = items.find(({ id }) => id === [...ids][0]);
    const isWhole = now && now.title === now.description && now.title === `${title} ${String(now.display_order)}`;
    compare.note("one message changed many times", isWhole ? null : `is ${JSON.stringify(now)}`);
  }
  const gone = await atOnce(
    bench,
    "one taken away many times",
    [200, 404],
    many(mine, "DELETE", () => undefined),
  );
  const first = gone.filter(({ status }) => status === 200).length;
  compare.note("one taken away many times", first === 1 ? null : `${first} times`);
  await forget(bench, title);
  for (const side of sides) {
    const kept = await rows(bench, side, `title LIKE '${title}%'`);
    compare.note(`what is left on ${side}`, kept.length === 0 ? null : `is ${kept.length}`);
  }
  await listed(bench, "after the crowd");
}
