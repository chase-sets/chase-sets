import { everyCaller, type Bench } from "./bench";
import { store, working } from "./catalog-daily";
import { fresh, gone, kept, older, option, type Times } from "./catalog-options";
import { admin } from "./catalog-overview";
import { never, once, sameHost, well, withScrydex } from "./catalog-readiness";
import { inForce, surfaces } from "./catalog-workbench";
import { sides } from "./databases";
import type { Scrydex } from "./scrydex";

const daily = "/catalog/integrations";
const lists = "catalog_provider_option_query_cache";
const near = new Set(["127.0.0.1", "localhost", "[::1]"]);
const place = (location: string) => `${surfaces}/daily/source-options?location=${encodeURIComponent(location)}`;

type Page = Readonly<{
  queryKind: string;
  state: string;
  items: readonly unknown[];
  cache: Readonly<{ diagnostics: readonly Readonly<{ code: string }>[] }>;
  request: Readonly<{ languageCode: string; parentValue: string | null }>;
}>;
type Told = Readonly<{ status: string; pages: readonly Page[] }>;

/** Runs where no provider can be reached, with a stand-in for Scrydex. `far` has who was tried. */
export const alone =
  (run: (bench: Bench, scrydex: Scrydex, far: string[]) => Promise<void>) => async (bench: Bench) => {
    const { fetch } = globalThis;
    const far: string[] = [];
    globalThis.fetch = (input, init) => {
      const { hostname } = new URL(input instanceof Request ? input.url : input);
      if (near.has(hostname)) return fetch(input, init);
      far.push(hostname);
      return Promise.reject(new Error("nothing here may ask a provider"));
    };
    try {
      await withScrydex((own, scrydex) => run(own, scrydex, far))(bench);
    } finally {
      globalThis.fetch = fetch;
      for (const side of sides) await bench.databases.on(side, "catalog").query(`DELETE FROM ${lists}`);
    }
  };

const listing = async (bench: Bench, scrydex: Scrydex) => {
  const it = working(bench, scrydex);
  const { compare, at } = bench;
  const { having, keep } = await kept(bench);
  /** The lists at a location, with the state of each that is expected, or of all of them. */
  const lists = async (name: string, location: string, expected?: string | Readonly<Record<string, string>>) => {
    const { native } = await compare.same(name, 200, at(place(location), admin), { told: sameHost });
    if (native.status !== 200) return [];
    const { pages } = native.json<Told>();
    for (const { queryKind, state } of pages) {
      const wanted = typeof expected === "string" ? expected : expected?.[queryKind];
      if (wanted) compare.note(name, state === wanted ? null : `${queryKind} is ${state}`);
    }
    if (typeof expected === "object")
      for (const kind of Object.keys(expected))
        compare.note(name, pages.some(({ queryKind }) => queryKind === kind) ? null : `has no ${kind}`);
    return pages;
  };
  /** Keeps a list for each page as it is asked for. */
  const fill = async (
    provider: string,
    pages: readonly Page[],
    times: Times,
    items: (page: Page) => unknown,
    unit?: string,
  ) => {
    const loaded = pages.filter(({ state }) => state !== "not-requested");
    compare.note(`the lists of ${provider}`, loaded.length > 0 ? null : "are none");
    for (const page of loaded)
      await keep(having(provider, page.queryKind, unit), page.queryKind, times, {
        language: page.request.languageCode.toLowerCase(),
        parent: page.request.parentValue ?? "",
        items: items(page),
      });
  };
  return { ...it, lists, fill, having, keep };
};

const english = (aliasText: string) => ({
  aliases: [{ aliasText, aliasLanguageCode: "en", confidence: "high", reviewStatus: "pending" }],
});
const several = ({ queryKind }: Page) => [
  option("en", { queryKind, label: "en" }),
  option("base", { queryKind, label: "Base", ...english("The base") }),
  option("base1", { queryKind, label: "\u30d9\u30fc\u30b9", parentValue: "Base ", ...english("Base Set") }),
  option("SV1a", { queryKind, parentValue: "SV", imageUrl: "https://images.example/a.png", description: "New" }),
];

/** The lists a scope is chosen from: kept ones, older ones and none. */
export const dailyLists = alone(async (bench, scrydex, far) => {
  const it = await listing(bench, scrydex);
  const { start, asks, lists, fill, having, keep } = it;
  const { compare, at } = bench;
  scrydex.answer(well);
  await start();
  await store(bench, it);
  await everyCaller(bench, "catalog.view", [["GET", place(daily), 200]], sameHost);
  asks("every caller", once);
  await compare.same("no location", 400, at(`${surfaces}/daily/source-options`, admin));
  await compare.same("a location elsewhere", 400, at(place("/elsewhere"), admin));
  await compare.same("a record that is gone", 404, at(place("/catalog/scopes/csr_nothing"), admin));

  const { ingestion_unit_key: unit } = await inForce(bench, "tcgdex");
  const of = `${daily}?providerKey=tcgdex&unitKey=${encodeURIComponent(unit)}`;
  const chosen = `${of}&languageCode=en&seriesId=base&expansionId=base1`;
  const places = [
    daily,
    `${daily}?providerKey=nobody`,
    of,
    chosen,
    `${of}&languageCode=ja&seriesId=SV`,
    "/catalog/scopes/csr_daily_set?providerKey=tcgdex",
  ];
  for (const location of places) await lists(`no lists at ${location}`, location);
  const pages = await lists("no lists for a set", chosen);
  await fill("tcgdex", pages, fresh, several);
  await lists("lists that are kept", chosen, "cached");
  await lists("the lists of the page's provider", of);
  await lists("one that is read again", `${chosen}&sourceOptionAction=reload&sourceOptionQueryKind=series`, {
    series: "cached",
    expansions: "unavailable",
  });
  await fill("tcgdex", pages, older, several);
  await lists("older lists", chosen, "stale");
  await fill("tcgdex", pages, older, () => []);
  await lists("older lists of nothing", chosen, "stale");
  await fill("tcgdex", pages, fresh, () => []);
  await lists("lists of nothing", chosen, "cached");
  await fill("tcgdex", pages, gone, several);
  await lists("lists that are too old", chosen, { languages: "unavailable", expansions: "stale" });
  await fill("tcgdex", pages, fresh, () => [{ value: "no option" }]);
  await lists("lists of something else", chosen, { languages: "unavailable", expansions: "stale" });

  // The TypeScript reads a long list in several pages.
  const many = (count: number) => (page: Page) =>
    Array.from({ length: count }, (_, n) => option(`many-${n}`, { queryKind: page.queryKind, metadata: {} }));
  await fill("tcgdex", pages, fresh, many(425));
  await lists("long lists", chosen, "cached");

  // Another provider, whose lists of cards say in their name what was asked for.
  const lorcana = having("scrydex", "sets", "lorcana").ingestion_unit_key;
  const cards = `${daily}?providerKey=scrydex&unitKey=${encodeURIComponent(lorcana)}&languageCode=en`;
  const sets = await lists("no lists of another provider", cards);
  await fill("scrydex", sets, fresh, several, "lorcana");
  await lists("the lists of another provider", cards);
  await lists("the lists of another provider's set", `${cards}&expansionId=base1`);

  for (const [name, table] of [
    ["the kept lists", "catalog_provider_option_query_cache"],
    ["the scopes", "catalog_source_observation_integration_scope_summaries"],
    ["the jobs", "catalog_source_observation_integration_durable_jobs"],
  ] as const)
    await it.without(table, () => lists(`without ${name}`, chosen));
  asks("the lists", never);
  // It gives up on one of more than 101. The host has no room for as many.
  const [one] = pages.filter(({ queryKind }) => queryKind === "series");
  await keep(having("tcgdex", "series"), "series", fresh, {
    language: one!.request.languageCode,
    parent: one!.request.parentValue ?? "",
    items: many(20_026)(one!),
  });
  const { native } = await compare.same("a list that is too long", 200, at(place(chosen), admin), {
    relayed: true,
    told: sameHost,
  });
  const long = native.json<Told>().pages.find(({ queryKind }) => queryKind === "series");
  const why = long?.cache.diagnostics[0]?.code;
  compare.note("a list that is too long", why?.endsWith("pagination_invalid") ? null : `is ${why}`);
  compare.note("providers", far.length === 0 ? null : `were asked: ${far.join()}`);
});

/** A list that is wanted anew, a stop, and an address with evidence. */
export const dailyListsLeft = alone(async (bench, scrydex) => {
  const it = await listing(bench, scrydex);
  const { compare, at } = bench;
  scrydex.answer(well);
  await it.start();
  await store(bench, it);
  const chosen = `${daily}?providerKey=tcgdex&languageCode=en&seriesId=base&expansionId=base1`;
  await it.fill("tcgdex", await it.lists("no lists yet", chosen), fresh, several);
  const left = (name: string, more: string) =>
    compare.same(name, 200, at(place(`${chosen}${more}`), admin), { relayed: true, told: sameHost });
  await left("one list anew", "&sourceOptionAction=force-refresh&sourceOptionQueryKind=expansions");
  await left("all of them anew", "&sourceOptionAction=force-refresh-all");
  await left("evidence", "&evidenceRef=scope%2Fcsr_daily_set");
  await it.start({ CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED: "tcgdex" });
  await left("a provider that is stopped", "");
});
