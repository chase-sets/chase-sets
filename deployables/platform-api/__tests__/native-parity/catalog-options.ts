import { createHash } from "node:crypto";
import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { words } from "./catalog-fixtures";
import { sides } from "./databases";

const path = "/source-observations/integration-options";
const admin = "platform admin";
const versions = "catalog_provider_integration_profile_versions";
const lists = "catalog_provider_option_query_cache";
const minute = 60_000;
/** What asks a provider goes by them, and nothing here may ask one. */
const near = new Set(["127.0.0.1", "localhost", "[::1]"]);

type Version = Readonly<{
  provider_key: string;
  profile_key: string;
  profile_version: string;
  ingestion_unit_key: string;
  kinds: readonly string[];
}>;
export type Times = Readonly<{ fetched: number; expires: number; stale: number }>;
export const fresh: Times = { fetched: -10, expires: 60, stale: 600 };
export const older: Times = { fetched: -600, expires: -60, stale: 60 };
export const gone: Times = { fetched: -6_000, expires: -600, stale: -60 };

export const option = (value: string, more: Readonly<Record<string, unknown>> = {}) => ({
  providerKey: "synthetic",
  queryKind: "synthetic",
  value,
  label: `Synthetic ${value} ${words}`,
  description: null,
  parentValue: null,
  imageUrl: null,
  metadata: { cards: 12, nested: [1.5, null, { b: 1, a: 2 }] },
  ...more,
});
const several = Array.from({ length: 5 }, (_, n) => option(`list-${n}`));

/** Both sides, with what is in force and the lists that are kept. */
export async function kept(bench: Bench) {
  const { compare, databases, at } = bench;
  const { rows } = await databases.on("typescript", "catalog").query<Version>(
    `SELECT provider_key, profile_key, profile_version, ingestion_unit_key,
        ARRAY(SELECT one->>'queryKind' FROM jsonb_array_elements(profile_json->'optionQueries') one) AS kinds
      FROM ${versions} WHERE active AND lifecycle = 'active' AND profile_json->'capabilities' ? 'provider-option-query'
      ORDER BY provider_key, profile_key`,
  );
  const having = (provider: string, kind: string, unit = "") => {
    const found = rows.find(
      (row) => row.provider_key === provider && row.kinds.includes(kind) && row.ingestion_unit_key.includes(unit),
    );
    if (!found) throw new Error(`no version of ${provider} in force has the list ${kind}`);
    return found;
  };
  /** Keeps a list on both sides, under the name that both APIs have to look for. */
  const keep = async (
    of: Version,
    queryKind: string,
    { fetched, expires, stale }: Times,
    { language = "en", parent = "", items = several as unknown } = {},
  ) => {
    const request = {
      providerKey: of.provider_key,
      profileKey: of.profile_key.toLowerCase(),
      profileVersion: of.profile_version,
      ingestionUnitKey: of.ingestion_unit_key,
      queryKind,
      languageCode: language,
      parentValue: parent,
    };
    const cacheKey = `sha256:${createHash("sha256").update(JSON.stringify(request)).digest("hex")}`;
    const now = Date.now();
    const time = (minutes: number) => new Date(now + minutes * minute).toISOString();
    for (const side of sides) {
      const db = databases.on(side, "catalog");
      await db.query(`DELETE FROM ${lists} WHERE cache_key = $1`, [cacheKey]);
      await insert(db, lists, {
        cache_key: cacheKey,
        provider_key: request.providerKey,
        profile_key: request.profileKey,
        profile_version: request.profileVersion,
        ingestion_unit_key: request.ingestionUnitKey,
        query_kind: queryKind,
        language_code: language,
        parent_value: parent,
        items_json: JSON.stringify(items),
        item_count: 5,
        fetched_at: time(fetched),
        expires_at: time(expires),
        stale_until: time(stale),
      });
    }
  };
  const both = (sql: string, values: readonly unknown[] = []) =>
    Promise.all(sides.map((side) => databases.on(side, "catalog").query(sql, [...values])));
  const ask = async (name: string, query: string, status = 200, relayed = false) => {
    // The members and their order too: a list is told as it is kept.
    const answers = await compare.same(name, status, at(`${path}?${query}`, admin), {
      relayed,
      told: ({ text }) => text,
    });
    return answers.native;
  };
  const says = async (name: string, query: string, expected: Readonly<Record<string, unknown>>) => {
    const told = (await ask(name, query)).json<{ cache: Record<string, unknown> }>().cache;
    for (const [member, value] of Object.entries(expected))
      compare.note(name, told[member] === value ? null : `${member} is ${String(told[member])}`);
  };
  return { having, keep, both, ask, says };
}

/** Runs where a request that leaves this machine fails, and is told. */
const alone = (run: (bench: Bench) => Promise<void>) => async (bench: Bench) => {
  const { fetch } = globalThis;
  const far: string[] = [];
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (near.has(url.hostname)) return fetch(input, init);
    far.push(url.hostname);
    return Promise.reject(new Error("nothing here may ask a provider"));
  };
  try {
    await bench.admit();
    await run(bench);
    bench.compare.note("providers", far.length === 0 ? null : `were asked: ${far.join()}`);
  } finally {
    globalThis.fetch = fetch;
    for (const side of sides) await bench.databases.on(side, "catalog").query(`DELETE FROM ${lists}`);
    await bench.admit();
  }
};

/** What a kept list has, by every name it can be asked by, one page after another. */
export const listed = alone(async (bench) => {
  const { having, keep, ask, says } = await kept(bench);
  const tcgdex = having("tcgdex", "expansions");
  await keep(tcgdex, "expansions", fresh, { parent: "sv" });
  const sets = "provider=tcgdex&kind=expansions&seriesId=sv";
  await everyCaller(bench, "catalog.view", [["GET", `${path}?${sets}`, 200]]);
  await says("a list that is kept", sets, { status: "fresh", source: "cache", degraded: false, cacheOnly: false });
  for (const query of [
    "kind=expansions&parentValue=sv",
    "queryKind=+Expansions+&kind=series&parentValue=+sv+&seriesId=other",
    "providerKey=+TCGdex&provider=scrydex&kind=expansions&series=sv&language=&languageCode=en",
    `${sets}&profileKey=${tcgdex.profile_key.toUpperCase()}&unitKey=${tcgdex.ingestion_unit_key.toUpperCase()}`,
    `${sets}&profileKey=&ingestionUnitKey=`,
    `${sets}&forceRefresh=TRUE&cacheOnly=1`,
    `${sets}&cacheOnly=true`,
    `${sets}&limit=2`,
    `${sets}&limit=2&cursor=offset:2`,
    `${sets}&limit=2&cursor=+offset:4+`,
    `${sets}&limit=2&cursor=offset:5`,
    `${sets}&limit=5`,
    `${sets}&cursor=offset:-1`,
    `${sets}&cursor=2`,
    `${sets}&cursor=`,
    `${sets}&limit=0`,
    `${sets}&limit=2.5`,
    `${sets}&limit=3e0`,
    `${sets}&limit=0x3`,
    `${sets}&limit=1000`,
    `${sets}&limit=many`,
    "%6bind=expansions&seriesId=sv&seriesId=other",
  ])
    await ask(query, query);

  // Another language, another parent and another version are other lists.
  const parent = ` A "set" é \u{1F600}`;
  await keep(tcgdex, "expansions", fresh, { language: "ja", parent: parent.trim(), items: [option("another")] });
  await ask("another list", `kind=expansions&language=+JA&parentValue=${encodeURIComponent(parent)}`);
  await keep(tcgdex, "languages", fresh, { items: [] });
  await ask("a list of nothing", "kind=languages");
  await ask("a language of blanks", `${sets}&language=%20&cacheOnly=true`);
  await ask("another version", `${sets}&profileKey=other&cacheOnly=true`, 503);
  const lorcana = having("scrydex", "sets", "lorcana");
  await keep(lorcana, "sets", fresh, { items: [option("one", { aliases: ["two"], imageUrl: "x" })] });
  await ask("one of several units", `provider=scrydex&kind=sets&unitKey=${lorcana.ingestion_unit_key}`);
  await ask("several units", "provider=scrydex&kind=sets", 500, true);
  const many = Array.from({ length: 230 }, (_, n) => option(`many-${n}`));
  await keep(tcgdex, "series", fresh, { items: many });
  await ask("as many as are told", "kind=series&limit=999");
  await ask("the usual number", "kind=series");
});

/** What is told where nobody may be asked. */
export const olderLists = alone(async (bench) => {
  const { having, keep, ask, says } = await kept(bench);
  const tcgdex = having("tcgdex", "expansions");
  const sets = "kind=expansions&seriesId=sv&cacheOnly=true";
  const stale = { status: "stale", source: "cache", degraded: true, cacheOnly: true };
  await ask("no list", sets, 503);
  await ask("no such list", "provider=nobody&kind=sets&cacheOnly=true", 503);
  await ask("no kind", "cacheOnly=true", 503);
  await keep(tcgdex, "expansions", older, { parent: "sv" });
  await says("an older list", sets, stale);
  await says("an older list, a page of it", `${sets}&limit=2&cursor=offset:2`, stale);
  await keep(tcgdex, "expansions", fresh, { parent: "sv" });
  await says("one that is wanted anew", `${sets}&forceRefresh=true`, { ...stale, forceRefresh: true });
  await keep(tcgdex, "expansions", gone, { parent: "sv" });
  await ask("one that is too old", sets, 503);
  const { label: _, ...unnamed } = option("unnamed");
  for (const [name, items] of [
    ["no list at all", { items: several }],
    ["a text", JSON.stringify(several)],
    ["nothing", null],
    ["an option without a label", [...several, unnamed]],
    ["an option with a number for a name", [option("a", { value: 1 })]],
    ["an option with a list for its facts", [option("a", { metadata: [] })]],
    ["an option with a text for its other names", [option("a", { aliases: "b" })]],
    ["an option that is nothing", [null]],
  ] as const) {
    await keep(tcgdex, "expansions", fresh, { parent: "sv", items });
    await ask(name, sets, 503);
  }
});

/** What only a provider can tell, and what a setting stops. */
export const leftToTypeScript = alone(async (bench) => {
  const { having, keep, both, ask, says } = await kept(bench);
  const { compare, at } = bench;
  // The list of the providers themselves needs none of them.
  await ask("providers, made now", "kind=providers", 200, true);
  await says("providers, kept", "kind=providers", { status: "fresh", source: "cache" });
  await ask("providers, asked of one of them", "provider=scrydex&kind=provider&cacheOnly=true", 503);
  await ask("providers, made anew", "kind=providers&forceRefresh=true", 200, true);

  // Without a key for Scrydex nobody can be asked for its lists either.
  const lorcana = having("scrydex", "sets", "lorcana");
  const sets = `provider=scrydex&kind=sets&unitKey=${lorcana.ingestion_unit_key}`;
  await ask("no parent", `provider=scrydex&kind=cards&unitKey=${lorcana.ingestion_unit_key}`, 400, true);
  await ask("a list that cannot be made", sets, 500, true);
  await ask("a provider without lists", "provider=tcgplayer&kind=set-names&parentValue=1", 500, true);
  await ask("a provider that nobody knows", "provider=nobody&kind=sets", 500, true);
  await keep(lorcana, "sets", older);
  await ask("an older list where nobody could be asked", sets, 200, true);
  await keep(lorcana, "sets", fresh);
  await ask("a list that is wanted anew", `${sets}&forceRefresh=true`, 200, true);
  for (const [name, settings, status] of [
    ["stopped", { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "disabled" }, 403],
    ["kept lists alone", { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "cache-only" }, 200],
    ["a provider that is stopped", { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED: "scrydex" }, 403],
    [
      "a unit that is stopped",
      { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_DISABLED: lorcana.ingestion_unit_key },
      403,
    ],
  ] as const) {
    const before = Object.keys(settings).map((key) => [key, process.env[key]] as const);
    try {
      Object.assign(process.env, settings);
      await bench.admit();
    } finally {
      for (const [key, value] of before)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    await bench.restart(settings);
    await ask(name, sets, status, true);
  }
  await bench.admit();
  await bench.restart({ CATALOG_INTEGRATION_WORKER_MODE: "sometimes" });
  await ask("a setting that means nothing", sets, 200, true);
  await bench.admit();

  // The unit of such a version is worked out from its profile, which this host leaves alone.
  const identity = [lorcana.profile_key, lorcana.profile_version];
  const where = `WHERE provider_key = 'scrydex' AND profile_key = $1 AND profile_version = $2`;
  const { rows } = await bench.databases.on("typescript", "catalog").query<{
    contract: string;
  }>(`SELECT executable_mapping_contract_json::text AS contract FROM ${versions} ${where}`, identity);
  await both(
    `UPDATE ${versions} SET ingestion_unit_key = '',
        executable_mapping_contract_json = executable_mapping_contract_json - 'ingestionUnitIdentity' ${where}`,
    identity,
  );
  await compare.same("a version without a unit", 200, at(`${path}?kind=providers`, admin), { relayed: true });
  await both(`UPDATE ${versions} SET ingestion_unit_key = $3, executable_mapping_contract_json = $4::jsonb ${where}`, [
    ...identity,
    lorcana.ingestion_unit_key,
    rows[0]!.contract,
  ]);
  await ask("the version as it was", sets);
});
