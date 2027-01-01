import { everyCaller, type Bench } from "./bench";
import { counts } from "./catalog-batch-confirms";
import { store, working } from "./catalog-daily";
import { alone } from "./catalog-daily-lists";
import { admin } from "./catalog-overview";
import { never, once, sameHost, well } from "./catalog-readiness";
import { surfaces } from "./catalog-workbench";
import type { Scrydex } from "./scrydex";

const daily = "/catalog/integrations";
const versions = "catalog_provider_integration_profile_versions";
const place = (location: string) => `${surfaces}/daily/import-preview?location=${encodeURIComponent(location)}`;

type Unit = Readonly<{ provider_key: string; unit: string }>;
type Told = Readonly<{
  status: string;
  preview?: Readonly<{ targets: readonly Readonly<{ usageEstimate: Readonly<Record<string, unknown>> | null }>[] }>;
}> | null;
/** What is expected of an answer: a preview, that it came too late, or that there is none. */
type Is = "ready" | "unavailable" | "none";

const chosen = ({ provider_key, unit }: Unit, more: Readonly<Record<string, string>>) =>
  `${daily}?${new URLSearchParams({ providerKey: provider_key, unitKey: unit, languageCode: "en", ...more })}`;

const previewing = async (bench: Bench, scrydex: Scrydex) => {
  const it = working(bench, scrydex);
  const { compare, at, databases } = bench;
  scrydex.answer(well);
  await it.start();
  await store(bench, it);
  const { rows } = await databases
    .on("typescript", "catalog")
    .query<Unit>(
      `SELECT DISTINCT provider_key, ingestion_unit_key AS unit FROM ${versions} WHERE active ORDER BY 1, 2`,
    );
  const of = (provider: string) => {
    const own = rows.filter(({ provider_key }) => provider_key === provider);
    compare.note(provider, own.length > 0 ? null : "has no unit in force");
    return own;
  };
  const ask = async (name: string, location: string, is?: Is, relayed = false) => {
    const { native } = await compare.same(name, 200, at(place(location), admin), { relayed, told: sameHost });
    const told = native.status === 200 ? native.json<Told>() : null;
    const own = told?.status ?? "none";
    compare.note(name, is === undefined || own === is ? null : `is ${own}, not ${is}`);
    return told;
  };
  return { ...it, of, rows, ask };
};

/** A set of each provider that costs nothing, and what there is no preview of. */
export const dailyImports = alone(async (bench, scrydex) => {
  const it = await previewing(bench, scrydex);
  const { start, asks, ask, of, rows, without } = it;
  const { compare, at } = bench;
  await everyCaller(bench, "catalog.view", [["GET", place(daily), 200]], sameHost);
  asks("every caller", once);
  await compare.same("no location", 400, at(`${surfaces}/daily/import-preview`, admin));
  await compare.same("a location elsewhere", 400, at(place("/elsewhere"), admin));
  await compare.same("a record that is gone", 404, at(place("/catalog/scopes/csr_nothing"), admin));
  const [tcgdex] = of("tcgdex");
  const base = { expansionId: "base1", expansionName: "Base Set", seriesId: "base" };
  // The set that the page chooses by itself.
  for (const location of [
    daily,
    `${daily}?providerKey=tcgdex`,
    `${daily}?providerKey=tcgdex&importScope=en:base:base1`,
  ])
    await ask(`what the page chooses at ${location}`, location, "ready");
  for (const location of [
    `${daily}?providerKey=nobody&unitKey=nobody:x:y:z&importScope=en:base1`,
    chosen({ provider_key: "tcgdex", unit: "tcgdex:none:of:these" }, base),
    chosen({ provider_key: "scryfall", unit: tcgdex!.unit }, base),
    `${daily}?${new URLSearchParams({ providerKey: "tcgdex", unitKey: tcgdex!.unit })}`,
  ])
    await ask(`nothing to import at ${location}`, location, "none");

  // Each provider writes a set in its own way, and refuses what is no set of its.
  const sets: readonly Readonly<Record<string, string>>[] = [
    base,
    { expansionId: "base1" },
    { expansionId: " Blb ", expansionName: "Bloomburrow: The *Other* Set!" },
    { expansionName: "Legend of Blue Eyes" },
    { expansionId: "9", expansionName: "Fabled" },
    { expansionId: "0b1c2d3e-0000-4000-8000-0123456789ab", languageCode: "ja" },
  ];
  const free = rows.filter(({ provider_key }) => !["scrydex", "tcgplayer", "tcgdex"].includes(provider_key));
  for (const provider of new Set(free.map(({ provider_key }) => provider_key))) {
    let ready = 0;
    for (const unit of of(provider))
      for (const set of sets)
        if ((await ask(`${unit.unit} of ${JSON.stringify(set)}`, chosen(unit, set)))?.status === "ready") ready += 1;
    compare.note(provider, ready > 0 ? null : "has no preview of any set");
  }
  await ask("a set of TCGdex", chosen(tcgdex!, base), "ready");
  await ask("it, in another language", chosen(tcgdex!, { ...base, languageCode: "ja" }), "ready");
  await ask("it, by its short address", chosen(tcgdex!, { importScope: "en:base:base1" }), "ready");
  await ask("it, in a version", chosen(tcgdex!, { ...base, profileVersion: "none" }));
  await ask("it, on the page of a record", `/catalog/scopes/csr_daily_set${chosen(tcgdex!, base).slice(daily.length)}`);
  await ask("one that a filter names", chosen(tcgdex!, { ...base, "filter.setId": "base2" }));
  await ask("one whose filter has another language", chosen(tcgdex!, { ...base, "filter.language": "ja" }), "none");
  for (const unit of of("tcgplayer"))
    await ask(`a set of ${unit.unit}`, chosen(unit, { ...base, productLineId: "3" }), "none");

  asks("the previews", never);
  // What only a list of the provider can tell, and one product. Nobody can be asked here.
  const scryfall = free.find(({ provider_key }) => provider_key === "scryfall");
  await ask("a series of TCGdex", chosen(tcgdex!, { seriesId: "base" }), "none", true);
  const product = { expansionId: "blb", expansionName: "Bloomburrow", productId: "p-1" };
  await ask("one product", chosen(scryfall!, product), undefined, true);
  await ask("one product of no set", chosen(scryfall!, { productId: "p-1" }), "none");
  await ask("one product of another language", chosen(scryfall!, { ...product, "filter.language": "ja" }), "none");

  await without(versions, () => ask("without the versions", chosen(tcgdex!, base), "none"));
  await without("catalog_source_observation_integration_durable_jobs", () =>
    ask("without the jobs", chosen(tcgdex!, base), "ready"),
  );
  for (const [name, settings] of [
    ["a provider that is stopped", { CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "tcgdex" }],
    ["a unit that may not import", { CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED: tcgdex!.unit }],
    ["no imports at all", { CATALOG_INTEGRATION_IMPORTS_DISABLED: "true" }],
  ] as const) {
    await start(settings);
    await ask(name, chosen(tcgdex!, base), "none");
  }
});

/** A set of Scrydex: what Catalog counted of it, and what is said of the account. */
export const dailyPaidImports = alone(async (bench, scrydex) => {
  const it = await previewing(bench, scrydex);
  const { asks, ask, of, rows } = it;
  const { compare } = bench;
  const own = of("scrydex");
  const set = { expansionId: "OP01", expansionName: "Romance Dawn" };
  await ask("what the page chooses", daily, "ready");
  asks("what the page chooses", once);
  const all = async (name: string, is: Is = "ready") => {
    const told = [];
    for (const unit of own) told.push(await ask(`${name}: ${unit.unit}`, chosen(unit, set), is));
    // Each asks how the account stands.
    asks(name, { typescript: own.length, native: own.length });
    return told.filter((one) => one?.preview?.targets[0]?.usageEstimate?.["countSource"]).length;
  };
  compare.note("nobody counted", (await all("a set that nobody counted")) === 0 ? null : "but one has a count");
  const { count } = await counts(bench, it, rows);
  await count(300);
  compare.note("it was counted", (await all("a set that was counted")) > 0 ? null : "but none has its count");
  for (const unit of own) {
    await ask(`another set of ${unit.unit}`, chosen(unit, { expansionName: " A Set: of none " }));
    await ask(`it in Japanese, of ${unit.unit}`, chosen(unit, { ...set, languageCode: "ja" }));
  }
  asks("other sets", { typescript: 2 * own.length, native: 2 * own.length });
  scrydex.answer({ status: 500, text: "{}" });
  await all("while the account cannot be read");
  scrydex.answer({ ...well, after: 4_000 });
  await ask("while Scrydex is slow", chosen(own[0]!, set), "unavailable");
  asks("while Scrydex is slow", once);
});
