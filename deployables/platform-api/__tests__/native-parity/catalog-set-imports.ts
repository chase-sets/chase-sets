import type { Bench } from "./bench";
import { changing } from "./catalog-changes";
import { observation } from "./catalog-promotion-fixtures";
import { kept, onBoth, reviews } from "./catalog-promoting";

const jobs = "catalog_source_observation_integration_durable_jobs";
const [batches, units] = ["catalog_scope_sync_batches", "catalog_scope_sync_batch_units"] as const;
const preview = "/source-observations/bulk-promote/preview";

/** Sets whose names a refusal tells, and one that nobody has a record of. */
const names = {
  csr_importing_b: "Skyridge",
  csr_importing_a: "Scarlet & Violet Energy, \u00e9dition {sets} $&",
  csr_importing_d: "Skyridge",
  csr_importing_c: "skyridge",
} as const;
const unrecorded = "csr_importing_nobody";
const [first, second, third, fourth] = Object.keys(names) as [string, string, string, string];

const importing = (bench: Bench) => ({
  sets: async () => {
    for (const [id, name] of Object.entries(names))
      await onBoth(
        bench,
        `INSERT INTO catalog_scope_records (scope_record_id, product_domain, scope_kind, reference_type_key,
           reference_record_id, reference_record_key, name)
         VALUES ($1, 'pokemon', 'expansion', 'expansion', $1, $1, $2)`,
        [id, name],
      );
  },
  /** A provider's own import, and the sync that started it. Nothing says that the sync has ended. */
  start: (id: string, scopeRecordId: string, kind = "import") =>
    onBoth(
      bench,
      `INSERT INTO ${jobs} (job_id, job_kind, status, payload, progress, created_at, updated_at)
       VALUES ($1::text || '_run', 'catalog-sync-scope', 'queued',
               jsonb_build_object('scope', jsonb_build_object('reference', jsonb_build_object('scopeRecordId', $2::text))),
               '{}', now(), now()),
              ($1, $3, 'queued', jsonb_build_object('syncRunId', $1::text || '_run'), '{}', now(), now())`,
      [id, scopeRecordId, kind],
    ),
  becomes: (id: string, status: string) =>
    onBoth(bench, `UPDATE ${jobs} SET status = $2 WHERE job_id = $1`, [id, status]),
  /** So that what comes later finds nothing of it. */
  end: async () => {
    await onBoth(bench, `DELETE FROM ${jobs} WHERE job_id LIKE 'job_importing_%'`);
    await onBoth(bench, `DELETE FROM ${batches} WHERE batch_id = 'job_importing_batch'`);
    await onBoth(bench, "DELETE FROM catalog_scope_sync_state WHERE scope_key = 'importing'");
    await onBoth(bench, "DELETE FROM catalog_merge_candidates WHERE candidate_id LIKE 'cmc_importing_%'");
    await onBoth(bench, "DELETE FROM catalog_scope_records WHERE scope_record_id LIKE 'csr_importing_%'");
  },
});

/** The candidates of a set are not promoted while the set is being imported. */
export async function ofASet(bench: Bench) {
  const change = changing(bench);
  const { sets, start, becomes, end } = importing(bench);
  await bench.sync();
  await sets();
  const promote = "merge-candidate-promote";
  const ask = async (name: string, scopeRecordId: string, status: number, kind = promote) => {
    await change(
      `${name}: ${kind} of ${scopeRecordId}`,
      status,
      ["POST", "/source-observations/merge-candidate-bulk-jobs"],
      { kind, scopeRecordId },
    );
    if (kind !== promote || scopeRecordId !== scopeRecordId.trim()) return;
    const path = `/source-observations/scopes/${scopeRecordId}/promotion`;
    const told = await bench.compare.same(`${name}: ${path}`, 200, bench.at(path, "platform admin"));
    const { importing: isOpen } = told.typescript.json<{ importing: boolean }>();
    bench.compare.note(`${name}: ${path}`, isOpen === (status === 409) ? null : `importing ${isOpen}`);
  };

  for (const [n, kind] of ["import", "extension-sealed-products"].entries()) {
    const job = `job_importing_${n}`;
    await start(job, first, kind);
    for (const [status, told] of [
      ["queued", 409],
      ["running", 409],
      ["failed", 202],
      ["completed", 202],
    ] as const) {
      await becomes(job, status);
      await ask(`${kind} ${status}`, first, told);
    }
  }
  await becomes("job_importing_0", "running");
  await ask("a deferral while it is imported", first, 202, "merge-candidate-defer");
  await ask("another set", second, 202);
  await ask("blanks around it", ` ${first} `, 409);
  await becomes("job_importing_0", "completed");
  // Work of another kind on the set is no import of it.
  await start("job_importing_other", first, "reapply");
  await ask("a job of another kind", first, 202);
  await start("job_importing_nobody", unrecorded);
  await ask("a set without a record", unrecorded, 409);

  await onBoth(
    bench,
    `INSERT INTO ${batches} (batch_id, selection, budget, plan_fingerprint, preview, status, event_context)
     VALUES ('job_importing_batch', '{}', '{}', 'synthetic', '{}', 'queued', '{}')`,
  );
  const states = ["queued", "running", "failed", "completed"];
  for (const [ordinal, state] of states.entries())
    await onBoth(
      bench,
      `INSERT INTO ${units} (batch_id, scope_record_id, ordinal, plan, state) VALUES ('job_importing_batch', $1, $2, '{}', $3)`,
      [[first, second, third, fourth][ordinal], ordinal, state],
    );
  for (const [batch, open] of [
    ["queued", 409],
    ["running", 409],
    ["cancelled", 202],
    ["partial", 202],
  ] as const) {
    await onBoth(bench, `UPDATE ${batches} SET status = $1 WHERE batch_id = 'job_importing_batch'`, [batch]);
    await ask(`waits in a ${batch} batch`, first, open);
    await ask(`runs in a ${batch} batch`, second, open);
    await ask(`failed in a ${batch} batch`, third, 202);
    await ask(`was done in a ${batch} batch`, fourth, 202);
  }
  // Once the unit has its sync, only what that started is asked.
  await onBoth(bench, `UPDATE ${batches} SET status = 'running' WHERE batch_id = 'job_importing_batch'`);
  await start("job_importing_paid", second);
  await onBoth(
    bench,
    `UPDATE ${units} SET sync_run_id = 'job_importing_paid_run' WHERE batch_id = 'job_importing_batch' AND scope_record_id = $1`,
    [second],
  );
  await ask("its sync has an import", second, 409);
  await becomes("job_importing_paid", "completed");
  await ask("its sync has none any more", second, 202);

  await start("job_importing_shared", third);
  await onBoth(
    bench,
    `INSERT INTO catalog_scope_sync_state (scope_key, provider_key, unit_key, product_domain, scope_record_id,
       display_name, role, requirement, state, last_job_id)
     VALUES ('importing', 'tcgdex', 'synthetic', 'pokemon', $1, 'TCGdex', 'synthetic', 'optional', 'pending', 'job_importing_shared')`,
    [fourth],
  );
  for (const id of [third, fourth]) await ask("an import that two syncs share", id, 409);
  await becomes("job_importing_shared", "completed");
  for (const id of [third, fourth]) await ask("when that has ended", id, 202);
  await end();
}

/** Nor are observations whose cards are in such a set. */
export async function ofObservations(bench: Bench) {
  const { compare } = bench;
  const change = changing(bench);
  const { sets, start, becomes, end } = importing(bench);
  await sets();
  const { fresh, same, newSet } = observation;
  const held = [
    [fresh, first],
    [fresh, second],
    [fresh, third],
    [fresh, fourth],
    [fresh, unrecorded],
    [same, second],
  ] as const;
  for (const [n, [observationId, scopeRecordId]] of held.entries()) {
    const candidateId = `cmc_importing_${n}`;
    await onBoth(
      bench,
      `INSERT INTO catalog_merge_candidates (candidate_id, scope_record_id, identity_fingerprint, status, identity_json, promotion_intent)
       VALUES ($1, $2, $1, 'ready', '{}', 'create-catalog-item')`,
      [candidateId, scopeRecordId],
    );
    await onBoth(
      bench,
      `INSERT INTO catalog_merge_candidate_observations (candidate_id, observation_id, provider_key, external_key,
         source_record_hash, source_profile_key, source_profile_version, source_mapping_fingerprint, observed_at, added_at)
       VALUES ($1, $2, 'tcgdex', $2, 'h', 'cards', 'v1', 'f', now(), now())`,
      [candidateId, observationId],
    );
  }
  const confirmed = async (body: Readonly<Record<string, unknown>>) => {
    const looked = await change(`previewed: ${JSON.stringify(body)}`, 200, ["POST", preview], body);
    return { ...body, previewToken: looked.typescript.json<{ previewToken: string }>().previewToken };
  };
  const admit = (name: string, status: number, body: unknown) =>
    change(`while it is imported: ${name}`, status, ["POST", "/source-observations/bulk-promote/jobs"], body);
  const [both, other, filtered] = [
    await confirmed({ observationIds: [same, fresh] }),
    await confirmed({ observationIds: [newSet] }),
    await confirmed({ scope: { provider: "tcgdex", status: "observed" } }),
  ];
  for (const [n, id] of [second, first, third, fourth, unrecorded].entries()) {
    await start(`job_importing_${n}`, id);
    // One more set each time, in the order of their names.
    await admit(`${n + 1} sets`, 409, both);
  }
  await admit("a filter", 409, filtered);
  await admit("without what was confirmed", 409, { ...both, previewToken: "a" });
  await admit("a card of no such set", 202, other);
  const review = { observationIds: [fresh], reason: "a" };
  for (const path of ["bulk-defer/jobs", "bulk-reject/jobs"])
    await change(`while it is imported: ${path}`, 202, ["POST", `/source-observations/${path}`], review, {
      door: "back",
    });
  await kept(bench, "while it is imported", reviews);
  // A refusal ends its transaction, so nobody waits for the rows it had locked.
  await onBoth(bench, "UPDATE catalog_source_observations SET updated_at = updated_at WHERE observation_id = $1", [
    fresh,
  ]);
  for (const n of [0, 1, 2, 3, 4]) await becomes(`job_importing_${n}`, "completed");
  await admit("when it has ended", 202, both);
  await admit("a filter when it has ended", 202, filtered);
  await kept(bench, "when it has ended", reviews);
  compare.note("sets that are imported", both.previewToken && filtered.previewToken ? null : "had no token");
  await end();
}
