import { readFileSync } from "node:fs";
import { under } from "./environment";
import type { Bench } from "./bench";
import { id, type CallerName } from "./callers";
import { trap } from "./collections-failures";
import type { Ask, Door } from "./compare";
import type { Side } from "./databases";
import { publicHost } from "./hosts";
import { blocking, broken, inserted, waiting } from "./identity-attempts";
import { wanted } from "./identity-reads";
import { crowded, deaths, writesIn } from "./writes";

const updated = "identity.user-preferences.updated";
const tried = "identity.user-preferences.write-attempt-recorded";
const { align, stored, dies, leaves, crowd } = writesIn("identity");

type Told = Readonly<{
  version: number;
  status: string;
  replayed: boolean;
  preferences: Readonly<Record<string, string>>;
  error?: Readonly<{ code: string }>;
}>;
/** Whoever changes how they want pages here. The owner and the viewer are read elsewhere as they are. */
const by: CallerName = "manager";
const own = `identity.user-preferences-${id("usr", 7)}`;

const put = ({ at }: Bench, key: string | null, body: unknown, caller: CallerName = by, headers = {}): Ask =>
  at(wanted, caller, {
    method: "PUT",
    body,
    headers: { ...headers, ...(key === null ? {} : { "Idempotency-Key": key }) },
  });

/** Both sides answer this, and store so many events. */
async function told(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask,
  events: number,
  { door = "front", is, relayed }: Readonly<{ door?: Door; is?: Partial<Told>; relayed?: boolean }> = {},
) {
  const { compare } = bench;
  const before = await stored(bench);
  const { native } = await compare.same(name, status, ask, { door, ...(relayed ? { relayed } : {}) });
  const added = (await stored(bench)) - before;
  compare.note(name, added === events ? null : `stored ${added}`);
  const found = native.json<Told>();
  for (const [field, value] of Object.entries(is ?? {}))
    compare.note(name, found[field as keyof Told] === value ? null : `${field} is ${found[field as keyof Told]}`);
  return native;
}

export async function refused(bench: Bench) {
  const good = { colorMode: "dark" };
  for (const [name, key, body] of [
    ["no key", null, good],
    ["an empty key", "", good],
    ["a key of two words", "a b", good],
    ["a key that is too long", "k".repeat(129), good],
    ["no JSON", "none", "{"],
    ["null", "none", "null"],
    ["a list", "none", []],
    ["nothing", "none", {}],
    ["somebody", "none", { ...good, userId: id("usr", 7) }],
    ["a color nobody knows", "none", { colorMode: "Dark" }],
    ["a color that is null", "none", { colorMode: null }],
    ["a number for a density", "none", { density: 1 }],
    ["no language", "none", { locale: "" }],
    ["a language that is none", "none", { locale: "not a language" }],
    ["a language that is too long", "none", { locale: "e".repeat(129) }],
    ["a time zone that is none", "none", { timeZone: "Nowhere/Land" }],
    ["one that is right beside one that is not", "none", { locale: "tlh", density: "x" }],
  ] as const) {
    // What this host cannot tell from a language it does not know, the other one refuses.
    const relayed = name.endsWith("that is none") || name === "no language";
    await told(bench, `pages wanted with ${name}`, 400, put(bench, key, body), 0, { relayed });
  }
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const status = caller.may === null ? 401 : 400;
    await told(bench, `pages wanted by ${name}`, status, put(bench, "none", {}, name as CallerName), 0);
  }
}

export async function changed(bench: Bench) {
  const { compare } = bench;
  const first = put(bench, "one", { density: "compact", colorMode: "dark" });
  await told(bench, "pages wanted another way", 200, first, 2, {
    is: { status: "updated", replayed: false, version: 1 },
  });
  for (const door of ["front", "back"] as const) {
    const is = { status: "updated", replayed: true };
    await told(bench, `the same again, ${door}`, 200, first, 0, { door, is });
    const other = put(bench, "one", { density: "compact" });
    await told(bench, `the same key for less, ${door}`, 409, other, 0, { door });
  }
  await told(bench, "what is so already", 200, put(bench, "two", { colorMode: "dark" }), 1, {
    is: { status: "unchanged" },
  });
  await told(bench, "what is so already, again", 200, put(bench, "two", { colorMode: "dark" }), 0, {
    is: { status: "unchanged", replayed: true },
  });
  await told(bench, "pages wanted at the other host", 200, put(bench, "~!k", { reducedMotion: "always" }), 2, {
    door: "back",
  });
  const late = await told(bench, "the first again", 200, first, 0, { is: { version: 2 } });
  const { preferences } = late.json<Told>();
  compare.note("the first again", preferences.reducedMotion === "always" ? null : "tells what was so then");
  await compare.same("how pages are wanted now", 200, bench.at(wanted, by));
  for (const [n, caller] of ["checkout guest", "agent", "stranger"].entries())
    await told(
      bench,
      `pages wanted by the ${caller}`,
      200,
      put(bench, `by-${n}`, { density: "compact", colorMode: "light" }, caller as CallerName),
      2,
    );

  // Every language and time zone this host writes itself is written the same way by the other.
  const code = "../../../../bounded-contexts/identity/features/accounts/api/identity-api/src/preference_changes.rs";
  const source = readFileSync(new URL(code, import.meta.url), "utf8");
  const listed = (name: string) =>
    [
      ...source
        .split(`pub const ${name}: `)[1]!
        .split("];")[0]!
        .matchAll(/"([^"]+)"/gu),
    ].map(([, one]) => one!);
  const [languages, zones] = [listed("LANGUAGES"), listed("ZONES")];
  compare.note("languages and time zones", languages.length === 34 && zones.length === 43 ? null : "are others");
  for (const [n, timeZone] of zones.entries()) {
    const locale = languages[n % languages.length]!;
    const native = await told(bench, `${locale} in ${timeZone}`, 200, put(bench, `zone-${n}`, { locale, timeZone }), 2);
    const now = native.json<Told>().preferences;
    compare.note(`${locale} in ${timeZone}`, now.locale === locale && now.timeZone === timeZone ? null : "is another");
  }
  for (const [n, body, is] of [
    [1, { locale: "EN-us" }, ["locale", "en-US"]],
    [2, { timeZone: "america/chicago" }, ["timeZone", "America/Chicago"]],
    [3, { locale: "tlh", density: "comfortable" }, ["locale", "tlh"]],
  ] as const) {
    const ask = put(bench, `other-${n}`, body);
    const native = await told(bench, `one this host does not know, ${n}`, 200, ask, 2, { relayed: true });
    const found = native.json<Told>().preferences[is[0]];
    compare.note(`one this host does not know, ${n}`, found === is[1] ? null : `is ${found}`);
    await told(bench, `one this host does not know, ${n}, again`, 200, ask, 0, { relayed: true });
  }

  const light = { colorMode: "light" };
  for (const [trusted, setting] of [
    ["not believed", ""],
    ["believed", " True "],
  ] as const)
    await under(bench, { CHASE_SETS_TRUST_FORWARDED_HEADERS: setting }, async () => {
      for (const [n, headers] of [
        {},
        { host: "localhost:3000" },
        { host: "[::1]:3000", "x-forwarded-proto": "https" },
        { host: publicHost, "x-forwarded-proto": "http" },
        { host: "localhost", "x-forwarded-host": "shop.example.com, inner", "x-forwarded-proto": "HTTPS, http" },
        { "x-forwarded-host": "127.0.0.1:80" },
      ].entries())
        await compare.same(`the cookie of site ${n}, ${trusted}`, 200, put(bench, "light", light, by, headers));
    });
}

export async function damaged(bench: Bench) {
  const { compare } = bench;
  const ask = put(bench, "broken", { density: "compact", colorMode: "system" });
  await told(bench, "pages before the damage", 200, ask, 2);
  const before = await stored(bench);
  for (const [name, what, column, value] of [
    ["a receipt that says more", 0, "payload", "payload || '{\"more\": 1}'"],
    ["a receipt of another key", 0, "payload", 'payload || \'{"keyHash": "x"}\''],
    ["a receipt of another version", 0, "payload", "payload || '{\"preferenceVersion\": 1}'"],
    ["a receipt of what was so already", 0, "payload", 'payload || \'{"outcome": "unchanged"}\''],
    ["a receipt that is none", 0, "event_type", `'${updated}'`],
    ["a color nobody knows", 1, "payload", 'payload || \'{"colorMode": "x"}\''],
    ["another color than was asked for", 1, "payload", 'payload || \'{"colorMode": "light"}\''],
    ["an event nobody knows", 1, "event_type", "'identity.user-preferences.forgotten'"],
  ] as const)
    await broken(bench, what, column, value, async () => {
      const answer = await compare.alone(`pages with ${name}`, "native", ask, "front", 500);
      compare.note(`pages with ${name}`, answer.headers["set-cookie"] ? "set a cookie" : null);
      const other = await compare.alone(`pages with ${name}`, "typescript", ask);
      compare.note(`pages with ${name}`, other.status >= 400 ? null : "are proved to the other side");
    });
  compare.note("what nobody can prove", (await stored(bench)) === before ? null : "is changed");
  await told(bench, "pages after the damage", 200, ask, 0, { is: { replayed: true } });
}

/** What was wanted and its receipt are stored together or not at all. */
export async function died(bench: Bench) {
  const { compare, databases } = bench;
  const modes = ["dark", "light", "dark", "light", "dark"] as const;
  const ask = (n: number) => put(bench, `died-${n}`, { colorMode: modes[n]! });
  await told(bench, "pages before the hosts die", 200, put(bench, "died", { colorMode: "light" }), 2);
  for (const [n, kind] of [updated, tried].entries()) {
    const undo = await trap(databases.on("native", "identity"), true, inserted(kind));
    const before = await stored(bench);
    await compare.alone(`pages from a database without ${kind}`, "native", ask(n * 2), "front", 500);
    compare.note(
      `pages from a database without ${kind}`,
      (await stored(bench)) === before ? null : "are stored in part",
    );
    await undo();
    await align(bench);
    for (const [m, death] of deaths(kind).entries()) {
      if (n === 1 && m === 1) continue;
      await dies(bench, death, ask(n * 2 + m), 500);
      const [events, is] = death[2] ? [0, { replayed: true }] : [2, { replayed: false }];
      await told(bench, `pages after a host died at ${death[0]}, ${n}`, 200, ask(n * 2 + m), events, { is });
    }
  }
  await leaves(bench, inserted(tried), ask(3), 2);
}

/** Two at once: the second sees what the first said, and says its own after it. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  const lock = "SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
  const late = put(bench, "late", { density: "comfortable", reducedMotion: "never" });
  await blocking(
    bench,
    (client) => client.query(lock, [own]),
    async (release) => {
      const asked = compare.ask(late);
      await waiting(bench);
      await release();
      for (const [side, { status, text }] of Object.entries(await asked) as [
        Side,
        Readonly<{ status: number; text: string }>,
      ][])
        compare.note(`pages that waited on ${side}`, status === 200 ? null : `answered ${status} ${text}`);
    },
  );
  const once = put(bench, "many", { density: "compact", reducedMotion: "always" });
  const answers = await crowd(bench, "one change many times", [200, 409], Array(crowded).fill(once) as Ask[], () => 2);
  const made = answers.filter(({ status, json }) => status === 200 && !json<Told>().replayed);
  compare.note("one change many times", made.length === 1 ? null : `made ${made.length} times`);
  const modes = ["light", "dark", "system"];
  const each = Array.from({ length: crowded }, (_, n) => put(bench, `each-${n}`, { colorMode: modes[n % 3] }));
  const before = await stored(bench);
  const all = await Promise.all(each.map((ask) => compare.alone("many changes", "native", ask)));
  const done = answersOf(all.map((answer) => answer.json<Told>()));
  const other = all.length - done.updated - done.unchanged - done.refused;
  const added = (await stored(bench)) - before;
  const isRight = other === 0 && done.updated > 0 && added === 2 * done.updated + done.unchanged;
  compare.note("many changes", isRight ? null : `${JSON.stringify(done)} stored ${added}`);
  const { rows } = await databases
    .on("native", "identity")
    .query<{
      count: number;
    }>("SELECT count(*)::int AS count FROM event_store_events WHERE stream_id = $1 AND metadata->>'preferenceWriteKeyHash' IS NULL", [own]);
  compare.note("many changes", rows[0]!.count === 0 ? null : "are of no request");
}

const answersOf = (told: readonly Told[]) => ({
  updated: told.filter(({ status }) => status === "updated").length,
  unchanged: told.filter(({ status }) => status === "unchanged").length,
  refused: told.filter(({ error }) => error?.code === "preference_write_conflict").length,
});
