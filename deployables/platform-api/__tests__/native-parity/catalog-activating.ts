import { atOnce, everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { own } from "./catalog-observations";
import { address, altered, asking, cards, exactly, onBoth, table, type Json, type Named } from "./catalog-profiles";
import { sides } from "./databases";

const admin = "platform admin";
const [imports, reviews] = [
  "catalog_source_observation_integration_durable_jobs",
  "catalog_source_observation_bulk_review_jobs",
];
const unreadable = "The mapping contract cannot be read.";
const evidence: Json = { evidenceText: "Read again with the same fixtures." };

const forcing = (bench: Bench) => {
  const { compare, at, databases } = bench;
  const { does, alike, copied, list } = asking(bench);
  /** The TypeScript API makes the copy on both sides. */
  const copy = (from: Named, version: string) =>
    does("clone", 201, from, copied(version, { lifecycle: "test" }), "back");
  const stored = async (version: string) => {
    const { rows } = await databases.on("typescript", "catalog").query<{ contract: Json; fixtures: Json }>(
      `SELECT executable_mapping_contract_json AS contract, fixture_contract_json AS fixtures
          FROM ${table} WHERE profile_version = $1`,
      [version],
    );
    return rows[0]!;
  };
  const ask = (named: Named) => at(address(named, "activate"), admin, { method: "POST" });
  const change = (version: string, column: string, value: Json) =>
    onBoth(bench, `UPDATE ${table} SET ${column} = $1::jsonb WHERE profile_version = $2`, [
      JSON.stringify(value),
      version,
    ]);
  /** One version is in force for each unit, and the tables say the same of every version. */
  const rest = async (name: string) => {
    const twice = await databases
      .on("native", "catalog")
      .query(`SELECT 1 FROM ${table} WHERE active GROUP BY provider_key, ingestion_unit_key HAVING count(*) > 1`);
    compare.note(`in force ${name}`, twice.rows.length === 0 ? null : `are two of ${twice.rows.length} units`);
    for (const from of [
      table,
      "catalog_provider_profile_version_sections",
      "catalog_provider_profile_version_section_diagnostics",
    ])
      await compare.rows(
        `${from} ${name}`,
        (side) => databases.on(side, "catalog"),
        `SELECT to_jsonb(one)::text AS row FROM ${from} one
          ORDER BY one.provider_key, one.profile_key, one.profile_version, to_jsonb(one)->>'section_key',
            to_jsonb(one)->>'diagnostic_index'`,
      );
  };
  return { does, alike, list, copy, stored, ask, change, rest };
};

/** Each version the Catalog comes with is put in force, and so is a copy of it. */
export async function activated(bench: Bench) {
  const { compare, databases } = bench;
  const { does, alike, list, copy, ask, change, rest } = forcing(bench);
  for (const jobs of [imports, reviews])
    await onBoth(
      bench,
      `UPDATE ${jobs} SET status = 'completed', completed_at = now() WHERE status IN ('queued', 'running')`,
    );
  const nobodys: Named = ["tcgdex", "none"];
  await everyCaller(bench, "catalog.manage", [["POST", address(nobodys, "activate"), 404]]);

  const { rows } = await databases
    .on("typescript", "catalog")
    .query<{ provider: string; profile: string; version: string; unit: string; active: boolean }>(
      `SELECT provider_key AS provider, profile_key AS profile, profile_version AS version, ingestion_unit_key AS unit,
        active FROM ${table} ORDER BY 1, 3, 2`,
    );
  const built = rows.map((row) => ({
    ...row,
    named: [row.provider, row.version, exactly(row.profile, row.unit)] as Named,
  }));
  const active = built.filter((one) => one.active);
  compare.note("versions in force", active.length > 10 ? null : `are only ${active.length}`);
  for (const { named } of active) await does("activate", 200, named);
  for (const one of built)
    if (!one.active) await alike(`${one.named.join("@")}, which was not in force`, ask(one.named));
  await rest("after every version");
  for (const { named } of active) await does("rollback", 200, named, undefined, "back");

  // A copy is held to the cases of the version it was made from. It reads under another name, so somebody says why.
  for (const { named } of active) await copy(named, "copy-1");
  for (const { provider, profile, unit } of active)
    await does("activate", 400, [provider, "copy-1", exactly(profile, unit)]);
  await change("copy-1", "migration_evidence_json", evidence);
  for (const { provider, profile, unit } of active)
    await does("activate", 200, [provider, "copy-1", exactly(profile, unit)]);
  await rest("after every copy");
  await list("after every copy", "back");
  for (const { named } of active) await does("rollback", 200, named, undefined, "back");
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'copy-1'`);

  // A name that several units have is not enough.
  const names = active.map((one) => `${one.provider}@${one.version}`);
  const twice = active.find((one, n) => names.indexOf(`${one.provider}@${one.version}`) !== n)!;
  await alike("a name of two versions", ask([twice.provider, twice.version]));
  const { provider, version, named } = active.find((one) => one.provider === "tcgdex")!;
  await does("activate", 200, [` ${provider.toUpperCase()} `, ` ${version} `, named[2]]);
  await does("activate", 404, [provider, version, "?profileKey=none"]);
  await does("activate", 404, [provider, " "]);
  await does("activate", 404, ["nobody", version]);

  const copies = ["once-1", "once-2", "once-3", "once-4"];
  for (const name of copies) {
    await copy(named, name);
    await change(name, "migration_evidence_json", evidence);
  }
  await atOnce(
    bench,
    "put in force at once",
    [200],
    copies.map((name) => ask([provider, name, named[2]])),
  );
  await does("rollback", 200, named, undefined, "back");
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version LIKE 'once-%'`);
  await rest("after all");
}

/** What keeps a version from being put in force. */
export async function held(bench: Bench) {
  const { compare, databases } = bench;
  const { does, alike, copy, stored, ask, change, rest } = forcing(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  const from: Named = [card.provider, card.version, query];
  const named: Named = [card.provider, "held", query];
  await copy(from, "held");

  for (const [table_, action] of [
    [imports, "import"],
    [reviews, "promote"],
  ] as const) {
    const job = {
      job_id: "job_profile_held",
      job_kind: action,
      status: "running",
      payload: { action, scope: { provider: card.provider }, observationIds: [], selectionMode: "scope" },
      progress: { phase: "queued", completed: 0, total: 1 },
      event_context: own,
      created_at: "2026-01-02T03:04:05.678Z",
      updated_at: "2026-01-02T03:04:05.678Z",
    };
    for (const side of sides) await insert(databases.on(side, "catalog"), table_, job);
    await does("activate", 409, named);
    await does("activate", 409, [card.provider, "none", query]);
    await onBoth(bench, `DELETE FROM ${table_} WHERE job_id = 'job_profile_held'`);
  }

  // Somebody has to say why a version reads records in another way than the one in force.
  type Contract = Readonly<{ normalizedObservation: Readonly<{ hashMaterial: readonly Json[] }> }>;
  const contract = (await stored("held")).contract as unknown as Contract & Readonly<Record<string, Json>>;
  const { hashMaterial } = contract.normalizedObservation;
  await change("held", "executable_mapping_contract_json", {
    ...contract,
    normalizedObservation: { ...contract.normalizedObservation, hashMaterial: [...hashMaterial, hashMaterial[0]!] },
  } as Json);
  for (const said of [null, {}, { evidenceText: " " }, { evidenceText: 7 }] as readonly Json[]) {
    await change("held", "migration_evidence_json", said);
    await does("activate", 400, named);
  }
  await does("activate", 400, [" TCGdex ", " held ", query]);
  await change("held", "migration_evidence_json", { evidenceText: "Seen again" });
  await does("activate", 200, named);
  await does("activate", 400, from);
  await does("rollback", 200, from, undefined, "back");

  // Without the right to import, or without a contract, there is nothing to put in force.
  const profile = card.profile_json as Readonly<Record<string, Json>>;
  const capabilities = (profile["capabilities"] as readonly string[]).filter(
    (one) => one !== "source-observation-import",
  );
  await change("held", "profile_json", { ...profile, capabilities });
  await does("activate", 400, named);
  await change("held", "profile_json", profile);
  await onBoth(bench, `UPDATE ${table} SET executable_mapping_contract_json = NULL WHERE profile_version = 'held'`);
  await compare.alone("without a contract", "typescript", ask(named), "front", 500);
  await compare.alone("without a contract", "native", ask(named), "front", 400);
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'held'`);
  await alike("a version that is gone", ask(named));
  await rest("after what was refused");
}

/** Copies in which one thing is missing or another: both sides find the same of each, and tell it alike. */
export async function broken(bench: Bench) {
  const { compare } = bench;
  const { alike, copy, stored, ask } = forcing(bench);
  const card = await cards(bench, "tcgdex");
  const query = exactly(card.profile, card.unit);
  await copy([card.provider, card.version, query], "broken");
  const { contract, fixtures } = await stored("broken");
  const outcomes = new Map<number, number>();
  const unread = new Set<string>();
  for (const [column, whole] of [
    ["executable_mapping_contract_json", contract],
    ["fixture_contract_json", fixtures],
  ] as const) {
    const write = async (value: Json) => {
      await onBoth(
        bench,
        `UPDATE ${table} SET ${column} = $1::jsonb, lifecycle = 'test', active = false,
          migration_evidence_json = $2::jsonb WHERE profile_version = 'broken'`,
        [JSON.stringify(value), JSON.stringify(evidence)],
      );
      await onBoth(
        bench,
        `UPDATE ${table} SET lifecycle = 'active', active = true
          WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $3`,
        [card.provider, card.profile, card.version],
      );
    };
    for (const [place, value] of altered(whole, [undefined, "x", []])) {
      await write(value);
      const named = `${column} ${place}`;
      const status = await alike(
        named,
        ask([card.provider, "broken", query]),
        () => unread.add(place.split(" ")[0]!.split(".").pop()!),
        unreadable,
      );
      outcomes.set(status, (outcomes.get(status) ?? 0) + 1);
    }
    await write(whole);
  }
  await onBoth(bench, `DELETE FROM ${table} WHERE profile_version = 'broken'`);
  const [taken, refused] = [outcomes.get(200) ?? 0, outcomes.get(400) ?? 0];
  compare.note("broken copies", taken > 50 && refused > 50 ? null : `are few: ${JSON.stringify([...outcomes])}`);
  // What a reading does where a record has null, and expressions that no case reads but a promotion would.
  const only = [...unread].sort().join(", ");
  compare.note(
    "copies only the TypeScript API takes",
    only === "inputs, nullPolicy, value" ? null : `differ in ${only}`,
  );
}

/** Where a setting stops an activation, the TypeScript API tells it. */
export async function closed(bench: Bench) {
  const { compare } = bench;
  const { ask } = forcing(bench);
  const card = await cards(bench, "tcgdex");
  const named: Named = [card.provider, card.version, exactly(card.profile, card.unit)];
  for (const [name, value, relayed] of [
    ["CATALOG_INTEGRATION_ACTIVATION_MODE", "test-profiles-only", true],
    ["CATALOG_INTEGRATION_CONTROL_PLANE_MODE", "read-only", true],
    ["CATALOG_INTEGRATION_ACTIVATION_MODE", "none", false],
    ["CATALOG_INTEGRATION_PROMOTION_DISABLED", "all", false],
    ["CATALOG_PROVIDER_SEND_WINDOW_ENABLED", "true", false],
  ] as const) {
    await bench.restart({ [name]: value });
    await compare.same(`put in force with ${name}=${value}`, 200, ask(named), { relayed });
  }
  await bench.restart();
}
