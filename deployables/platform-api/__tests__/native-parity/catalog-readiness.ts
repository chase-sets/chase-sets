import { everyCaller, type Bench } from "./bench";
import { readable, type Answer } from "./compare";
import { sides } from "./databases";
import { scrydexKey, scrydexTeam, startScrydex, type Reply, type Scrydex } from "./scrydex";

const path = "/source-observations/integration-control-plane/readiness";
const admin = "platform admin";
const versions = "catalog_provider_integration_profile_versions";
const kept = ["catalog_scope_sync_count_history", "catalog_scope_sync_count_usage_authority"] as const;

type Settings = Readonly<Record<string, string>>;
/** Where a check of the account may be kept, and by whom it is made. */
export const staging: Settings = {
  DEPLOYMENT_ENVIRONMENT: "staging",
  SCRYDEX_API_KEY: scrydexKey,
  SCRYDEX_TEAM_ID: ` ${scrydexTeam} `,
};

const period = { period_start: "2020-01-01T00:00:00Z", period_end: "2120-02-01T00:00:00+02:00" };
const account = (credits: Readonly<Record<string, unknown>>): Reply => ({
  status: 200,
  text: JSON.stringify({ data: { ...period, overage_credits_consumed: 0, ...credits } }),
});
export const well = account({ credits_remaining: 900, total_credits_consumed: 100 });

/** The body, with the host that the native side has for the address of a sample product of TCGplayer. */
export const neutralHost = (text: string) =>
  text.replaceAll("https://mp-search-api.tcgplayer.com/", "https://provider.example/");
export const sameHost = ({ text }: Answer) => readable(neutralHost(text));

/** Both sides with a stand-in for Scrydex, and what one of the two pages is asked with. */
export const providers = (bench: Bench, scrydex: Scrydex, page = path) => {
  const { compare, databases, at } = bench;
  const own = { NATIVE_SCRYDEX_ACCOUNT_BASE_URL: scrydex.address };
  /** Both sides anew, as if nobody had asked yet. */
  const start = async (settings: Settings = {}) => {
    const all = { ...staging, ...settings };
    const before = Object.keys(all).map((name) => [name, process.env[name]] as const);
    try {
      Object.assign(process.env, all);
      await bench.admit();
    } finally {
      for (const [name, value] of before)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    await bench.restart({ ...all, ...own });
  };
  const asks = (name: string, expected: Readonly<Record<(typeof sides)[number], number>>) => {
    for (const side of sides) {
      const asked = scrydex.asked(side);
      const is = asked.length === expected[side] ? null : `asked Scrydex ${asked.length} times, not ${expected[side]}`;
      compare.note(`${name}, ${side}`, is);
      const other = asked.filter(
        (one) => one.path !== "account/v1/usage" || one.accept !== "application/json" || !one.hasKey || !one.hasTeam,
      );
      compare.note(`${name}, ${side}`, other.length === 0 ? null : `asked something else: ${JSON.stringify(other)}`);
    }
  };
  const ledger = async (name: string) => {
    let rows = 0;
    for (const table of kept)
      rows += await compare.rows(
        `${table} ${name}`,
        (side) => databases.on(side, "catalog"),
        `SELECT to_jsonb(one)::text AS row FROM ${table} one ORDER BY to_jsonb(one)->'position', one.account_slot`,
      );
    return rows;
  };
  const both = (sql: string, values: readonly unknown[] = []) =>
    Promise.all(sides.map((side) => databases.on(side, "catalog").query(sql, [...values])));
  const ask = at(page, admin);
  const same = (name: string, status = 200, relayed = false) =>
    compare.same(name, status, ask, { relayed, told: sameHost });
  return { start, own, asks, ledger, both, ask, same };
};

/** Runs with a stand-in for Scrydex, which goes when it ends. */
export const withScrydex = (run: (bench: Bench, scrydex: Scrydex) => Promise<void>) => async (bench: Bench) => {
  const scrydex = await startScrydex();
  try {
    await run(bench, scrydex);
  } finally {
    await scrydex.close();
    await bench.admit();
  }
};

export const once = { typescript: 1, native: 1 };
export const never = { typescript: 0, native: 0 };

/** Everybody is told of one check, and it is kept once. */
export const checkedOnce = withScrydex(async (bench, scrydex) => {
  const { compare } = bench;
  const { start, asks, ledger, ask, same } = providers(bench, scrydex);
  scrydex.answer(well);
  await start();
  await everyCaller(bench, "catalog.view", [["GET", path, 200]], sameHost);
  asks("every caller", once);
  const { native } = await same("asked again");
  const { units } = native.json<{ units: { providerKey: string }[] }>();
  const told = new Set(units.map(({ providerKey }) => providerKey));
  compare.note("providers", told.size > 7 ? null : `are only ${[...told].join()}`);
  asks("asked again", never);
  compare.note("what is kept", (await ledger("after one check")) === 2 ? null : "is not one check and what it led to");

  // Ten who ask before there is an answer wait for the same one.
  await start();
  const together = await Promise.all(Array.from({ length: 10 }, () => compare.ask(ask)));
  asks("ten at once", once);
  const others = together.filter(({ typescript, native: own }) => typescript.status !== 200 || own.status !== 200);
  compare.note("ten at once", others.length === 0 ? null : `are ${others.length} without an answer`);
  await ledger("after a second check");
});

/** What Scrydex may answer, and nothing it wrote is told. */
export const answered = withScrydex(async (bench, scrydex) => {
  const { start, asks, ledger, same } = providers(bench, scrydex);
  const replies: Readonly<Record<string, Reply>> = {
    "few credits": account({ credits_remaining: 100, total_credits_consumed: 900 }),
    "no credits": account({ credits_remaining: 0, total_credits_consumed: 1_000 }),
    "credits beyond the plan": account({
      credits_remaining: 5,
      total_credits_consumed: 5,
      overage_credits_consumed: 7,
    }),
    "credits that are no numbers": account({ credits_remaining: "900", total_credits_consumed: 1.5 }),
    "a period that is over": account({ period_end: "2021-01-01T00:00:00Z", credits_remaining: 1 }),
    "a period without an hour": account({
      period_start: "2020-01-01",
      credits_remaining: 9,
      total_credits_consumed: 1,
    }),
    "no account": { status: 200, text: "[]" },
    "no JSON": { status: 200, text: '{"data":' },
    "an unknown key": { status: 401, text: '{"message":"written by the stand-in"}' },
    "a key without rights": { status: 403, headers: { "retry-after": "30" }, text: "written by the stand-in" },
    "too many requests": { status: 429, headers: { "retry-after": "7.9" }, text: "{}" },
    "a bill to pay": { status: 402, text: "" },
    "words of credits": { status: 400, text: '{"error":["No CREDITS, written by the stand-in"]}' },
    "a server that is down": { status: 503, headers: { "retry-after": "soon" }, text: "no" },
    "another address": { status: 302, headers: { location: "http://127.0.0.1:1/" }, text: "" },
    "no answer": { text: "" },
  };
  for (const [name, reply] of Object.entries(replies)) {
    scrydex.answer(reply);
    await start();
    const { native } = await same(name);
    bench.compare.note(name, native.text.includes("stand-in") ? "tells what Scrydex wrote" : null);
    asks(name, once);
    await same(`${name}, asked again`);
    asks(`${name}, asked again`, never);
  }
  await ledger("after every reply");
});

/** What the settings stop, and the versions that are stored. */
export const stopped = withScrydex(async (bench, scrydex) => {
  const { start, asks, both, same } = providers(bench, scrydex);
  scrydex.answer(well);
  const { rows: before } = await bench.databases.on("typescript", "catalog").query<{
    row: unknown;
  }>(`SELECT to_jsonb(one) AS row FROM ${versions} one WHERE provider_key IN ('tcgdex', 'tcgplayer')`);
  const card = "tcgdex:pokemon:single-card:source-observation-import";
  for (const settings of [
    { CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "read-only", CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "scryfall" },
    {
      CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP: "scrydex",
      CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "cache-only",
      CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED: card,
      CATALOG_INTEGRATION_WORKER_MODE: "disabled",
    },
    { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "disabled", CATALOG_INTEGRATION_IMPORTS_DISABLED: "all" },
  ] as readonly Settings[]) {
    await start(settings);
    await same(`with ${Object.keys(settings).join()}`);
  }

  await start();
  // What was stored before the columns had JSON, and versions of TCGplayer in every state.
  const text = (column: string) => `${column} = to_jsonb(${column}::text)`;
  await both(
    `UPDATE ${versions} SET ${text("profile_json")}, ${text("executable_mapping_contract_json")}
      WHERE provider_key IN ('tcgdex', 'tcgplayer')`,
  );
  await same("versions that are kept as text");
  const objects = (column: string) => `${column} = (${column} #>> '{}')::jsonb`;
  await both(
    `UPDATE ${versions} SET ${objects("profile_json")}, ${objects("executable_mapping_contract_json")}
      WHERE provider_key IN ('tcgdex', 'tcgplayer')`,
  );
  await both(`UPDATE ${versions} SET active = false, lifecycle = 'deprecated' WHERE provider_key = 'tcgplayer'`);
  await same("no version of TCGplayer in force");
  await both(
    `UPDATE ${versions} SET profile_json = jsonb_set(profile_json, '{connector,kind}', '"synthetic-kind"')
      WHERE provider_key = 'tcgdex' AND active`,
  );
  await same("another connector of TCGdex");
  await both(`UPDATE ${versions} SET active = false WHERE provider_key = 'tcgdex'`);
  await start();
  for (const side of sides) scrydex.asked(side);
  await same("no version of TCGdex in force", 500);
  asks("no version of TCGdex in force", never);
  await both(`DELETE FROM ${versions} WHERE provider_key = 'tcgplayer'`);
  await both(`UPDATE ${versions} SET active = true WHERE provider_key = 'tcgdex' AND lifecycle = 'active'`);
  await same("no version of TCGplayer");
  // The other phases find what the Catalog came with.
  await both(
    `INSERT INTO ${versions} SELECT (jsonb_populate_record(NULL::${versions}, one)).* FROM jsonb_array_elements($1::jsonb) one
      ON CONFLICT (provider_key, profile_key, profile_version) DO UPDATE SET profile_json = excluded.profile_json`,
    [JSON.stringify(before.map(({ row }) => row))],
  );
});

/** A check that cannot be kept is an error for who waited, and is told to whoever asks next. */
export const unkept = withScrydex(async (bench, scrydex) => {
  const { start, asks, ledger, both, same } = providers(bench, scrydex);
  const [, authority] = kept;
  scrydex.answer(well);
  await start();
  await both(`ALTER TABLE ${authority} RENAME TO ${authority}_gone`);
  await same("a check that cannot be kept", 500);
  asks("a check that cannot be kept", once);
  await same("after it");
  asks("after it", never);
  await both(`ALTER TABLE ${authority}_gone RENAME TO ${authority}`);
  await ledger("without the check that could not be kept");
  // What it led to is made again from every check that was kept.
  await both(`UPDATE ${authority} SET payload = '{"unreadable":true}'`);
  await start();
  await same("what cannot be read of the ledger");
  await ledger("made again");
});

/** Where the native host may not ask, the TypeScript API does. */
export const leftAlone = withScrydex(async (bench, scrydex) => {
  const { start, own, asks, same } = providers(bench, scrydex);
  scrydex.answer(well);
  await start();
  let first = true;
  for (const [name, settings] of Object.entries({
    "no key": { SCRYDEX_API_KEY: " " },
    "no team": { SCRYDEX_TEAM_ID: "" },
    "another environment": { DEPLOYMENT_ENVIRONMENT: "test" },
    production: { DEPLOYMENT_ENVIRONMENT: "production" },
    "a window for requests": { CATALOG_PROVIDER_SEND_WINDOW_ENABLED: "true" },
    "a setting that means nothing": { CATALOG_INTEGRATION_WORKER_MODE: "sometimes" },
    "another address": { NATIVE_SCRYDEX_ACCOUNT_BASE_URL: "http://example.test" },
  } as Readonly<Record<string, Settings>>)) {
    await bench.restart({ ...staging, ...own, ...settings });
    await same(name, 200, true);
    // The TypeScript API alone asks, and so does the one behind the native host.
    asks(name, { typescript: first ? 2 : 0, native: 0 });
    first = false;
  }
});
