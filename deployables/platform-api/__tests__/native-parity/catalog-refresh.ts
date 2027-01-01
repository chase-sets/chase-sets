import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { atOnce, everyCaller, type Bench } from "./bench";
import { providers, staging, well, withScrydex } from "./catalog-readiness";
import { sides } from "./databases";
import { publicHost } from "./hosts";
import { startFreeProviders, type Reply, type StandIn } from "./scrydex";

type Answered = Readonly<{ status: string; observationCount: number; newObservationCount: number }>;
/** What a provider answers, by the address it stands at. */
type World = Readonly<Record<string, Readonly<{ status?: number; body?: string }>>>;

const all = "/provider-scope-discovery/refresh-schedule";
const admin = "platform admin";
const schedules = "catalog_provider_refresh_schedule";
const versions = "catalog_provider_integration_profile_versions";

/** Where each provider keeps the list it is asked for first. */
export const lists = {
  lorcanajson: "https://lorcanajson.org/files/current/en/allCards.json",
  lorcast: "https://api.lorcast.com/v0/sets",
  mtgjson: "https://mtgjson.com/api/v5/SetList.json",
  scryfall: "https://api.scryfall.com/sets",
  tcgdex: "https://api.tcgdex.net/v2/en/series",
  ygojson: "https://raw.githubusercontent.com/iconmaster5326/YGOJSON/refs/heads/v1/aggregate/sets.json",
  ygoprodeck: "https://db.ygoprodeck.com/api/v7/cardsets.php",
} as const;
type Provider = keyof typeof lists;
/** Their sets are a part of one large file, for which the native host has no room. */
const large: readonly Provider[] = ["lorcanajson", "mtgjson", "ygojson"];
const everyone = (Object.keys(lists) as Provider[]).filter((provider) => !large.includes(provider));

/** What is left of a run. Of a time that lies ahead, how far it does. */
export const tables = {
  schedules: `SELECT (to_jsonb(one) - 'next_run_at')::text || (next_run_at - last_run_started_at)::text AS row
    FROM ${schedules} one WHERE last_run_started_at IS NOT NULL ORDER BY provider_key`,
  observations: `SELECT to_jsonb(one)::text AS row FROM catalog_provider_scope_observations one
    ORDER BY provider_key, unit_key, scope_kind, language_code, external_id COLLATE "C"`,
  options: `SELECT (to_jsonb(one) - ARRAY['expires_at', 'stale_until'])::text || (expires_at - fetched_at)::text
      || (stale_until - fetched_at)::text AS row
    FROM catalog_provider_option_query_cache one ORDER BY cache_key`,
  proposals: "SELECT to_jsonb(one)::text AS row FROM catalog_scope_record_proposals one ORDER BY proposal_id",
  events: `SELECT (to_jsonb(one) - 'global_position')::text AS row FROM event_store_events one ORDER BY global_position`,
} as const;

const refreshing = (bench: Bench, scrydex: StandIn, free: StandIn) => {
  const { compare, databases, at } = bench;
  const it = providers(bench, scrydex);
  const own = { NATIVE_CATALOG_PROVIDERS_BASE_URL: free.address };
  const start = async (settings: Readonly<Record<string, string>> = {}) => {
    scrydex.answer(well);
    await it.start({ ...own, ...settings });
  };
  const says = (world: World) =>
    free.answer((path): Reply => {
      const reply = world[`https://${path}`] ?? { status: 404, body: "Not Found" };
      return { status: reply.status ?? 200, text: reply.body ?? "", after: 20 };
    });
  const run = (named: string, body?: unknown) => at(`${all}/${named}/run`, admin, { method: "POST", body });
  /** The TypeScript API asks for a list once for each unit that wants it, and alone where the host sends a request on. */
  const asked = (name: string, isAsked = true, isRelayed = false) => {
    const [typescript, native] = sides.map((side) => [...new Set(free.asked(side).map((one) => one.path))].sort());
    const is = JSON.stringify(isRelayed && native!.length === 0 ? typescript : native);
    compare.note(`${name}, asked`, JSON.stringify(typescript) === is ? null : `${JSON.stringify(typescript)} is ${is}`);
    compare.note(`${name}, asked`, (isRelayed ? typescript : native)!.length > 0 === isAsked ? null : `is ${is}`);
  };
  const kept = async (name: string) => {
    for (const [table, sql] of Object.entries(tables))
      await compare.rows(`${table} ${name}`, (side) => databases.on(side, "catalog"), sql);
  };
  /** Both sides ask a provider, and tell and keep the same. `come` is the status a run ends with. */
  const refresh = async (
    name: string,
    come: "succeeded" | "failed" | "skipped-no-targets",
    named: string,
    { body, isAsked, isKept = true }: Readonly<{ body?: unknown; isAsked?: boolean; isKept?: boolean }> = {},
  ) => {
    const { native } = await compare.same(name, come === "failed" ? 502 : 200, run(named, body));
    asked(name, isAsked);
    if (isKept) await kept(name);
    const told = native.json<Answered>();
    compare.note(name, told.status === come ? null : `is ${native.text}`);
    return told;
  };
  return { ...it, own, start, says, run, asked, kept, refresh };
};
type Refreshing = ReturnType<typeof refreshing>;

/** The answers that the tests of the lane read, too. */
const listed = async () => {
  const fixture = new URL(
    "../../../../bounded-contexts/catalog/features/provider-scope-discovery/api/provider-scope-refresh-runner/tests/fixtures/options.json",
    import.meta.url,
  );
  return (JSON.parse(await readFile(fixture, "utf8")) as Readonly<{ answers: World }>).answers;
};

export const withProviders = (run: (bench: Bench, it: Refreshing, free: StandIn, world: World) => Promise<void>) =>
  withScrydex(async (bench, scrydex) => {
    const free = await startFreeProviders();
    try {
      const it = refreshing(bench, scrydex, free);
      const world = await listed();
      it.says(world);
      await it.start();
      await run(bench, it, free, world);
    } finally {
      await free.close();
    }
  });

/** Every provider that costs nothing, and who may have one asked. */
export const refreshed = withProviders(async (bench, { asked, kept, refresh, run, says }, free, world) => {
  const { compare } = bench;
  says({ ...world, [lists.scryfall]: { body: '{"data":[]}' } });
  await everyCaller(bench, "catalog.manage", [["POST", `${all}/scryfall/run`, 200]]);
  asked("every caller");
  await kept("after every caller");

  says(world);
  for (const provider of everyone) {
    const told = await refresh(`what ${provider} lists`, "succeeded", provider);
    compare.note(`what ${provider} lists`, told.newObservationCount > 0 ? null : "is nothing new");
  }
  for (const provider of large) await compare.same(`what ${provider} lists`, 200, run(provider), { relayed: true });
  await kept("after the large lists");
  for (const side of sides) free.asked(side);
  // The projections of the mappings are read before anything is proposed again.
  await bench.sync();
  const bodies: Readonly<Record<string, unknown>> = {
    "%20TCGdex%20": "{",
    LORCAST: { providerKey: "scryfall" },
    scryfall: "",
  };
  for (const [named, body] of Object.entries(bodies)) {
    const told = await refresh(`${named} again`, "succeeded", named, { body });
    compare.note(`${named} again`, told.newObservationCount === 0 ? null : "has something new");
  }
  const changed = world[lists.lorcast]!.body!.replace('"results":[', '"results":[{"id":"n","code":"N1","name":"New"},');
  says({ ...world, [lists.lorcast]: { body: changed } });
  const { newObservationCount } = await refresh("one that lists more", "succeeded", "lorcast");
  compare.note("one that lists more", newObservationCount > 0 ? null : "has nothing new");
  await bench.sync();
});

/** A provider that does not answer, may not be asked or has nothing to be asked for. */
export const unrefreshed = withProviders(async (bench, { both, kept, refresh, run, says, start }, free, world) => {
  const { compare, at } = bench;
  for (const status of [404, 429, 503]) {
    says({ [lists.ygoprodeck]: { status, body: "secret of a provider" } });
    await refresh(`a provider that answers ${status}`, "failed", "ygoprodeck");
  }
  free.answer({ text: "" });
  await refresh("a provider that hangs up", "failed", "scryfall");
  says(world);

  // Who pauses one asks a mount that this spec leaves with the TypeScript API.
  const relayed = { relayed: true };
  const paused = at(`${all}/ygoprodeck/pause`, admin, { method: "POST", body: {} });
  await compare.same("a provider that is paused", 200, paused, relayed);
  await refresh("a provider that is paused", "succeeded", "ygoprodeck");
  await compare.same(
    "a provider that goes on",
    200,
    at(`${all}/ygoprodeck/resume`, admin, { method: "POST" }),
    relayed,
  );

  await start({ CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED: "lorcast" });
  await refresh("a provider that is stopped", "failed", "lorcast", { isAsked: false });
  await refresh("a provider beside one that is stopped", "succeeded", "ygoprodeck");
  await start({ CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "cache-only" });
  await refresh("a provider whose stored list is used", "succeeded", "ygoprodeck", { isAsked: false });
  await both("DELETE FROM catalog_provider_option_query_cache WHERE provider_key = 'scryfall'");
  await refresh("a provider without a stored list", "failed", "scryfall", { isAsked: false });
  await start();

  await both(`UPDATE ${versions} SET active = false WHERE provider_key = 'scryfall'`);
  await refresh("a provider without a version in force", "skipped-no-targets", "scryfall", { isAsked: false });
  await both(`UPDATE ${versions} SET active = true WHERE provider_key = 'scryfall' AND lifecycle = 'active'`);
  await refresh("a provider with one again", "succeeded", "scryfall");

  // Each side has its own words for what it could not store.
  await both(`CREATE FUNCTION parity_refuses() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'refused by the parity spec'; END $$`);
  await both(`CREATE TRIGGER parity_refuses BEFORE INSERT ON catalog_provider_scope_observations
    FOR EACH ROW EXECUTE FUNCTION parity_refuses()`);
  try {
    const name = "a list that cannot be stored";
    await compare.alone(name, "typescript", run("scryfall"), "front", 502);
    const { text } = await compare.alone(name, "native", run("scryfall"), "front", 502);
    compare.note(name, text.includes("Catalog's database refused what the provider listed.") ? null : `is ${text}`);
  } finally {
    await both("DROP TRIGGER parity_refuses ON catalog_provider_scope_observations");
    await both("DROP FUNCTION parity_refuses()");
  }
  for (const side of sides) free.asked(side);
  await refresh("the same list once it can", "succeeded", "scryfall");

  // Nobody has a name or a stand-in for these, so nobody is asked.
  for (const named of ["nobody", "%20", "tcg%2Fdex"])
    await compare.same(`a provider called ${named}`, 200, run(named), { relayed: true });
  await kept("after providers that nobody knows");
  await bench.sync();
});

/** Many who ask for one provider, one who leaves, and a host with one connection. */
export const refreshedAtOnce = withProviders(async (bench, { own, refresh, run, says }, free, world) => {
  const { compare, databases } = bench;
  const native = databases.on("native", "catalog");
  await atOnce(
    bench,
    "one provider many times",
    [200],
    Array.from({ length: 4 }, () => run("tcgdex")),
  );
  await compare.alone("one provider on the other side", "typescript", run("tcgdex"), "front", 200);
  const { rows: twice } = await native.query(
    `SELECT stream_id FROM event_store_events WHERE event_type = 'catalog.provider-scope-mapping.proposed'
      AND payload->>'providerKey' = 'tcgdex' GROUP BY stream_id HAVING count(*) > 1`,
  );
  compare.note("one provider many times", twice.length === 0 ? null : `proposed ${twice.length} mappings twice`);
  for (const side of sides) free.asked(side);

  // It took the provider's turn, so it goes on when whoever asked has left.
  free.answer({ status: 200, text: world[lists.ygoprodeck]!.body!, after: 1_500 });
  const { rows: began } = await native.query<{ at: string }>("SELECT clock_timestamp()::text AS at");
  const { path, headers } = run("ygoprodeck");
  const left = httpRequest({
    host: "127.0.0.1",
    port: bench.native().port,
    agent: false,
    method: "POST",
    path,
    headers: { ...headers, host: publicHost, "content-length": 0 },
  });
  left.on("error", () => {});
  left.end();
  await new Promise((resolve) => setTimeout(resolve, 700));
  left.destroy();
  let status: string | null = null;
  for (let n = 0; n < 50 && status === null; n += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const { rows } = await native.query<{ status: string | null }>(
      `SELECT last_run_status AS status FROM ${schedules} WHERE provider_key = 'ygoprodeck'
        AND last_run_started_at > $1::timestamptz AND last_run_completed_at >= last_run_started_at`,
      [began[0]!.at],
    );
    status = rows[0]?.status ?? null;
  }
  compare.note("one who left", status === "succeeded" ? null : `left ${status}`);
  await compare.alone("one who stays", "typescript", run("ygoprodeck"), "front", 200);
  for (const side of sides) free.asked(side);

  // Nobody holds a connection while a provider is asked, nor a second one.
  says(world);
  await bench.restart({
    ...staging,
    ...own,
    DATABASE_POOL_MAX: "1",
    DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000",
  });
  // The sides were not asked as often as each other, so what they keep is not compared any more.
  for (const provider of ["scryfall", "ygoprodeck"])
    await refresh(`a host with one connection, ${provider}`, "succeeded", provider, { isKept: false });
  await bench.sync();
});
