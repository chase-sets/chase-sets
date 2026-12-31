import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CatalogIntegrationControlPlaneOverview, SourceObservationIntegrationOptionResponse } from "./contracts";
import {
  nativeWorkbenchFile,
  once,
  readNativeWorkbenchOptionsCase,
  type NativeWorkbenchSources,
} from "./primary-workbench-native-cases-test-support";
import {
  controlPlaneOverview,
  profileReview,
  sourceObservationScope,
  tcgplayerSourceOptionKinds,
} from "./primary-workbench-test-fixtures";

// The native host tells what is on a provider's lists with what this writes, and its tests hold it to these cases.
const now = "2027-01-06T07:08:09.010Z";

beforeEach(() => void vi.useFakeTimers({ now: new Date(now), toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

type Option = SourceObservationIntegrationOptionResponse["items"][number];
const loosely = <T>(value: unknown) => value as T;
const plain = controlPlaneOverview();
const [unit] = plain.readiness.units;

const kind = (queryKind: string, scope: string, parentScope: string | null = null, own: object = {}) => ({
  queryKind,
  queryKeySynonyms: [],
  displayName: queryKind,
  scope,
  parentScope,
  parentRequired: false,
  parentValueKind: null,
  parentDiagnosticText: null,
  ...own,
});
const required = { parentRequired: true };
const tcgdex = profileReview(
  loosely({
    active: true,
    lifecycle: "active",
    languageOptions: ["en", "ja"],
    sourceOptionKinds: [
      kind("languages", "language"),
      kind("series", "series", "language"),
      kind("expansions", "expansion", "series"),
      kind("cards", "product/card", "expansion", required),
      kind("graders", "grader"),
    ],
  }),
);
const tcgplayer = profileReview(
  loosely({
    providerKey: "tcgplayer",
    profileKey: "tcgplayer-pokemon",
    ingestionUnitKey: "tcgplayer:pokemon:card:import",
    active: true,
    lifecycle: "active",
    sourceOptionKinds: [
      ...tcgplayerSourceOptionKinds(),
      kind("products", "product", "set-name", required),
      kind("cards", "product/card", "set-name", required),
    ],
  }),
);
const scopes = [
  sourceObservationScope(),
  sourceObservationScope({ expansion_id: "base2", expansion_name: "Jungle", series_id: "", series_name: "Base" }),
  sourceObservationScope({ expansion_id: "", expansion_name: " Fossil " }),
  sourceObservationScope({ expansion_id: "base2", expansion_name: "Jungle again", series_id: "", series_name: "Base" }),
  sourceObservationScope({ expansion_id: "", expansion_name: "" }),
  ...Array.from({ length: 26 }, (_, index) =>
    sourceObservationScope({ language_code: "ja", expansion_id: `sv${index}`, expansion_name: "", series_id: "SV" }),
  ),
  sourceObservationScope({
    provider_key: "tcgplayer",
    expansion_id: "604",
    expansion_name: "Base Set",
    series_id: "",
    series_name: "",
  }),
];

const option = (queryKind: string, value: string, label: string, own: object = {}): Option =>
  loosely({
    providerKey: "tcgdex",
    queryKind,
    value,
    label,
    description: null,
    parentValue: null,
    imageUrl: null,
    aliases: [],
    metadata: { hidden: "not told" },
    ...own,
  });
const alias = (aliasText: string, own: object = {}) => ({
  aliasText,
  aliasLanguageCode: "en",
  aliasType: "set-equivalent",
  confidence: "high",
  reviewStatus: "pending",
  sourceCategory: "provider-same-id-localized-endpoint",
  evidence: {},
  ...own,
});
const languages = [
  option("languages", "en", "EN"),
  option("languages", "ja", "\u65e5\u672c\u8a9e"),
  option("languages", "pt_BR", "pt-br"),
  option("", "xx", ""),
];
const series = [
  option("series", "base", "Base", { imageUrl: "https://images.example/base.png", description: "The first" }),
  option("series", "SV", "\u30b9\u30ab", { aliases: [alias("Scarlet & Violet")] }),
  option("series", "a", " A ", {
    aliases: [alias("Pending"), alias("Accepted", { reviewStatus: " Accepted ", confidence: "candidate" })],
  }),
  option("series", "b", "B", {
    aliases: [alias("Guess", { confidence: "candidate" }), alias("Hand", { confidence: "manual" })],
  }),
  option("series", "c", "Same", { aliases: [alias(" same ")] }),
  option("series", "d", "D", { aliases: [alias(" "), alias("Deutsch", { aliasLanguageCode: "de" })] }),
  option("language", "fr", "fr", { aliases: undefined }),
];
const expansions = [
  option("expansions", "base1", "Base Set", { parentValue: "BASE" }),
  option("expansions", "base2", "Jungle", { parentValue: "base " }),
  option("expansions", "sv1", "ex", { parentValue: "SV" }),
  option("expansions", "free", "Free"),
];
const setNames = [
  option("set-names", "Base Set", "Base Set", { providerKey: "tcgplayer", parentValue: "3" }),
  option("set-names", "Jungle", "Jungle", { providerKey: "tcgplayer", parentValue: "1" }),
  option("set-names", "604", "Base", { providerKey: "tcgplayer" }),
];
const full = {
  languages: { items: languages },
  series: { items: series },
  expansions: { items: expansions },
  cards: { items: [option("cards", "base1-4", "Charizard")] },
  "product-lines": { items: [option("product-lines", "3", "Pokemon"), option("product-lines", "1", "Magic")] },
  "set-names": { items: setNames },
  products: { items: [option("products", "77", "Box")] },
};
const old = Object.fromEntries(Object.entries(full).map(([name, { items }]) => [name, { items, isOld: true }]));

const stop = (own: object) => ({
  controlId: "c",
  controlKey: "c",
  status: "blocked",
  severity: "error",
  defaultState: "disabled",
  metricKey: "catalog.stop",
  message: "Stopped",
  providerKeys: ["tcgdex"],
  unitKeys: [unit!.unitKey],
  capabilities: [],
  ...own,
});
const stopped = (own: object) =>
  loosely<CatalogIntegrationControlPlaneOverview>({
    ...plain,
    readiness: {
      ...plain.readiness,
      rolloutControls: { ...plain.readiness.rolloutControls, controls: [stop(own)] },
    },
  });
const source = (
  lists: NonNullable<NativeWorkbenchSources["lists"]>,
  own: Partial<NativeWorkbenchSources> = {},
): NativeWorkbenchSources => ({
  scopes,
  profiles: [tcgdex, tcgplayer],
  overview: plain,
  canManage: true,
  model: null,
  impacts: {},
  lists,
  ...own,
});
const own: Readonly<Record<string, NativeWorkbenchSources>> = {
  full: source(full),
  old: source(old),
  mixed: source({ ...full, series: old.series!, expansions: null }),
  nothing: source({}),
  oldAndEmpty: source(Object.fromEntries(Object.keys(full).map((name) => [name, { items: [], isOld: true }]))),
  empty: source(Object.fromEntries(Object.keys(full).map((name) => [name, { items: [] }]))),
  unread: source(Object.fromEntries(Object.keys(full).map((name) => [name, null])), { scopes: [] }),
  long: source({ ...full, series: { items: 26 }, expansions: { items: 225 } }),
  atMost: source({ ...full, series: { items: 20_025 } }, { scopes: [] }),
  tooLong: source({ ...full, series: { items: 20_026 }, expansions: { items: 20_026 } }),
  viewed: source(full, { canManage: false }),
  stopped: source(full, { overview: stopped({}) }),
  killed: source(full, { overview: stopped({ defaultState: "quarantined" }) }),
  unknown: source(full, { scopes: null, overview: null }),
  profileless: source(full, { profiles: null }),
  scopeless: source(full, { scopes: [] }),
};

const base = "/catalog/integrations";
const tcgdexOf = (query = "") => `${base}?providerKey=tcgdex${query}`;
const whole = tcgdexOf(
  `&unitKey=${unit!.unitKey}&languageCode=en&seriesId=base&expansionId=base1&profileVersion=2026.06.04`,
);
const tcgplayerOf = (query = "") => `${base}?providerKey=tcgplayer&unitKey=${tcgplayer.ingestionUnitKey}${query}`;
const line = "&languageCode=en&productLineId=3";
const usual = [base, whole, tcgdexOf(), tcgplayerOf(`${line}&expansionName=Base%20Set`)];
const action = (name: string, queryKind = "") =>
  `&sourceOptionAction=${name}${queryKind && `&sourceOptionQueryKind=${queryKind}`}`;
const asked: readonly (readonly [string, readonly string[]])[] = [
  [
    "full",
    [
      ...usual,
      tcgdexOf("&languageCode=ja"),
      tcgdexOf("&languageCode=ja&seriesId=SV"),
      tcgdexOf("&languageCode=en&expansionId=base2&expansionName=Jungle%20of%20old"),
      tcgdexOf("&languageCode=en&expansionId=gone"),
      tcgdexOf("&languageCode=en&expansionName=Fossil"),
      tcgdexOf("&importScope=en:3:base:base1"),
      tcgplayerOf(),
      tcgplayerOf(line),
      tcgplayerOf(`${line}&expansionId=604`),
      tcgplayerOf(`${line}&expansionId=604&expansionName=Base%20Set`),
      tcgplayerOf(`${line}&productId=77`),
      tcgplayerOf("&languageCode=en&expansionName=Jungle"),
      `${base}?providerKey=nobody`,
      `${whole}${action("reload")}`,
      `${whole}${action("reload", "series")}`,
      `${whole}${action("reload", "%20series%20")}`,
      `${whole}${action("reload", "nothing")}`,
      `${whole}${action("force-refresh")}`,
      `${whole}${action("force-refresh", "series")}`,
      `${whole}${action("force-refresh", "cards")}`,
      `${whole}${action("force-refresh", "nothing")}`,
      `${whole}${action("force-refresh-all")}`,
      `${whole}${action("force-refresh-all", "series")}`,
      `${whole}${action("else", "series")}`,
      `${tcgplayerOf(line)}${action("force-refresh", "products")}`,
      "/catalog/scopes/scope_1?providerKey=tcgdex&languageCode=en&expansionId=base1",
    ],
  ],
  ["old", usual],
  ["mixed", [...usual, tcgdexOf("&languageCode=en&expansionId=base2")]],
  ["nothing", [...usual, tcgdexOf("&languageCode=ja&seriesId=SV")]],
  ["oldAndEmpty", usual],
  ["empty", usual],
  ["unread", usual],
  ["long", [whole]],
  ["atMost", [`${whole}${action("reload", "cards")}`]],
  ["tooLong", [whole]],
  ...["viewed", "stopped", "killed", "unknown", "profileless", "scopeless"].map((name) => [name, usual] as const),
];

it("keeps what the lists of the daily page tell for the native host", async () => {
  const lines = Object.entries(own).map(([name, of]) => `${JSON.stringify(name)}: ${JSON.stringify(of)}`);
  await expect(`{\n${lines.join(",\n")}\n}\n`).toMatchFileSnapshot(nativeWorkbenchFile("cases/options-sources.json"));
  const told: string[] = [];
  const known = new Map<string, number>();
  for (const [name, locations] of asked) {
    for (const location of locations) {
      const made = await readNativeWorkbenchOptionsCase(location, own[name]!);
      told.push(`${JSON.stringify({ stored: name, location, asks: made.asks, told: once(made.told, known) })}\n`);
    }
  }
  await expect(told.join("")).toMatchFileSnapshot(nativeWorkbenchFile("cases/options.ndjson"));
}, 60_000);
