import type { PlatformApiContextName } from "../../src/config";
import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { never, once, providers, sameHost, staging, well, withScrydex } from "./catalog-readiness";
import { readable, type Answer } from "./compare";
import { sides, type Side } from "./databases";
import { append, after, applied } from "./freshness";
import type { Reply, Scrydex } from "./scrydex";

const path = "/provider-connections";
const readiness = "/api/catalog/source-observations/integration-control-plane/readiness";
const operator = "platform admin";
const own = "platform-operations";

type Row = Readonly<{
  id: string;
  health: string;
  credentialReadiness: string;
  observedAt: string | null;
  freshnessState: string;
  ageSeconds: number | null;
}>;
type Section = Readonly<{ state: string; rows: readonly Row[] }>;
type Told = Readonly<{ evaluatedAt: string; catalog: Section; channels: Section }>;

/** Each side says how old a row is by its own clock, which `aged` looks at. */
const told = ({ text }: Answer) => readable(text).replaceAll(/"ageSeconds":"number [^"]+"/gu, '"ageSeconds":"so old"');

const written = /"observedAt":"([^"]*)"[^{}]*(?:\{[^{}]*\}[^{}]*)*?"ageSeconds":([^,}]+)/gu;
/** Every age is what lies between the two times beside it, written as Node writes it. */
function aged({ text }: Answer) {
  const { evaluatedAt } = JSON.parse(text) as Told;
  const wrong = [...text.matchAll(written)].filter(([, observed, age]) => {
    const seconds = (Date.parse(evaluatedAt) - Date.parse(observed!)) / 1_000;
    return age !== "null" && age !== String(seconds);
  });
  return wrong.length === 0 ? null : `${wrong.length} ages are wrong, the first ${wrong[0]![2]}`;
}

/** Both sides with a stand-in for Scrydex, and the page of the connections. */
function connections(bench: Bench, scrydex: Scrydex) {
  const { compare } = bench;
  const its = providers(bench, scrydex, path);
  const same = async (name: string, { ask = its.ask, relayed = false } = {}) => {
    const answers = await compare.same(name, 200, ask, { relayed, told });
    for (const side of sides) compare.note(`${name}, ${side}`, aged(answers[side]));
    return { typescript: answers.typescript.json<Told>(), native: answers.native.json<Told>() };
  };
  /** What either side says of the key for Scrydex must be this. */
  const key = async (name: string, says: string) => {
    const answers = await same(name);
    for (const side of sides) {
      const row = answers[side].catalog.rows.find(({ id }) => id === "scrydex");
      compare.note(`${name}, ${side}`, row?.credentialReadiness === says ? null : `the key is ${JSON.stringify(row)}`);
    }
  };
  return { ...its, same, key };
}

const both = ({ databases }: Bench, context: PlatformApiContextName, sql: string, values: readonly unknown[] = []) =>
  Promise.all(sides.map((side) => databases.on(side, context).query(sql, [...values])));

async function without(bench: Bench, context: PlatformApiContextName, table: string, during: () => Promise<unknown>) {
  await both(bench, context, `ALTER TABLE ${table} RENAME TO put_away`);
  try {
    await during();
  } finally {
    await both(bench, context, `ALTER TABLE put_away RENAME TO ${table}`);
  }
}

const expected = (bench: Bench, name: string, is: unknown, right: unknown) =>
  bench.compare.note(name, JSON.stringify(is) === JSON.stringify(right) ? null : JSON.stringify(is));

/** A platform administrator is told, and everybody else why not, before anybody asks Scrydex. */
export const callers = withScrydex(async (bench, scrydex) => {
  const { start, asks, same } = connections(bench, scrydex);
  scrydex.answer(well);
  await start();
  await everyCaller(bench, "provider-connections.view", [["GET", path, 200]], told);
  asks("every caller", once);
  await same("with a query", { ask: bench.at(`${path}?limit=1&limit=x`, operator) });
});

/** What the last check says of the key. One that it refused is not told as set up. */
export const keys = withScrydex(async (bench, scrydex) => {
  const { start, asks, key, ledger } = connections(bench, scrydex);
  const refused = (status: number, more: Partial<Reply> = {}): Reply => ({ status, text: "{}", ...more });
  for (const [name, reply, says] of [
    ["a key that is well", well, "configured"],
    ["a key Scrydex does not know", refused(401), "invalid"],
    ["a key without rights", refused(403), "unknown"],
    ["a bill to pay", refused(402), "configured"],
    ["a server that is down", refused(503), "configured"],
    ["too many requests", refused(429, { headers: { "retry-after": "7" } }), "configured"],
  ] as const) {
    scrydex.answer(reply);
    await start();
    await key(name, says);
    asks(name, once);
    await key(`${name}, asked again`, says);
    asks(`${name}, asked again`, never);
  }
  await ledger("after every reply");
});

const noKey = { SCRYDEX_API_KEY: "", SCRYDEX_TEAM_ID: "", NATIVE_SCRYDEX_CREDENTIALS: "missing" } as const;

/** The native host is told that there is no key, and asks nobody. */
export const missing = withScrydex(async (bench, scrydex) => {
  const { start, own: its, asks, key } = connections(bench, scrydex);
  scrydex.answer(well);
  await start(noKey);
  await key("no key", "missing");
  await bench.restart({ ...staging, ...its, ...noKey, DEPLOYMENT_ENVIRONMENT: "production" });
  await key("no key in production", "missing");
  asks("no key", never);
  // The Catalog's own page is told here too. It says what may be imported, so both have to be in one environment.
  await start({ ...noKey, DEPLOYMENT_ENVIRONMENT: "production" });
  await bench.compare.same(
    "the readiness without a key",
    200,
    { ...bench.at("", operator), path: readiness },
    { told: sameHost },
  );
  asks("the readiness without a key", never);
});

/** Where the native host cannot say how the key is, the TypeScript API does. */
export const leftAlone = withScrydex(async (bench, scrydex) => {
  const { start, own: its, asks, same } = connections(bench, scrydex);
  scrydex.answer(well);
  await start();
  let first = true;
  for (const [name, settings] of Object.entries({
    "no key, and nobody said so": { SCRYDEX_API_KEY: "" },
    "a key that only the TypeScript API has": { SCRYDEX_API_KEY: "", NATIVE_SCRYDEX_CREDENTIALS: "present" },
    "a key that is said to be missing": { NATIVE_SCRYDEX_CREDENTIALS: "missing" },
    "a key, and a word that means nothing": { NATIVE_SCRYDEX_CREDENTIALS: "yes" },
    "a key in production": { DEPLOYMENT_ENVIRONMENT: "production" },
  } as Readonly<Record<string, Readonly<Record<string, string>>>>)) {
    await bench.restart({ ...staging, ...its, ...settings });
    await same(name, { relayed: true });
    asks(name, { typescript: first ? 2 : 0, native: 0 });
    first = false;
  }
});

/** The same check serves the Catalog's own page, whichever is asked first. */
export const shared = withScrydex(async (bench, scrydex) => {
  const { start, asks, same } = connections(bench, scrydex);
  scrydex.answer(well);
  const page = { ...bench.at("", operator), path: readiness };
  const look = () => Promise.all(sides.map((side) => bench.compare.alone("the readiness", side, page, "front", 200)));
  await start();
  await same("before the readiness");
  await look();
  asks("the connections first", once);
  await start();
  await look();
  await same("after the readiness");
  asks("the readiness first", once);
  await start();
  await Promise.all([look(), ...Array.from({ length: 5 }, (_, n) => same(`at once ${n}`))]);
  asks("both at once", once);
});

/** One source that cannot be read does not hide the other. */
export const unread = withScrydex(async (bench, scrydex) => {
  const { start, asks, both: catalog, same } = connections(bench, scrydex);
  scrydex.answer(well);
  await start();
  const states = ({ catalog: one, channels }: Told) => [one.state, channels.state];
  const look = async (name: string, right: readonly string[]) => {
    const answers = await same(name);
    for (const side of sides) expected(bench, `${name}, ${side}`, states(answers[side]), right);
  };
  const versions = "catalog_provider_integration_profile_versions";
  // Without one the TypeScript API does not look at the health of any.
  for (const side of sides) await insert(bench.databases.on(side, "channels"), "channel_connections", connection(1));
  await look("with both", ["available", "available"]);
  asks("with both", once);
  await without(bench, "catalog", versions, () => look("without the Catalog's", ["unavailable", "available"]));
  for (const table of ["channel_connections", "channel_connection_health"])
    await without(bench, "channels", table, () => look(`without ${table}`, ["available", "unavailable"]));
  await without(bench, "catalog", versions, () =>
    without(bench, "channels", "channel_connections", () => look("without either", ["unavailable", "unavailable"])),
  );
  await catalog(`UPDATE ${versions} SET active = false WHERE provider_key = 'tcgdex'`);
  await look("no version of TCGdex in force", ["unavailable", "available"]);
  await catalog(`UPDATE ${versions} SET active = true WHERE provider_key = 'tcgdex' AND lifecycle = 'active'`);
  await look("with both again", ["available", "available"]);
  await both(bench, "channels", "DELETE FROM channel_connections");
});

const connection = (n: number, more: Readonly<Record<string, unknown>> = {}) => ({
  connection_id: `connection-${String(n).padStart(4, "0")}`,
  account_id: `acc_${n % 7}`,
  provider_key: n % 2 ? "ebay" : "tcgplayer",
  environment: "sandbox",
  status: ["pending-setup", "active", "paused", "disconnected"][n % 4],
  created_at: "2026-11-01T08:00:00.000Z",
  created_at_instant: "2026-11-01T08:00:00.000Z",
  projection_updated_at: "2026-11-01T08:00:00.000Z",
  last_stream_version: 1,
  ...more,
});

/** When a connection was last looked at, in every form that may be stored, and whether that gives it an age. */
const looked: readonly (readonly [observed: string | null, hasAge: boolean])[] = [
  ["2026-12-01T00:00:00.000Z", true],
  ["2026-12-01T00:00:00Z", true],
  ["2026-12-01T00:00:00.1Z", true],
  ["2026-12-01T00:00:00.123456Z", true],
  ["2026-12-01T05:30:00+05:30", true],
  ["2026-11-30T23:00:00.5-01:00", true],
  ["1969-12-31T23:59:59.999Z", true],
  ["2024-02-29T12:00:00Z", true],
  ["2026-02-29T12:00:00Z", false],
  ["2026-13-01T00:00:00Z", false],
  ["2026-12-01T25:00:00Z", false],
  ["2026-12-01", false],
  ["2026-12-01 00:00:00Z", false],
  ["2026-12-01T00:00:00", false],
  ["2026-12-01T00:00:00+0530", false],
  ["2126-12-01T00:00:00.000Z", false],
  ["yesterday", false],
  ["", false],
  [null, false],
];

/** What the sellers' connections say, and how many of them are told. */
export const sellers = withScrydex(async (bench, scrydex) => {
  const { databases } = bench;
  const { start, same } = connections(bench, scrydex);
  scrydex.answer(well);
  await start();
  for (const side of sides) {
    const db = databases.on(side, "channels");
    for (const [n, [observed]] of looked.entries()) {
      await insert(db, "channel_connections", connection(n));
      await insert(db, "channel_connection_health", {
        connection_id: connection(n).connection_id,
        account_id: "acc_other",
        policy_revision: "1",
        evaluation_generation: 1,
        state: ["unknown", "healthy", "degraded", "failing"][n % 4],
        reasons: [],
        observed_at: observed,
      });
    }
    // Nobody has looked at this one, and nobody has the one this was seen of.
    await insert(db, "channel_connections", connection(40));
    await insert(
      db,
      "channel_connections",
      connection(41, { connection_id: "Connection Ä/1", provider_key: "étoile" }),
    );
    await insert(db, "channel_connection_health", {
      connection_id: "gone",
      account_id: "acc_1",
      policy_revision: "1",
      evaluation_generation: 1,
      state: "failing",
      reasons: [],
      observed_at: "2026-12-01T00:00:00.000Z",
    });
  }
  const answers = await same("connections of sellers");
  const agesOf = ({ channels }: Told) =>
    looked.map((_, n) => {
      const row = channels.rows.find(({ id }) => id === connection(n).connection_id);
      return row?.ageSeconds != null && row.freshnessState === "ageOnly";
    });
  for (const side of sides)
    expected(
      bench,
      `ages, ${side}`,
      agesOf(answers[side]),
      looked.map(([, hasAge]) => hasAge),
    );

  const add = (count: number) =>
    both(
      bench,
      "channels",
      `INSERT INTO channel_connections (connection_id, account_id, provider_key, environment, status, created_at,
          created_at_instant, projection_updated_at, last_stream_version)
        SELECT 'more-' || n, 'acc_1', 'ebay', 'sandbox', 'active', '', now(), now(), 1
          FROM generate_series((SELECT count(*) FROM channel_connections), $1::integer - 1) AS n`,
      [count],
    );
  const many = async (count: number, state: string) => {
    await add(count);
    const all = await same(`${count} connections`);
    for (const side of sides) {
      const { channels } = all[side as Side];
      expected(
        bench,
        `${count} connections, ${side}`,
        [channels.state, channels.rows.length],
        [state, Math.min(count, 1_000)],
      );
    }
  };
  await many(100, "available");
  await many(999, "available");
  await many(1_000, "available");
  await many(1_001, "partial");
  await both(bench, "channels", "TRUNCATE channel_connections, channel_connection_health");
  await many(0, "available");
});

/** A read after a write waits for what Platform Operations follows, and for nobody's provider. */
export const readAfterWrite = withScrydex(async (bench, scrydex) => {
  const { compare } = bench;
  const { start, asks } = connections(bench, scrydex);
  scrydex.answer(well);
  await start();
  const position = await append(bench, "inventory", "inventory.parity-connections", ["inventory.parity.noted"]);
  const ask = after(bench, path, { inventory: position }, operator);
  await compare.same("before it was applied", 503, ask, { told });
  asks("before it was applied", never);
  await applied(bench, own, "inventory", position, [["support-inventory-hold-collision", 1]]);
  await compare.same("after it was applied", 200, ask, { told });
  // Nothing of Pricing's is followed there.
  await compare.same("after an event of Pricing", 200, after(bench, path, { pricing: 1 }, operator), { told });
  asks("after it was applied", once);
});
