import { seedCatalogProviderIntegrationProfileVersions } from "@chase-sets/catalog/test-support";
import { atOnce, everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { words } from "./catalog-fixtures";
import { others, own } from "./catalog-observations";
import { readable, type Ask, type Door } from "./compare";
import { sides } from "./databases";

type Row = Readonly<Record<string, unknown>>;
type Action = "clone" | "rollback" | "retire" | "deprecate";
/** The provider and the version in an address, and the query that tells versions of one name apart. */
type Named = readonly [provider: string, version: string, query?: string];
type Json = null | boolean | number | string | readonly Json[] | { readonly [name: string]: Json };

const admin = "platform admin";
const all = "/source-observations/provider-profiles";
const table = "catalog_provider_integration_profile_versions";
const imports = "catalog_source_observation_integration_durable_jobs";
const reviews = "catalog_source_observation_bulk_review_jobs";

const onBoth = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "catalog").query(sql, [...values]);
};
const address = ([provider, version, query = ""]: Named, action: Action) =>
  `${all}/${encodeURIComponent(provider)}/${encodeURIComponent(version)}/${action}${query}`;
const confirmed = ([provider, version]: Named, action: Action, more: Row = {}) => ({
  lifecycleConfirmation: `confirm:provider-profile.${action}:${provider}:${version}`,
  ...more,
});
/** What tells one stored version from others of its name. */
const exactly = (profileKey: string, unitKey: string) =>
  `?${new URLSearchParams({ profileKey, ingestionUnitKey: unitKey }).toString()}`;

const asking = (bench: Bench) => {
  const { compare, at } = bench;
  const ask = (action: Action, named: Named, body: unknown): Ask =>
    at(address(named, action), admin, { method: "POST", body });
  const copied = (targetProfileVersion: unknown, more: Row = {}) => ({ targetProfileVersion, ...more });
  const does = (action: Action, status: number, named: Named, body?: unknown, door: Door = "front") =>
    compare.same(
      `${action} ${named.join("@")} ${JSON.stringify(body ?? "")}`,
      status,
      ask(action, named, body ?? (action === "clone" ? copied("parity-1") : confirmed(named, action))),
      { door },
    );
  /** What the TypeScript API cannot answer, the native host refuses. */
  const apart = async (action: Action, status: number, named: Named, body?: unknown) => {
    const name = `apart: ${action} ${named.join("@")} ${JSON.stringify(body ?? "")}`;
    const request = ask(action, named, body ?? confirmed(named, action));
    await compare.alone(name, "typescript", request, "front", 500);
    await compare.alone(name, "native", request, "front", status);
  };
  /**
   * Whatever the TypeScript API answers, the native host does too, or refuses where it fails. The host does not tell a
   * version with a member it cannot read, which `unread` is called for when the TypeScript API tells it.
   */
  const alike = async (name: string, request: Ask, unread?: () => void) => {
    const { typescript, native } = await compare.ask(request);
    if (unread && typescript.status === 201 && native.status === 500) {
      unread();
      return typescript.status;
    }
    const isRefused = typescript.status === 500 && native.status >= 400;
    compare.note(
      name,
      isRefused || typescript.status === native.status
        ? null
        : `answered ${typescript.status} and ${native.status}: ${native.text.slice(0, 200)}`,
    );
    if (typescript.status === native.status && typescript.status < 500)
      compare.note(name, compare.twins.difference(readable(typescript.text), readable(native.text)));
    return typescript.status;
  };
  const list = async (name: string, door: Door = "front", relayed = door === "back") => {
    const answers = await compare.same(`every version ${name}`, 200, at(all, admin), { door, relayed });
    // One by one, so that a difference is told with the version it is in.
    type Items = Readonly<{ items: readonly Row[] }>;
    const [typescript, native] = [answers.typescript.json<Items>().items, answers.native.json<Items>().items];
    for (const [n, one] of typescript.entries())
      for (const [member, value] of Object.entries(one))
        compare.note(
          `${String(one["providerKey"])} ${String(one["profileKey"])}@${String(one["profileVersion"])} ${member} ${name}`,
          compare.twins.difference(JSON.stringify(value), JSON.stringify(native[n]?.[member]) ?? "left out"),
        );
  };
  return { does, apart, alike, list, copied, ask };
};

/** Every version the Catalog comes with, and what is done with one as a whole. */
export async function versions(bench: Bench) {
  const { compare, databases, at } = bench;
  const { does, apart, alike, list, copied } = asking(bench);
  await list("when there is none");
  for (const side of sides) await seedCatalogProviderIntegrationProfileVersions(databases.on(side, "catalog"));
  await list("the Catalog comes with");
  await list("at the other host", "back");
  const card: Named = ["tcgdex", "none"];
  await everyCaller(bench, "catalog.manage", [
    ["GET", all, 200, { needs: "catalog.view" }],
    ["POST", address(card, "clone"), 404],
    ["POST", address(card, "rollback"), 400],
    ["POST", address(card, "retire"), 400],
    ["POST", address(card, "deprecate"), 400],
  ]);

  // The reviews an operator queued before hold everything up, whichever provider they are of.
  const stored = await databases
    .on("typescript", "catalog")
    .query<{ provider: string; profile: string; version: string; unit: string; active: boolean }>(
      `SELECT provider_key AS provider, profile_key AS profile, profile_version AS version, ingestion_unit_key AS unit,
        active FROM ${table} ORDER BY 1, 3, 2`,
    );
  const built = stored.rows.map((row) => ({
    ...row,
    named: [row.provider, row.version, exactly(row.profile, row.unit)] as Named,
  }));
  compare.note("versions the Catalog comes with", built.length > 5 ? null : `are only ${built.length}`);
  const [first] = built;
  for (const action of ["rollback", "retire", "deprecate"] as const) await does(action, 409, first!.named);
  await onBoth(bench, `UPDATE ${reviews} SET status = 'completed', completed_at = now() WHERE completed_at IS NULL`);

  for (const { named } of built) await does("clone", 201, named, copied("parity-1"));
  for (const { named } of built) await does("clone", 201, named, copied("parity-2", { lifecycle: "test" }), "back");
  // So many need more memory than the host gives one answer, and are left to the TypeScript API.
  await list("and its copies", "front", true);
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'parity-2'`);
  // A copy is activated in place of the version it was made from, and the other way round.
  for (const { provider, profile, unit } of built)
    await alike(
      `rollback of the copy of ${provider} ${profile}`,
      at(address([provider, "parity-1", exactly(profile, unit)], "rollback"), admin, {
        method: "POST",
        body: confirmed([provider, "parity-1"], "rollback"),
      }),
    );
  for (const { named, active } of built)
    if (active) {
      await does("retire", 200, named);
      await does("rollback", 200, named);
      await does("rollback", 200, named, undefined, "back");
      await apart("retire", 400, named);
    }
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'parity-1'`);
  await list("when all are back");

  const [provider, version] = [first!.provider, first!.version];
  const plain = first!.named;
  const query = exactly(first!.profile, first!.unit);
  for (const action of ["rollback", "retire", "deprecate"] as const) {
    for (const body of [
      "{",
      "null",
      "[]",
      "7",
      {},
      { lifecycleConfirmation: null },
      { lifecycleConfirmation: [confirmed(plain, action).lifecycleConfirmation] },
      { lifecycleConfirmation: ` ${confirmed(plain, action).lifecycleConfirmation}` },
      confirmed(plain, action === "retire" ? "rollback" : "retire"),
      confirmed([provider, "parity-1"], action),
    ])
      await does(action, 400, plain, body);
    for (const none of [
      [provider, "none"],
      ["none", version],
      [provider, " "],
      [provider, version, "?profileKey=none"],
      [provider, version, "?ingestionUnitKey=none"],
    ] as const)
      await alike(
        `${action} ${none.join("@")}`,
        at(address(none, action), admin, { method: "POST", body: confirmed(none, action) }),
      );
  }
  for (const body of ["{", "null", "[]"]) await does("clone", 400, plain, body);
  for (const none of [
    [provider, "none"],
    ["none", version],
    [provider, version, "?profileKey=none"],
  ] as const)
    await does("clone", 404, none);
  // Two profiles of one provider may give a version the same name.
  const names = built.map((row) => `${row.provider}@${row.version}`);
  const twice = built.find((row, n) => names.indexOf(`${row.provider}@${row.version}`) !== n);
  compare.note("a version of two profiles", twice ? null : "is none");
  for (const action of ["clone", "rollback", "retire", "deprecate"] as const)
    for (const one of [
      "",
      "?profileKey=%20&unitKey=",
      `?profileKey=%20${twice!.profile}%20`,
      `?unitKey=${twice!.unit}`,
    ])
      await alike(
        `${action} of a version of two profiles ${one}`,
        at(address([twice!.provider, twice!.version, one], action), admin, {
          method: "POST",
          body: { ...confirmed([twice!.provider, twice!.version], action), targetProfileVersion: "parity-3" },
        }),
      );

  for (const [target, more] of [
    [" parity 4 ", {}],
    [7, { lifecycle: "active" }],
    [words, { lifecycle: ["test"], authoringAudit: { createdByUserId: "usr_x" } }],
    [["a", null, 1.5], {}],
    [true, { lifecycle: "TEST" }],
  ] as const)
    await alike(
      `clone as ${JSON.stringify(target)}`,
      at(address(plain, "clone"), admin, { method: "POST", body: copied(target, more) }),
    );
  for (const target of [undefined, null, "", " "])
    await alike(
      `clone as ${JSON.stringify(target ?? null)}`,
      at(address(plain, "clone"), admin, { method: "POST", body: copied(target) }),
    );
  await apart("clone", 400, plain, copied("a\u0000"));
  await apart("clone", 400, plain, copied({ toString: 1 }));
  const mixed: Named = [` ${provider.toUpperCase()} `, ` ${version} `, query];
  await does("clone", 201, mixed, copied("parity-5"));
  await does("deprecate", 200, [provider, "parity-5", query]);
  // Only a draft or a version for tests is written over.
  await does("clone", 409, plain, copied("parity-5"));
  await does("clone", 409, plain, copied(version), "back");
  await does("clone", 201, plain, copied("parity-2"));
  await does("retire", 200, [provider, "parity-2", query]);
  await does("retire", 200, [provider, "parity-2", query]);
  await does("clone", 409, plain, copied("parity-2"));
  await does("deprecate", 200, [provider, "parity-2", query], undefined, "back");
  await does("rollback", 200, [provider, "parity-2", query]);
  await does("deprecate", 200, [provider, "parity-2", query]);
  await does("deprecate", 200, plain);
  await does("rollback", 200, plain);
  await list("after it all");
  await list("after it all, at the other host", "back");
}

/** A version that something was read with is kept, and jobs under way hold a change up. */
export async function used(bench: Bench) {
  const { databases } = bench;
  const { does, apart, list, copied } = asking(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  const own_: Named = ["tcgdex", "v1", query];
  await does("clone", 201, [card.provider, card.version, query], copied("v1"));
  await list("that sayings were read with");
  await apart("retire", 400, own_);

  const job = (jobId: string, jobKind: string, payload: Row, more: Row = {}): Row => ({
    job_id: `job_profile_${jobId}`,
    job_kind: jobKind,
    status: "queued",
    payload,
    progress: { phase: "queued", completed: 0, total: 1 },
    event_context: own,
    created_at: "2026-01-02T03:04:05.678Z",
    updated_at: "2026-01-02T03:04:05.678Z",
    ...more,
  });
  const reading = (provider: unknown, more: Row = {}) => ({
    action: "import",
    scope: { provider, setId: "review" },
    ...more,
  });
  const held = async (name: string, rows: readonly Row[], status: number, into = imports) => {
    for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), into, row);
    for (const action of ["rollback", "retire", "deprecate"] as const) {
      if (action === "retire" && status === 200) continue;
      await does(action, status, own_, confirmed(own_, action, { held: name }), action === "retire" ? "back" : "front");
    }
    await onBoth(bench, `DELETE FROM ${into} WHERE job_id LIKE 'job_profile_%'`);
  };
  await held("nothing", [], 200);
  await held("an import", [job("a", "import", reading("tcgdex"))], 409);
  await held(
    "several",
    [
      job("c", "reapply", reading("TCGdex ", { action: "reapply" }), { status: "running" }),
      job("b", "extension-set-names", reading("scryfall", { profileSnapshot: { providerKey: "tcgdex" } })),
      job(
        "a",
        "extension-sealed-products",
        reading("tcgdex", { profileSnapshot: { providerKey: "tcgdex", profileVersion: "v2", profileKey: "a" } }),
        { created_at: "2026-01-03T03:04:05.678Z" },
      ),
      job("d", "import", reading("scryfall")),
    ],
    409,
  );
  await held("no provider", [job("a", "import", reading(undefined))], 409);
  await held(
    "others",
    [
      job("a", "import", reading("scryfall")),
      job("b", "import", reading("tcgdex"), { status: "completed", completed_at: "2026-01-03T03:04:05.678Z" }),
      job("c", "catalog-sync-scope", reading("tcgdex")),
      ...others.map(([name, context]) => job(name, "import", reading("tcgdex"), { event_context: context })),
    ],
    200,
  );
  const review = (action: string, scope: Row) => ({ action, scope, observationIds: [], selectionMode: "scope" });
  await held("reviews", [job("a", "promote", review("promote", { provider: "tcgdex" }))], 409, reviews);
  await held("a review of any", [job("a", "defer", review("defer", {}))], 409, reviews);
  await held(
    "other reviews",
    [
      job("a", "reject", review("reject", { provider: "tcgdex" })),
      job("b", "promote", review("promote", { provider: "scryfall" })),
    ],
    200,
    reviews,
  );
  await does("rollback", 200, [card.provider, card.version, query]);
}

/** The active version of a provider that has a contract. */
async function cards({ databases }: Bench, provider: string) {
  const { rows } = await databases
    .on("typescript", "catalog")
    .query<{ provider: string; profile: string; version: string; unit: string; profile_json: Json; contract: Json }>(
      `SELECT provider_key AS provider, profile_key AS profile, profile_version AS version, ingestion_unit_key AS unit,
        profile_json, executable_mapping_contract_json AS contract
      FROM ${table} WHERE provider_key = $1 AND active AND executable_mapping_contract_json IS NOT NULL
      ORDER BY profile_key LIMIT 1`,
      [provider],
    );
  if (!rows[0]) throw new Error(`${provider} has no active version`);
  return rows[0];
}

/** The same value once for every place in it, with something else or nothing there. */
function* altered(value: Json, more: readonly (Json | undefined)[]): Generator<readonly [place: string, value: Json]> {
  if (value === null || typeof value !== "object") return;
  const names = Array.isArray(value) ? [...value.keys()].slice(0, 2) : Object.keys(value);
  for (const name of names) {
    const with_ = (other: Json | undefined): Json => {
      if (Array.isArray(value))
        return other === undefined
          ? value.filter((_, n) => n !== name)
          : value.map((one, n) => (n === name ? other : one));
      const rest = Object.fromEntries(Object.entries(value).filter(([one]) => one !== name));
      return other === undefined ? rest : { ...rest, [name]: other };
    };
    const now = (value as Record<string | number, Json>)[name]!;
    for (const other of more) yield [`${name} ${JSON.stringify(other ?? "left out")}`, with_(other)];
    for (const [place, inside] of altered(now, more)) yield [`${name}.${place}`, with_(inside)];
  }
}

/** So many versions are altered and copied at once, each under a name of its own. */
const lanes = Array.from({ length: 8 }, (_, lane) => `odd-${lane}`);

/** Versions in which something is missing or of another kind: both say the same of each. */
export async function odd(bench: Bench) {
  const { compare, at } = bench;
  const { does, alike, copied } = asking(bench);
  const outcomes = new Map<number, number>();
  const unread: string[] = [];
  for (const [provider, kinds] of [
    ["tcgdex", [undefined, null, "", 7, [], {}]],
    ["scryfall", [undefined, "x"]],
    ["tcgplayer", [undefined, [{}]]],
  ] as const) {
    const card = await cards(bench, provider);
    const named: Named = [provider, "odd", exactly(card.profile, card.unit)];
    await onBoth(
      bench,
      `INSERT INTO ${table} (provider_key, profile_key, profile_version, ingestion_unit_key, lifecycle, profile_json,
          source_contract_json, fixture_contract_json, retirement_plan_json, executable_mapping_contract_json)
        SELECT provider_key, profile_key, version, ingestion_unit_key, 'test', profile_json, source_contract_json,
          fixture_contract_json, retirement_plan_json, executable_mapping_contract_json
        FROM ${table}, unnest($4::text[]) AS version
        WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $3`,
      [card.provider, card.profile, card.version, ["odd", ...lanes]],
    );
    const at_ = [card.provider, card.profile];
    for (const [column, whole] of [
      ["profile_json", card.profile_json],
      ["executable_mapping_contract_json", card.contract],
    ] as const) {
      const cases = altered(whole, kinds);
      await Promise.all(
        lanes.map(async (lane) => {
          const write = (value: Json) =>
            onBoth(
              bench,
              `UPDATE ${table} SET ${column} = $3::jsonb
                WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $4`,
              [...at_, JSON.stringify(value), lane],
            );
          const one: Named = [provider, lane, exactly(card.profile, card.unit)];
          // Every lane takes the next of the same cases.
          for (const [place, value] of { [Symbol.iterator]: () => ({ next: () => cases.next() }) }) {
            await write(value);
            const status = await alike(
              `${provider} ${column} ${place}`,
              at(address(one, "clone"), admin, { method: "POST", body: copied(`${lane}-copy`) }),
              () => unread.push(`${provider} ${place}`),
            );
            outcomes.set(status, (outcomes.get(status) ?? 0) + 1);
          }
          await write(whole);
        }),
      );
    }
    // One that lacks something is kept, with what it lacks.
    await onBoth(
      bench,
      `UPDATE ${table} SET executable_mapping_contract_json = NULL
        WHERE provider_key = $1 AND profile_key = $2 AND profile_version = 'odd'`,
      at_,
    );
    await does("clone", 201, named, copied("kept"));
    const graded = card.unit.replace(/^([^:]+:[^:]+):[^:]+/u, "$1:graded-card");
    await onBoth(
      bench,
      `UPDATE ${table} SET ingestion_unit_key = $3
        WHERE provider_key = $1 AND profile_key = $2 AND profile_version = 'odd'`,
      [...at_, graded],
    );
    await does("clone", 201, [provider, "odd", exactly(card.profile, graded)], copied("kept-graded"));
    await onBoth(
      bench,
      `DELETE FROM ${table} WHERE provider_key = $1 AND profile_key = $2 AND profile_version LIKE 'odd%'`,
      at_,
    );
  }
  compare.note("odd versions", (outcomes.get(201) ?? 0) > 100 ? null : `are few: ${JSON.stringify([...outcomes])}`);

  // A text or a number for a list or for fields, and a dimension without its key.
  compare.note(
    "versions only the TypeScript API tells",
    unread.length === 16 ? null : `are ${unread.length}: ${unread.join(", ")}`,
  );

  // A list with a unit nobody can read is not told.
  await onBoth(
    bench,
    `INSERT INTO ${table} (provider_key, profile_key, profile_version, ingestion_unit_key, lifecycle, profile_json,
        source_contract_json, fixture_contract_json)
      VALUES ('odd', 'odd', 'odd', 'nothing', 'draft', '{}', '{}', '{}')`,
  );
  await compare.alone("a unit nobody can read", "native", at(all, admin), "front", 500);
  await onBoth(bench, `DELETE FROM ${table} WHERE provider_key = 'odd'`);
}

/** Changes at once leave one version active, and the tables say the same of every version. */
export async function atTheSameTime(bench: Bench) {
  const { compare, databases } = bench;
  const { does, list, copied, ask } = asking(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  const several = ["race-1", "race-2", "race-3", "race-4"].map((version) => ["tcgdex", version, query] as Named);
  for (const [, version] of several) await does("clone", 201, [card.provider, card.version, query], copied(version));
  await atOnce(
    bench,
    "activated at once",
    [200],
    several.map((named) => ask("rollback", named, confirmed(named, "rollback"))),
  );
  const { rows } = await databases
    .on("native", "catalog")
    .query<{ version: string }>(
      `SELECT profile_version AS version FROM ${table} WHERE provider_key = $1 AND ingestion_unit_key = $2 AND active`,
      [card.provider, card.unit],
    );
  compare.note("active after changes at once", rows.length === 1 ? null : JSON.stringify(rows));
  for (const named of several) await does("rollback", 200, named);
  await does("rollback", 200, [card.provider, card.version, query]);
  for (const named of several) await does("retire", 200, named);
  await list("after changes at once");
  for (const [name, from, order] of [
    ["versions", table, "provider_key, profile_key, profile_version"],
    [
      "sections of versions",
      "catalog_provider_profile_version_sections",
      "provider_key, profile_key, profile_version, section_key",
    ],
    [
      "faults of versions",
      "catalog_provider_profile_version_section_diagnostics",
      "provider_key, profile_key, profile_version, section_key, diagnostic_index",
    ],
  ] as const) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM ${from} row ORDER BY ${order}`;
    const count = await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
    compare.note(name, count > 0 ? null : "are none");
  }
}
