import { createHash } from "node:crypto";
import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { item, words } from "./catalog-fixtures";
import { others, own } from "./catalog-observations";
import { cards } from "./catalog-profiles";
import { sides } from "./databases";

type Row = Readonly<Record<string, unknown>>;

const admin = "platform admin";
const all = "/source-observations";
const observed = "catalog_source_observations";
const imports = "catalog_source_observation_integration_durable_jobs";
const reviews = "catalog_source_observation_bulk_review_jobs";
const states = "catalog_scope_sync_state";
const after = (n: number) => new Date(Date.UTC(2025, 0, 2, 3, 4, 5, 678) + n * 60_000).toISOString();

const onBoth = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "catalog").query(sql, [...values]);
};
const addTo = async ({ databases }: Bench, table: string, rows: readonly Row[]) => {
  for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), table, row);
};

const reference = (providerKey: unknown, externalKey: unknown) => ({ providerKey, externalKey });
const observation = (version: string, name: string, n: number, more: Row = {}): Row => ({
  observation_id: `obs_impact_${name}`,
  provider_key: "tcgdex",
  external_key: `impact-${n}`,
  source_url: "https://provider.example/cards",
  language_code: "en",
  source_record_hash: `hash-${n}`,
  observed_at: after(n),
  source_profile_key: "cards",
  source_profile_version: version,
  source_mapping_fingerprint: "f",
  normalized: { kind: "card", name: `Card ${n}`, setId: "Impact1", seriesId: "impact", productLineId: "3" },
  source_payload: {},
  status: "promoted",
  updated_at: after(n),
  ...more,
});

const job = (name: string, n: number, kind: string, payload: Row, more: Row = {}): Row => ({
  job_id: `job_impact_${name}`,
  job_kind: kind,
  status: "queued",
  payload: { action: kind, ...payload },
  progress: { phase: "queued", completed: 0, total: 1, currentName: null },
  event_context: own,
  created_at: after(n),
  updated_at: after(n),
  ...more,
});
/** JSON in a text of JSON, as an older release stored it. */
const twice = (value: unknown) => JSON.stringify(JSON.stringify(value));

/** What reading a provider's records again, or a change of how they are read, would touch. */
export async function foreseen(bench: Bench) {
  const { compare, at } = bench;
  const card = await cards(bench, "tcgdex");
  const provider = `${all}/provider-profiles/tcgdex`;
  const chosen = new URLSearchParams({ profileKey: card.profile, ingestionUnitKey: card.unit }).toString();
  const impact = (query: string, version = card.version, of = provider) =>
    `${of}/${encodeURIComponent(version)}/lifecycle-impact${query}`;
  const [preview, reapply] = [`${all}/reapply/preview`, `${all}/reapply/impact`];
  const sends = (body: unknown) => ({ method: "POST", body });
  const same = (name: string, status: number, path: string, more = {}, door: "front" | "back" = "front") =>
    compare.same(`impact: ${name}`, status, at(path, admin, more), { door });
  const read = async (when: string) => {
    for (const operation of ["activation", "rollback", "deprecate", "retire"])
      await same(`${operation} ${when}`, 200, impact(`?operation=${operation}&${chosen}`));
    await same(`reading again ${when}`, 200, reapply, sends(again));
    await same(`a filter ${when}`, 200, preview, sends({ scope: { provider: "tcgdex", setId: "impact1" } }));
  };
  const again = { providerKey: " tcgdex ", profileVersion: card.version, scope: { setId: "impact1" } };

  // A version that has one unit is meant without naming it. One that several have has to be told apart.
  await onBoth(bench, `UPDATE ${reviews} SET status = 'completed', completed_at = now() WHERE completed_at IS NULL`);
  await read("of nothing");
  const { version } = card;
  await addTo(bench, observed, [
    observation(version, "full", 1, {
      promoted_catalog_item_id: item.kept,
      normalized: {
        kind: "card",
        name: words,
        setId: "impact1",
        externalCatalogItemReferences: [
          reference("a", "2"),
          reference("a", "1"),
          reference("", "3"),
          reference("a", ""),
        ],
        externalProductReferences: [reference("b", "1"), reference(null, "2"), { providerKey: "b" }, 7],
        skuReferences: [reference("c", 4), reference(true, { a: 1 })],
      },
    }),
    observation(version, "same_item", 2, { promoted_catalog_item_id: item.kept }),
    observation("another", "promoted_with", 3, { promotion_profile_version: version }),
    observation(version, "waiting", 4, { status: "observed", promotion_profile_version: version }),
    observation(version, "changed", 5, { status: "changed", language_code: "ja" }),
    observation(version, "another_provider", 6, { provider_key: "TCGdex", promoted_catalog_item_id: item.plain }),
  ]);
  await read("of a few");
  // More than are told, some of them as old as others.
  await addTo(
    bench,
    observed,
    Array.from({ length: 27 }, (_, n) =>
      observation(version, `many_${String(n).padStart(2, "0")}`, 10 + Math.floor(n / 3), {
        external_key: `impact-many-${n}`,
        promoted_catalog_item_id: `cat_impact_${n}`,
        normalized: {
          kind: "card",
          name: `Card ${n}`,
          setName: "Impact1",
          skuReferences: [reference("tcgdex", `many-${n}`), reference("tcgdex", "all")],
        },
      }),
    ),
  );
  await read("of many");
  await same("at the other host", 200, impact(`?operation=retire&${chosen}`), {}, "back");

  const scope = (provider?: string) => ({ scope: provider === undefined ? {} : { provider } });
  await addTo(bench, imports, [
    job("snapshot", 1, "import", {
      ...scope("mtgjson"),
      profileSnapshot: { providerKey: "TCGdex", profileVersion: "v" },
    }),
    job("scope", 2, "reapply", { ...scope(" tcgdex "), profileSnapshot: null }, { status: "running" }),
    job("other", 3, "import", scope("mtgjson")),
    job("unnamed", 4, "import", scope()),
    job("extension", 5, "extension-set-names", scope("tcgdex")),
    job("ended", 6, "import", scope("tcgdex"), { status: "completed" }),
    job(
      "old",
      7,
      "import",
      {},
      { payload: twice({ action: "import", ...scope("tcgdex") }), event_context: twice(own) },
    ),
    ...others.map(([name, event_context], n) => job(name, 10 + n, "import", scope("tcgdex"), { event_context })),
  ]);
  await read("beside imports");
  await addTo(bench, reviews, [
    job("snapshot", 1, "promote", { ...scope(), observationIds: ["obs_impact_full"] }),
    job("scope", 2, "reapply", scope(" TCGDEX "), { status: "running" }),
    job("reject", 3, "reject", scope("tcgdex")),
    job("defer", 4, "defer", scope("tcgdex")),
    job("other", 5, "promote", scope("mtgjson")),
    job(
      "old",
      6,
      "promote",
      {},
      { payload: twice({ action: "promote", ...scope("tcgdex") }), event_context: twice(own) },
    ),
    ...others.map(([name, event_context], n) => job(name, 10 + n, "promote", scope(), { event_context })),
  ]);
  await read("beside reviews");
  // All of them count, and only ten of the caller's own are told of one by one.
  await addTo(
    bench,
    reviews,
    Array.from({ length: 50 }, (_, n) => job(`many_${n}`, 20 + n, "promote", scope("tcgdex"))),
  );
  await read("beside many reviews");

  await everyCaller(bench, "catalog.manage", [
    ["GET", impact(`?operation=retire&${chosen}`), 200, { needs: "catalog.view" }],
    ["POST", reapply, 400],
    ["POST", preview, 200],
    ["POST", `${all}/catalog-sync-scope/state`, 400],
  ]);
  for (const query of ["", "?operation=", "?operation=Retire", "?operation=x&operation=retire"])
    await same(`no operation ${query}`, 400, impact(query));
  await same("the first operation", 200, impact(`?operation=retire&operation=x&${chosen}`));
  await same(
    "names in another case",
    200,
    impact(`?operation=retire&${chosen}`, ` ${version} `, `${all}/provider-profiles/TCGdex`),
  );
  for (const body of [
    {},
    [],
    { providerKey: "tcgdex" },
    { providerKey: " ", profileVersion: version },
    { providerKey: null, profileVersion: 0 },
  ])
    await same(`no version ${JSON.stringify(body)}`, 400, reapply, sends(body));
  for (const of of [
    undefined,
    null,
    "tcgdex",
    {},
    { provider: "tcgdex" },
    { source: "tcgdex" },
    { provider: " ", source: "tcgdex" },
    { provider: "tcgdex", status: " promoted " },
    { provider: "tcgdex", status: "observed" },
    { provider: "tcgdex", status: "eligible" },
    { provider: "tcgdex", status: "none" },
    { provider: "tcgdex", language: "ja" },
    { provider: "tcgdex", productLineId: "3", seriesId: "impact" },
    { provider: "tcgdex", expansionId: "IMPACT1", setId: "base1" },
    { provider: "tcgdex", expansionId: " ", setId: "impact1" },
    { provider: "TCGdex", setId: "Impact1" },
    { search: "card 1" },
    { search: 7, setId: ["impact1"] },
  ]) {
    await same(`a filter ${JSON.stringify(of)}`, 200, preview, sends({ scope: of }));
    await same(`again ${JSON.stringify(of)}`, 200, reapply, sends({ ...again, scope: of }));
  }

  for (const [name, path] of [
    ["no such version", impact("?operation=retire", "none")],
    ["a version of blanks", impact("?operation=retire", " ")],
    ["no such unit", impact("?operation=retire&unitKey=none")],
  ] as const)
    await same(name, 404, path);
  // The TypeScript API fails where there is no such version to read again with, or where a body is null.
  const apart = async (name: string, status: number, path: string, more = {}) => {
    await compare.alone(`impact apart: ${name}`, "typescript", at(path, admin, more), "front", 500);
    await compare.alone(`impact apart: ${name}`, "native", at(path, admin, more), "front", status);
  };
  await apart("no such version to read again with", 404, reapply, sends({ ...again, profileVersion: "none" }));
  await apart("a version that is null", 400, reapply, sends("null"));
  await apart("a filter that is null", 200, preview, sends("null"));
  await onBoth(
    bench,
    `UPDATE ${observed} SET normalized = '{"skuReferences":7}' WHERE observation_id = 'obs_impact_full'`,
  );
  await same("references that are no list", 500, impact(`?operation=retire&${chosen}`));

  await onBoth(bench, `DELETE FROM ${observed} WHERE observation_id LIKE 'obs_impact_%'`);
  for (const table of [imports, reviews]) await onBoth(bench, `DELETE FROM ${table} WHERE job_id LIKE 'job_impact_%'`);
}

/** How far each provider's part of a set is. */
export async function reached(bench: Bench) {
  const path = `${all}/catalog-sync-scope/state`;
  const key = (members: Row) =>
    createHash("sha256")
      .update(
        JSON.stringify({
          languageCode: null,
          productDomain: "pokemon",
          productForm: null,
          reference: "csr_State",
          referenceKind: "set",
          ...members,
        }),
      )
      .digest("hex");
  const state = (members: Row, provider: string, unit: string, more: Row = {}): Row => ({
    scope_key: key(members),
    provider_key: provider,
    unit_key: unit,
    product_domain: "pokemon",
    display_name: "Cards",
    role: "primary",
    requirement: "required",
    child_execution_scope: {},
    state: "pending",
    updated_at: "2026-02-03T04:05:06.123456Z",
    ...more,
  });
  const english = { languageCode: "en" };
  await addTo(bench, states, [
    state(english, "tcgdex", "b"),
    state(english, "tcgdex", "a", {
      display_name: words,
      state: "failed",
      last_sync_run_id: "job_run",
      last_job_id: "job_1",
      last_operator_status: "failed",
      observed_count: 4,
      changed_count: 3,
      requested_count: 2,
      failed_count: 0,
      error_message: words,
      last_started_at: "2026-02-03T04:05:06Z",
      last_completed_at: "2026-02-03T04:05:07.000001Z",
    }),
    state(english, "mtgjson", "c", { state: "settled" }),
    state({}, "tcgdex", "no language"),
    state({ productForm: "sealed" }, "tcgdex", "sealed"),
  ]);
  const ask = (scope: unknown, status: number, door: "front" | "back" = "front") =>
    bench.compare.same(
      `state: ${JSON.stringify(scope)}`,
      status,
      bench.at(path, admin, { method: "POST", body: { scope } }),
      { door },
    );
  const reference = { kind: "set", scopeRecordId: "csr_State" };
  const whole = { productDomain: "pokemon", reference };
  for (const more of [
    {},
    { languageCode: "en" },
    { language: " EN " },
    { languageCode: "", language: "en" },
    { languageCode: 7, language: "en" },
    { productDomain: " Pokemon ", productForm: " Sealed " },
    { productForm: null, more: 1, providerParticipation: { requiredUnitKeys: ["a", 7] } },
    { reference: { ...reference, scopeRecordId: " csr_State " } },
    { reference: { ...reference, scopeRecordId: "csr_state" } },
    { reference: { ...reference, scopeRecordId: "csr_\u0000" } },
    { reference: { ...reference, kind: "expansion" } },
  ])
    await ask({ ...whole, ...more }, 200);
  await ask({ ...whole, languageCode: "en" }, 200, "back");
  for (const scope of [
    undefined,
    null,
    [],
    "set",
    {},
    { ...whole, reference: "set" },
    { ...whole, reference: { ...reference, kind: "Set" } },
    { ...whole, reference: { kind: "set", scopeRecordId: " " } },
    { reference },
    { ...whole, productDomain: " " },
  ])
    await ask(scope, 400);
  for (const body of ["{", "", "[]"])
    await bench.compare.same(`state: body ${body}`, 400, bench.at(path, admin, { method: "POST", body }));
  const nothing = bench.at(path, admin, { method: "POST", body: "null" });
  await bench.compare.alone("state: a body that is null", "typescript", nothing, "front", 500);
  await bench.compare.alone("state: a body that is null", "native", nothing, "front", 400);
  await onBoth(bench, `DELETE FROM ${states} WHERE scope_key = ANY($1)`, [
    [key(english), key({}), key({ productForm: "sealed" })],
  ]);
}
