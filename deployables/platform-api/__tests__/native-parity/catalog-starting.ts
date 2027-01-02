import { createHash } from "node:crypto";
import { atOnce, everyCaller, type Bench } from "./bench";
import { game, id, listed, mapped, mapping, observed, records, versions, type Stored } from "./catalog-batch-previews";
import { changing } from "./catalog-changes";
import { unreadable } from "./catalog-decisions";
import { addTo, after, done, job, jobs, whole } from "./catalog-imports";
import { candidate } from "./catalog-observations";
import { observation } from "./catalog-promotion-fixtures";
import { kept, onBoth } from "./catalog-promoting";
import { page } from "./catalog-workbench";
import type { Door } from "./compare";
import type { Row } from "./catalog-overview";

const synced = "/source-observations/catalog-sync-scope/runs";
const queued = "/source-observations/integration-jobs";
const family = "catalog_source_observation_integration";
const imports = [jobs, `${family}_job_events`, `${family}_work_units`] as const;
const [states, leases] = ["catalog_scope_sync_state", "catalog_sync_fanout_leases"] as const;
const admin = "platform admin";
const later = "2090-01-02T03:04:05.678Z";

type Run = Readonly<{
  syncRunId: string;
  status: string;
  childJobs: readonly Readonly<{ providerKey: string; syncRunLinkState: string; childJobId: string | null }>[];
}>;

const starts = (bench: Bench) => {
  const { compare, databases, at } = bench;
  const count = async () => {
    const { rows } = await databases.on("native", "catalog").query<{ n: string }>(`SELECT count(*) AS n FROM ${jobs}`);
    return Number(rows[0]?.n);
  };
  const sent = async (name: string, status: number, path: string, body: unknown, door?: Door) => {
    const before = await count();
    const { native } = await changing(bench)(name, status, ["POST", path], body, door ? { door } : {});
    const added = (await count()) - before;
    compare.note(name, native.status === 202 || added === 0 ? null : `stored ${added} jobs`);
    return native.status === 202 ? native : null;
  };
  /** The sync, and how it links what it asked for. Both sides tell and store the same. */
  const sync = async (name: string, status: number, body: unknown, links?: readonly string[], door?: Door) => {
    const run = (await sent(`synced: ${name}`, status, synced, body, door))?.json<Run>();
    const own = [...new Set(run?.childJobs.map(({ syncRunLinkState }) => syncRunLinkState))].sort();
    if (links) compare.note(name, own.join() === links.join() ? null : `links ${own.join() || "nothing"}`);
    return run ?? null;
  };
  const queue = async (name: string, status: number, body: unknown, door?: Door) =>
    (await sent(`queued: ${name}`, status, queued, body, door))?.json<{ jobId: string }>().jobId ?? null;
  /** Only native says why it does not take this. */
  const told = async (name: string, path: string, body: unknown, is: string) => {
    const ask = at(path, admin, { method: "POST", body });
    await compare.alone(name, "typescript", ask, "front", 500);
    const { text } = await compare.alone(name, "native", ask, "front", 400);
    compare.note(name, text.includes(is) ? null : `is told ${text}`);
  };
  const ended = () =>
    onBoth(
      bench,
      `UPDATE ${jobs} SET status = 'completed', completed_at = now() WHERE status IN ('queued', 'running')`,
    );
  const gone = () => onBoth(bench, `TRUNCATE ${jobs}, ${states}, ${leases} CASCADE`);
  return { compare, databases, at, sync, queue, told, ended, gone, count };
};

const scope = (name: string, domain: string, more: Row = {}) => ({
  productDomain: domain,
  languageCode: "en",
  reference: { kind: "set", scopeRecordId: id(name) },
  ...more,
});
const fresh = ["attached-to-child-payload"];
const skipped = ["reused-settled-child-job"];

/** Every provider of a set is asked for it, or for what is missing of it. */
export async function syncs(bench: Bench) {
  const { compare, databases, at, sync, told, ended, gone, count } = starts(bench);
  await onBoth(bench, `DELETE FROM ${mapped}`);
  await onBoth(bench, "DELETE FROM catalog_scope_records WHERE scope_record_id LIKE 'csr\\_batch\\_%'");
  await onBoth(bench, `DELETE FROM ${observed} WHERE external_id LIKE 'Batch %'`);
  await gone();
  await addTo(bench, "catalog_scope_records", records);
  const { rows: own } = await databases
    .on("typescript", "catalog")
    .query<Stored>(
      `SELECT DISTINCT provider_key, ingestion_unit_key AS unit FROM ${versions} WHERE active ORDER BY 1, 2`,
    );
  await addTo(bench, observed, listed(own, "Upper"));
  await addTo(
    bench,
    mapped,
    own.flatMap((one, n) => [
      mapping(one, `${game(one.unit)}_set`, n),
      ...(one.provider_key === "scryfall" ? [mapping(one, "free", n)] : []),
      ...(one.provider_key === "scrydex" && game(one.unit) === "one-piece" ? [mapping(one, "paid", n)] : []),
    ]),
  );
  await everyCaller(bench, "catalog.manage", [["POST", synced, 400, { body: {} }]]);

  const magic = { scope: scope("free", "magic") };
  const first = await sync("a set", 202, magic, fresh);
  for (const door of ["front", "back"] as const) {
    const again = await sync(`a set that is under way, at the ${door}`, 202, magic, undefined, door);
    compare.note(
      `a set that is under way, at the ${door}`,
      again?.syncRunId === first?.syncRunId ? null : "is another",
    );
  }
  await sync("a set, chosen by another name of its game", 202, { scope: scope("free", "mtg") });
  await sync("a set in another language", 202, { scope: scope("free", "magic", { languageCode: undefined }) });
  await sync("a set, for one kind of product", 202, { scope: scope("free", "magic", { productForm: "single-card" }) });
  await ended();
  await onBoth(bench, `UPDATE ${states} SET state = 'settled'`);
  await sync("a set that was imported", 202, magic, skipped);
  await addTo(bench, "catalog_merge_candidates", [
    candidate("started_torn", 1, { scope_record_id: id("free"), status: "has-conflicts" }),
  ]);
  await sync("a set whose candidates have conflicts", 202, magic, fresh);
  await onBoth(bench, "DELETE FROM catalog_merge_candidates WHERE scope_record_id LIKE 'csr\\_batch\\_%'");

  // The sets that TCGplayer lists are asked for by the operator's browser. Lorcana's cards are paid for as well.
  for (const [name, of, status = 202] of [
    ["pokemon_set", "pokemon"],
    ["magic_set", "magic"],
    ["yugioh_set", "yugioh"],
    ["lorcana_set", "lorcana", 409],
  ] as const) {
    await sync(name, status, { scope: scope(name, of) });
    await sync(`${name}, once more`, status, { scope: scope(name, of) });
  }
  const all = own.map(({ unit }) => unit);
  const one = all.find((unit) => unit.startsWith("scryfall:"));
  for (const [name, providerParticipation] of Object.entries({
    "one provider alone": { selectedUnitKeys: [one] },
    "all but one": { excludedUnitKeys: [one, "nobody:knows"] },
    "nobody that is known": { requiredUnitKeys: ["nobody:knows:this:unit"] },
    "no lists": { selectedUnitKeys: one, excludedUnitKeys: 7 },
  }))
    await sync(name, name === "nobody that is known" ? 400 : 202, {
      scope: scope("magic_set", "magic", { providerParticipation }),
    });
  await sync("everybody but those who are left out", 400, {
    scope: scope("free", "magic", { providerParticipation: { excludedUnitKeys: all } }),
  });

  // What a set may not be.
  for (const [name, body] of Object.entries({
    "no scope": {},
    "a text": { scope: "magic" },
    "a list": { scope: [] },
    "no reference": { scope: { productDomain: "magic" } },
    "another kind": { scope: scope("free", "magic", { reference: { kind: "card", scopeRecordId: id("free") } }) },
    "a blank record": { scope: scope("free", "magic", { reference: { kind: "set", scopeRecordId: " " } }) },
    "a record that nobody has": { scope: scope("nothing", "magic") },
    "no game": { scope: scope("free", "") },
    "another game": { scope: scope("free", "pokemon") },
    "a set that nobody mapped": { scope: scope("alone", "pokemon") },
  }))
    await sync(name, 400, body);
  for (const body of ["{", "[]", "7", ""]) await sync(`the body ${body}`, 400, body);
  await told("a sync whose body is null", synced, "null", "invalid_scope");

  // Nobody limits what a set may spend.
  const needs = own.some(({ provider_key, unit }) => provider_key === "scrydex" && game(unit) === "one-piece");
  compare.note("a provider that is paid", needs ? null : "is not there");
  const paid = { scope: scope("paid", "one-piece") };
  await sync("a set that is paid for", 409, paid);
  const daily = await compare.alone(
    "a set that is paid for, on its page",
    "typescript",
    at(page(`/catalog/scopes/${id("paid")}`, "daily"), admin),
    "front",
    200,
  );
  type Unit = Readonly<{ providerKey: string; unitKey: string; eligibility: string; childExecutionScope: unknown }>;
  const planned = daily.json<{
    readModel: { catalogSync: { scope: Row; preview: { units: readonly Unit[] } } };
  }>().readModel.catalogSync;
  const { languageCode, productForm } = planned.scope;
  const shown: Row = { ...paid.scope, languageCode, ...(productForm ? { productForm } : {}) };
  const { units } = planned.preview;
  const selected = units.filter(
    ({ eligibility, childExecutionScope }) => eligibility === "eligible" && childExecutionScope,
  );
  compare.note("a set that is paid for", selected.length > 0 ? null : "is planned with nobody");
  await addTo(bench, jobs, [job("started_paid", 1, { ...done, result: whole })]);
  const key = createHash("sha256")
    .update(
      JSON.stringify({
        languageCode: shown.languageCode ?? null,
        productDomain: "one-piece",
        productForm: shown.productForm ?? null,
        reference: id("paid"),
        referenceKind: "set",
      }),
    )
    .digest("hex");
  await addTo(
    bench,
    states,
    selected.map(({ providerKey, unitKey, childExecutionScope }) => ({
      scope_key: key,
      provider_key: providerKey,
      unit_key: unitKey,
      product_domain: "one-piece",
      display_name: "Scrydex",
      role: "primary",
      requirement: "required",
      child_execution_scope: childExecutionScope,
      state: "settled",
      last_job_id: "job_import_started_paid",
      updated_at: after(4),
    })),
  );
  const before = { importAgain: true, previewedAt: "2026-01-02T03:04:05Z" };
  // The TypeScript tells with it what the account has left.
  for (const [name, body] of [
    ["a set that was paid for", { scope: shown }],
    ["it again, as it was before that", { scope: shown, ...before }],
  ] as const) {
    const asking = at(synced, admin, { method: "POST", body });
    const { native } = await compare.same(name, 202, asking, { relayed: true });
    const links = native.status === 202 ? native.json<Run>().childJobs : [];
    const own = [...new Set(links.map(({ syncRunLinkState }) => syncRunLinkState))];
    compare.note(name, own.join() === skipped.join() ? null : `links ${own.join() || "nothing"}`);
  }
  await sync("it again", 409, { scope: shown, importAgain: true, previewedAt: later });

  // Again means since the operator looked.
  await ended();
  await sync("again, before it was imported", 202, { ...magic, ...before });
  await ended();
  const again = { ...magic, importAgain: true, previewedAt: later };
  const second = await sync("again", 202, again, fresh);
  const same = await sync("again, repeated", 202, { ...again, previewedAt: "2090-01-02T05:04:05.6789+02:00" });
  compare.note("again, repeated", same?.syncRunId === second?.syncRunId ? null : "is another");
  for (const importAgain of ["true", 1, null, {}])
    await sync(`again as ${JSON.stringify(importAgain)}`, 400, { ...again, importAgain });
  for (const previewedAt of [undefined, null, 7])
    await sync(`again since ${previewedAt}`, 400, { ...again, previewedAt });
  await sync("not again", 202, { ...magic, importAgain: false, previewedAt: 7 });
  const ask = (body: unknown) => at(synced, admin, { method: "POST", body });
  await compare.same("a time that nobody reads", 400, ask({ ...again, previewedAt: "soon" }), { relayed: true });
  await compare.same("a time that only the TypeScript reads", 202, ask({ ...again, previewedAt: "Jan 2 2091" }), {
    relayed: true,
  });
  await ended();
  const now = { ...again, previewedAt: "2092-01-02T03:04:05Z" };
  const answers = await atOnce(
    bench,
    "again, by many at once",
    [202],
    Array.from({ length: 6 }, () => ask(now)),
  );
  const runs = new Set(answers.map((answer) => (answer.status === 202 ? answer.json<Run>().syncRunId : "")));
  compare.note("again, by many at once", runs.size === 1 ? null : `started ${runs.size} syncs`);

  // Only native was asked by many. The key of what it started is needed on both sides.
  await compare.alone("again, as many asked", "typescript", ask(now), "front", 202);

  // Somebody else is starting the same.
  await onBoth(
    bench,
    `INSERT INTO ${leases} (lease_key, holder_id, expires_at)
      SELECT DISTINCT 'catalog-fanout:' || (payload->>'idempotencyKey'), 'somebody', '${later}'::timestamptz FROM ${jobs}
        WHERE payload->>'idempotencyKey' LIKE '%2092-01-02T03:04:05.000Z'`,
  );
  await sync("again, while somebody starts it", 503, now);
  await onBoth(bench, `DELETE FROM ${leases}`);

  // Another operator's sync is no answer, and neither is one of another tenant.
  await gone();
  await sync("somebody else's", 202, magic, fresh);
  await onBoth(
    bench,
    `UPDATE ${jobs} SET event_context = jsonb_set(event_context, '{audit,performedByUserId}', '"usr_else"')`,
  );
  await sync("beside somebody else's", 202, magic);

  for (const [name, table, order] of [
    ["how the sets stand", states, "scope_key, provider_key, unit_key"],
    ["who starts something", leases, "lease_key"],
    ["what the browser is asked", "catalog_set_name_requests", "created_at, job_id, generation"],
  ] as const)
    await compare.rows(
      name,
      (side) => databases.on(side, "catalog"),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`,
    );
  await kept(bench, "syncs", imports, 0);

  // Native starts all of it or nothing.
  await gone();
  await databases.on("native", "catalog").query(`ALTER TABLE ${states} RENAME TO is_gone`);
  await compare.alone("a set that cannot be kept", "native", ask(magic), "front", 500);
  await databases.on("native", "catalog").query(`ALTER TABLE is_gone RENAME TO ${states}`);
  const left = await count();
  compare.note("a set that cannot be kept", left === 0 ? null : `leaves ${left} jobs`);
  await told("a record with a NUL", synced, { scope: scope("a\u0000", "magic") }, "validation_failed");
  // One request holds no more than one connection.
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await sync("with one connection", 202, magic);
  await sync("with one connection, once more", 202, magic);
  // Where imports are stopped, the TypeScript tells so.
  await bench.restart({ CATALOG_INTEGRATION_IMPORTS_DISABLED: "scryfall" });
  for (const path of [synced, queued])
    await compare.same(`${path}, stopped here`, 400, at(path, admin, { method: "POST", body: {} }), { relayed: true });
  await bench.restart();
  await gone();
}

/** One import, or what was promoted before, by itself. */
export async function singles(bench: Bench) {
  const { compare, databases, at, queue, told, gone } = starts(bench);
  await gone();
  await everyCaller(bench, "catalog.manage", [["POST", queued, 400, { body: {} }]]);
  for (const action of [undefined, null, "", "Import", " import", "delete", 7, {}])
    await queue(`the action ${JSON.stringify(action)}`, 400, { action, scope: { provider: "tcgdex" } });
  for (const body of ["{", "[]", "7", ""]) await queue(`the body ${body}`, 400, body);
  await told("an import whose body is null", queued, "null", "invalid_action");

  // Versions that were put in force at the same moment are told in no certain order.
  await onBoth(
    bench,
    `UPDATE ${versions} one SET activated_at = '2026-01-01'::timestamptz + n * interval '1 second'
      FROM (SELECT provider_key, profile_key, profile_version,
                   row_number() OVER (ORDER BY provider_key, profile_key, profile_version) AS n FROM ${versions}) own
      WHERE (own.provider_key, own.profile_key, own.profile_version)
          = (one.provider_key, one.profile_key, one.profile_version) AND one.active`,
  );
  const set = { provider: "tcgdex", seriesId: "base", setId: "base1", language: "en" };
  const seen = new Set<string | null>();
  for (const own of [
    set,
    { ...set, provider: " tcgdex " },
    { source: "tcgdex", expansionId: "base2", setId: "nothing", languageCode: "ja" },
    { provider: "tcgdex" },
    { ...set, setName: "Base", productLineId: "3" },
    { ...set, setId: 7, seriesId: null },
    { provider: "scryfall", setId: "lea", unitKey: "scryfall:mtg:single-card:reference-data" },
  ]) {
    const name = JSON.stringify(own);
    const first = await queue(name, 202, { action: "import", scope: own });
    compare.note(name, seen.has(first) && !name.includes(" tcgdex ") ? "is told an earlier import" : null);
    seen.add(first);
    for (const door of ["front", "back"] as const)
      compare.note(
        name,
        (await queue(`${name}, at the ${door}`, 202, { action: "import", scope: own }, door)) === first
          ? null
          : "is told another import",
      );
  }
  await queue("an action in a list", 202, { action: ["import"], scope: set });
  for (const own of [
    undefined,
    null,
    "tcgdex",
    {},
    { provider: "nobody" },
    { provider: "scrydex" },
    { setId: "base1" },
  ])
    await queue(JSON.stringify(own) ?? "no scope", 400, { action: "import", scope: own });
  await queue("what TCGdex calls otherwise", 400, { action: "import", scope: { ...set, unitKey: "a:b:c:d" } });
  for (const provider of ["tcgplayer", " TCGplayer "])
    await queue(`what only the browser asks ${provider}`, 409, {
      action: "import",
      scope: { provider, setId: "Base" },
    });
  const unitKey = "scrydex:one-piece:single-card:source-observation-import";
  for (const provider of ["scrydex", " Scrydex "])
    await queue(`what is paid for ${provider}`, 409, { action: "import", scope: { provider, unitKey, setId: "OP01" } });
  await compare.same(
    "one product",
    400,
    at(queued, admin, { method: "POST", body: { action: "import", scope: { ...set, productId: "1" } } }),
    { relayed: true },
  );

  // An import that ended, was given up or is another caller's does not stand for this one.
  const own = { ...set, setId: "kept" };
  let last = await queue("an import", 202, { action: "import", scope: own });
  for (const [name, change] of [
    ["ended", "status = 'completed', completed_at = now()"],
    ["failed", "status = 'failed', completed_at = now(), error_message = 'No.'"],
    ["another caller's", `event_context = jsonb_set(event_context, '{audit,performedByUserId}', '"usr_another"')`],
    ["of another version", `payload = jsonb_set(payload, '{profileSnapshot,profileVersion}', '"v0"')`],
    [
      "given up",
      `status = 'running', claimed_until = '2026-01-01', progress = jsonb_set(progress, '{phase}', '"processing"')`,
    ],
  ] as const) {
    await onBoth(bench, `UPDATE ${jobs} SET ${change} WHERE payload->'scope'->>'setId' = 'kept'`);
    const next = await queue(`an import that is ${name}`, 202, { action: "import", scope: own });
    compare.note(name, next === last ? "is told the import from before" : null);
    last = next;
  }

  // What was promoted before is found by a scope, and by nothing else.
  for (const more of [{}, { reapplyProfileMode: "original-source-profile" }]) {
    const name = JSON.stringify(more);
    const found = await queue(`a scope ${name}`, 202, { action: "reapply", scope: { provider: "tcgdex" }, ...more });
    const again = await queue(`a scope, twice ${name}`, 202, {
      action: "reapply",
      scope: { provider: "tcgdex" },
      ...more,
    });
    compare.note(name, found === again ? null : "is told another job");
    for (const scope of [undefined, {}, { profileKey: "a" }, { setName: "a" }])
      await queue(`${JSON.stringify(scope)} ${name}`, 400, { action: "reapply", scope, ...more });
    await queue(`ids ${name}`, 400, { action: "reapply", observationIds: [observation.promoted], ...more });
  }
  await queue("a provider that nobody knows, read again", 400, { action: "reapply", scope: { provider: "nobody" } });
  await unreadable(bench, "an import with a NUL", queued, { action: "import", scope: { ...set, setId: "a\u0000" } });
  await kept(bench, "single imports", imports);

  // An import is stored with its first event, or not at all.
  const constraint = `${family}_no_event`;
  const native = databases.on("native", "catalog");
  await native.query(`ALTER TABLE ${imports[1]} ADD CONSTRAINT ${constraint} CHECK (false) NOT VALID`);
  const whole_ = { action: "import", scope: { ...set, setId: "torn" } };
  await compare.alone(
    "an import that cannot be stored whole",
    "native",
    at(queued, admin, { method: "POST", body: whole_ }),
    "front",
    500,
  );
  await native.query(`ALTER TABLE ${imports[1]} DROP CONSTRAINT ${constraint}`);
  const { rows } = await native.query(`SELECT 1 FROM ${jobs} WHERE payload->'scope'->>'setId' = 'torn'`);
  compare.note("an import that cannot be stored whole", rows.length === 0 ? null : "leaves its job");
  await gone();
}
