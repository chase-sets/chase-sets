import { everyCaller, type Bench } from "./bench";

const path = "/source-observations/integration-control-plane/rollout-evidence";
const card = "tcgdex:pokemon:single-card:source-observation-import";
const production = { DEPLOYMENT_ENVIRONMENT: "production" };
const reference = "SYNTHETIC-SIGNOFF-REFERENCE";
const signoff = (game: string) => `CATALOG_INTEGRATION_${game}_PRODUCTION_SIGNOFF_REFERENCE`;

/** One set of settings after another. Both sides read them when they start. */
const sets: readonly Readonly<Record<string, string>>[] = [
  {
    CATALOG_INTEGRATION_CONTROL_PLANE_MODE: " Read-Only ",
    CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: " Scryfall, tcgdex,,scryfall ",
    CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTER_UNITS: `${card}, nobody:knows , *`,
    CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "cache-only",
    CATALOG_INTEGRATION_ACTIVATION_MODE: "disabled",
    CATALOG_INTEGRATION_WORKER_MODE: "lane-limited",
  },
  {
    CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "rollback-ready",
    CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP: "ygojson",
    CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP_UNITS: card,
    CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "disabled",
    CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED: "all",
    CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_DISABLED: card,
    CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_CACHE_ONLY: "scrydex",
    CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_UNITS_CACHE_ONLY: "true",
    CATALOG_INTEGRATION_WORKER_MODE: "disabled",
  },
  {
    CATALOG_INTEGRATION_IMPORTS_DISABLED: "lorcast",
    CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED: card,
    CATALOG_INTEGRATION_PROMOTION_DISABLED: "none",
    CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED: "*",
    CATALOG_INTEGRATION_REAPPLY_DISABLED: "scrydex",
    CATALOG_INTEGRATION_REAPPLY_UNITS_DISABLED: "open",
    CATALOG_INTEGRATION_ACTIVATION_MODE: "test-profiles-only",
    [signoff("POKEMON")]: "nobody asks for it here",
  },
  production,
  {
    ...production,
    CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "open",
    CATALOG_INTEGRATION_PROMOTION_DISABLED: "false",
    CATALOG_INTEGRATION_ACTIVATION_MODE: "none",
    [signoff("MAGIC")]: reference,
    [signoff("ONE_PIECE")]: " None ",
    [signoff("POKEMON")]: reference,
    [signoff("YUGIOH")]: "false",
  },
];

/** What may run is told alike under every setting, and no signoff is. */
export async function shownToOperators(bench: Bench) {
  const { compare, at } = bench;
  await bench.admit();
  await everyCaller(bench, "catalog.view", [["GET", path, 200]]);
  for (const [n, settings] of sets.entries()) {
    const before = Object.keys(settings).map((name) => [name, process.env[name]] as const);
    try {
      Object.assign(process.env, settings);
      await bench.admit();
    } finally {
      for (const [name, value] of before)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    await bench.restart(settings);
    const { native } = await compare.same(`what may run ${n}`, 200, at(path, "platform admin"));
    const told = JSON.parse(native.text) as { controls: { status: string }[]; units: unknown[] };
    const stops = told.controls.filter(({ status }) => status === "blocked");
    compare.note(`stops ${n}`, stops.length > 1 && told.units.length > 10 ? null : `are ${stops.length}`);
    compare.note(`a signoff ${n}`, native.text.includes(reference) ? "is told" : null);
  }
  // The TypeScript API would not start with it, so the native host leaves it the answer.
  await bench.restart({ CATALOG_INTEGRATION_WORKER_MODE: "sometimes" });
  await compare.same("a setting that means nothing", 200, at(path, "platform admin"), { relayed: true });
  await bench.admit();
}
