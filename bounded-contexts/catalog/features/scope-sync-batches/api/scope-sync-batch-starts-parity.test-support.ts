import { expect } from "vitest";
import {
  withPgTransaction,
  type PgPoolClient,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  all,
  asked,
  mirrored,
  others,
  servicesOf,
  under,
  until,
} from "../../source-observations/api/bulk-review-jobs-native-runner-parity.test-support";
import {
  PENDING,
  scopes,
  startProvider,
} from "../../source-observations/api/integration-jobs-native-runner-parity.test-support";
import { HISTORY, USAGE, paidOf } from "./scope-sync-batch-paid-parity.test-support";
import { requestsOf } from "./scope-sync-batch-requests-parity.test-support";

export const JOBS = "catalog_source_observation_integration_durable_jobs";
export const JOB_EVENTS = "catalog_source_observation_integration_job_events";
export const BATCHES = "catalog_scope_sync_batches";
export const UNITS = "catalog_scope_sync_batch_units";
export const STATE = "catalog_scope_sync_state";
export const LEASES = "catalog_sync_fanout_leases";
export const REQUESTS = "catalog_set_name_requests";
export const PARTS = "catalog_sealed_request_parts";
export const LINKS = ["catalog_set_name_request_run_links", "catalog_sealed_request_run_links"] as const;
export const SETS = "catalog_provider_scope_observations";
export const RECORDS = "catalog_scope_records";
export const TTL = 120_000;
export const WORKER = "scope-sync-worker";
const MAPPINGS = "catalog_provider_scope_mappings";
const CANDIDATES = "catalog_merge_candidates";

/** What a batch's operator allows, unless a case says otherwise. */
export const BUDGET = {
  maxScopesPerTurn: 1,
  defaultProviderConcurrency: 1,
  providerConcurrency: {},
  providerRequestLimits: {},
  creditedProviderRequestLimits: {},
  providerFailureThreshold: 3,
};

export type Pass = Readonly<{ receipt: () => Promise<string>; crash: () => Promise<void> }>;
/** With `lane`, where a stand-in for the providers is, the pass is the import lane's and begins with a batch's. */
export type Start = (
  input?: Readonly<{ owner?: string; variables?: Readonly<Record<string, string>>; lane?: string }>,
) => Pass;

const SET = "mtgjson:mtg:set:reference-data";
const PRINTS = "mtgjson:mtg:single-card:reference-data";
const CARDS = "scryfall:mtg:single-card:reference-data";
const POKEMON = "tcgdex:pokemon:single-card:source-observation-import";

const UNASKED = /"(usageCheckState|creditDiagnostic|degradedDiagnostic)": (?:null|"[^"]*")/gu;

/** What a batch and its scopes say. Times are only told as set or not, and a claim as how long it lasts. */
export const said = (db: PgQueryable, batch: string) =>
  all(
    db,
    `SELECT concat_ws(' ',b.status,CASE WHEN b.completed_at IS NOT NULL THEN 'ended' END,
        CASE WHEN b.updated_at>now()-interval '30 minutes' THEN 'told' END,'|',
        (SELECT string_agg(concat_ws(' ',u.scope_record_id,u.state,u.sync_run_id,u.attempt_count,u.error_message,u.claim_owner_id,
            CASE WHEN u.claimed_until>now() THEN 'until '||(ceil(extract(epoch FROM u.claimed_until-now())/60))||' min' END,
            CASE WHEN u.completed_at IS NOT NULL THEN 'ended' END),', ' ORDER BY u.ordinal)
          FROM ${UNITS} u WHERE u.batch_id=b.batch_id)) AS says
      FROM ${BATCHES} b WHERE b.batch_id=$1`,
    [batch],
  ).then((rows) => String(rows[0]!.says));

/** A scope of a batch that waits for its turn, with what `row` says of it instead. */
export type Waiting = Readonly<{
  of: JsonObject;
  providers?: readonly string[];
  row?: string;
  /** The units as the operator confirmed them. */
  confirmed?: readonly JsonObject[];
}>;

type World = Readonly<{
  raw: PgTransactionalPool;
  native: PgTransactionalPool;
  control: PgQueryable;
  inc: PgTransactionalPool;
  schemas: readonly [string, string];
  role: string;
  start: Start;
  note: (label: string, line: string) => void;
  /** The wakes of an import job since the last look. */
  heard: () => Promise<readonly string[]>;
}>;

/** The scopes that start: what is planned, skipped, joined and asked for, by both runtimes from the same rows. */
export async function startsOf({ raw, native, control, inc, schemas, role, start, note, heard }: World) {
  const { tables, copy: copyAll, elsewhere } = await mirrored(raw, inc, schemas);
  await copyAll();
  /** The tables a case changes, each before those that refer to it. */
  const changed = [
    ...[JOBS, JOB_EVENTS, STATE, BATCHES, UNITS, LEASES, MAPPINGS, CANDIDATES],
    ...[REQUESTS, PARTS, ...LINKS, SETS, RECORDS, HISTORY, USAGE],
  ];
  const [to, from] = schemas;
  const copy = () =>
    withPgTransaction(raw, async (db: PgPoolClient) => {
      await db.query(
        [...changed]
          .reverse()
          .map((table) => `DELETE FROM ${to}.${table}`)
          .join(";"),
      );
      for (const table of changed) {
        const { columns } = tables.find((one) => one.table === table)!;
        await db.query(
          `INSERT INTO ${to}.${table} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM ${from}.${table}`,
        );
      }
    });
  /** Jobs have ids of their own, so each is told by its place among them. */
  const named = async (db: PgQueryable) => {
    const ids = (await all(db, `SELECT job_id FROM ${JOBS} ORDER BY created_at,job_id`)).map((row) =>
      String(row.job_id),
    );
    return (text: string) => text.replace(/job_[0-9A-HJKMNP-TV-Z]{26}/gu, (id) => `job#${ids.indexOf(id) + 1}`);
  };
  const compared = [JOBS, JOB_EVENTS, STATE, BATCHES, UNITS, REQUESTS, ...LINKS];
  /** The incumbent keeps here what it hears of the credits, for which native does not ask. */
  const heardOnly = [HISTORY, USAGE];
  const ledger = () =>
    all(
      native,
      heardOnly.map((table) => `SELECT to_jsonb(kept)::text AS kept FROM ${table} kept`).join(" UNION ALL ") +
        " ORDER BY 1",
    );
  /** Everything a start may write, with every time told as what it follows. */
  const kept = async (db: PgQueryable) => {
    const told = (member: string, column: string) =>
      `e.snapshot->>'${member}'=to_char(j.${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    const name = await named(db);
    const times = "ARRAY['created_at','updated_at','started_at','completed_at','next_eligible_at']";
    const rows = {
      jobs: await all(
        db,
        `SELECT (to_jsonb(j)-${times})::text AS job,started_at IS NOT NULL AS started,completed_at>=created_at AS ended,
            updated_at=COALESCE(completed_at,created_at) AS moved_last,next_eligible_at IS NULL OR next_eligible_at<=created_at AS is_due
          FROM ${JOBS} j ORDER BY created_at,job_id`,
      ),
      events: await all(
        db,
        `SELECT (to_jsonb(e)-'created_at'-'snapshot')::text AS event,
            (e.snapshot-ARRAY['createdAt','updatedAt','startedAt','completedAt'])::text AS snapshot,
            ${told("createdAt", "created_at")} AS created,
            CASE WHEN e.snapshot->>'status'=j.status THEN ${told("updatedAt", "updated_at")} END AS updated,
            ${told("startedAt", "started_at")} AS started,${told("completedAt", "completed_at")} AS ended,
            e.snapshot->>'updatedAt'=e.snapshot->>'createdAt' AS is_first,e.created_at=j.created_at AS at_once
          FROM ${JOB_EVENTS} e JOIN ${JOBS} j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
      ),
      states: await scopes(db),
      batches: await all(db, `SELECT batch_id FROM ${BATCHES} ORDER BY 1`).then((batches) =>
        Promise.all(batches.map(({ batch_id: batch }) => said(db, String(batch)))),
      ),
      units: await all(
        db,
        `SELECT (to_jsonb(u)-'claimed_until'-'updated_at'-'completed_at')::text AS unit FROM ${UNITS} u ORDER BY batch_id,ordinal`,
      ),
      requests: await all(
        db,
        `SELECT (to_jsonb(r)-ARRAY['request_id','created_at','deadline','closed_at'])::text AS request,
            r.created_at>=j.created_at-interval '1 second' AS in_order,round(extract(epoch FROM r.deadline-now())/60) AS minutes,
            r.closed_at>now()-interval '1 minute' AS closed
          FROM ${REQUESTS} r JOIN ${JOBS} j USING (job_id) ORDER BY j.created_at,r.job_id,r.generation`,
      ),
      links: await all(
        db,
        LINKS.map((links) => `SELECT '${links}' AS links,sync_run_id,child_job_id FROM ${links}`).join(" UNION ALL ") +
          " ORDER BY 1,2",
      ),
      elsewhere: await elsewhere(db, [...compared, ...heardOnly]),
    };
    // Nobody asks here what is left of the credits: each runtime says so in its own way.
    for (const row of rows.jobs) row.job = String(row.job).replaceAll(UNASKED, '"$1": "not asked"');
    return JSON.parse(name(JSON.stringify(rows))) as typeof rows;
  };
  /** What a run came to: each of its imports as it was linked, and how the run stands. */
  const runs = async (db: PgQueryable) => {
    const name = await named(db);
    const rows = await all(
      db,
      `SELECT job_id||' '||status||COALESCE(' '||error_message,'')||': '||COALESCE((SELECT string_agg(concat_ws(' ',
            split_part(link->>'unitKey',':',1)||' '||split_part(link->>'unitKey',':',3),CASE link->>'syncRunLinkState' WHEN 'attached-to-child-payload' THEN 'asked' WHEN 'reused-settled-child-job' THEN 'skipped'
              WHEN 'reused-active-child-job' THEN 'joined' WHEN 'child-enqueue-failed' THEN 'refused' END,link->>'childJobId',
            link->>'errorMessage'),', ' ORDER BY place)
          FROM jsonb_array_elements(result->'childJobs') WITH ORDINALITY AS links(link,place)),'none') AS says
        FROM ${JOBS} WHERE job_kind='catalog-sync-scope' ORDER BY created_at DESC LIMIT 1`,
    );
    return rows.length ? name(String(rows[0]!.says)) : "no run";
  };

  const services = servicesOf(inc);
  /**
   * A turn of each from the same rows, which must leave and tell the same. With `lane` the incumbent has so many
   * whole turns of the import lane, where the extension''s requests have their own.
   */
  const turned = async (label: string, variables: Readonly<Record<string, string>> = {}, lane = 0) => {
    await copy();
    await heard();
    const before = await ledger();
    const ran = await start({ variables }).receipt();
    const woken = await heard();
    expect(await ledger(), label + ": ledger").toEqual(before);
    const isSet = Object.keys(variables).length > 0;
    const catalog = isSet ? under(variables, () => servicesOf(inc)) : services;
    const turn = { claimOwnerId: WORKER, claimTtlMs: TTL };
    let count = 0;
    for (let n = 0; n < lane; n += 1) count += await catalog.sourceObservations.processNextIntegrationJob(turn);
    if (!lane) count = await catalog.scopeSyncBatches.processNextScopeSyncBatch(turn);
    const told = await heard();
    const [one, other] = [await kept(native), await kept(inc)];
    for (const part of Object.keys(other) as (keyof typeof other)[])
      expect(one[part], `${label}: ${part}`).toEqual(other[part]);
    const [name, others_] = [await named(native), await named(inc)];
    expect(woken.map(name), label + ": wakes").toEqual(told.map(others_));
    expect(ran.split(" ").slice(0, 2), label).toEqual(["ran", String(count)]);
    expect(await all(native, "SELECT FROM " + LEASES), label).toEqual([]);
    note(label, `${ran} wakes ${woken.length} | ${await runs(native)}`);
    for (const { batch_id: batch } of await all(native, `SELECT batch_id FROM ${BATCHES} ORDER BY 1`))
      note(label + "-" + String(batch), name(await said(native, String(batch))));
  };

  const gone = async () => {
    for (const table of [...changed].reverse()) await inc.query("DELETE FROM " + table);
  };
  const placed = async (record: string, unit: string, given: JsonObject = {}) => {
    const mapping: JsonObject = {
      ...{
        mapping_id: `map_${record}_${unit}`,
        scope_record_id: record,
        provider_key: unit.split(":")[0]!,
        unit_key: unit,
      },
      ...{
        set_id: "tsp",
        set_name: "Time Spiral",
        confidence: "exact",
        review_status: "accepted",
        policy_version: "1",
      },
      ...{ updated_at: "2026-01-01T00:00:00.123456Z", ...given },
    };
    const columns = Object.keys(mapping).join(",");
    await inc.query(
      `INSERT INTO ${MAPPINGS} (${columns})
        SELECT ${columns} FROM jsonb_populate_record(NULL::${MAPPINGS},$1::text::jsonb)`,
      [JSON.stringify(mapping)],
    );
  };
  /** A Magic set that three units have. */
  const magic = async (record: string) => {
    await placed(record, SET, { set_id: "TSP" });
    await placed(record, PRINTS, { set_id: "TSP" });
    await placed(record, CARDS);
  };
  const scopeOf = (record: string, given: JsonObject = {}): JsonObject => ({
    ...{ scopeVersion: "catalog-sync-scope-v2", productDomain: "magic", productForm: null, languageCode: null },
    ...{ reference: { kind: "set", scopeRecordId: record }, providerParticipation: null, ...given },
  });
  /** A batch whose scopes wait for their turn, made this long ago. */
  const batch = async (
    id: string,
    waiting: readonly Waiting[],
    { budget = {}, again = false, age = "1 day", status = "queued" } = {},
  ) => {
    await inc.query(
      `INSERT INTO ${BATCHES} (batch_id,selection,budget,plan_fingerprint,preview,status,event_context,created_at,updated_at)
        VALUES ($1,'{}',$2,$1,$3,$4,$5,date_trunc('second',now())+interval '123456 microseconds'-$6::interval,'2026-01-01')`,
      [
        id,
        JSON.stringify({ ...BUDGET, ...budget }),
        JSON.stringify({ importAgain: again }),
        status,
        JSON.stringify(asked),
        age,
      ],
    );
    for (const [n, { of, providers = ["mtgjson", "scryfall"], row, confirmed }] of waiting.entries()) {
      const record = String((of.reference as JsonObject | undefined)?.scopeRecordId ?? "scope_unread");
      await inc.query(
        `INSERT INTO ${UNITS} (batch_id,scope_record_id,ordinal,plan,provider_keys,state,attempt_count,created_at,updated_at)
          VALUES ($1,$2,$3,$4,$5,'queued',0,'2026-01-01','2026-01-01')`,
        [
          id,
          record || "scope_unnamed",
          n,
          JSON.stringify({ scope: of, ...(confirmed && { participationPreview: { units: confirmed } }) }),
          providers,
        ],
      );
      if (row) await inc.query(`UPDATE ${UNITS} SET ${row} WHERE batch_id=$1 AND scope_record_id=$2`, [id, record]);
    }
  };
  /** Ends the imports under way as an import lane does that found nothing wrong. */
  const imported = async () => {
    await inc.query(
      `UPDATE ${JOBS} SET status='completed',progress='{"phase":"completed","completed":1,"total":1,"currentName":null,"status":null}',
          result='{"requested":1,"imported":4,"observed":5,"failed":0,"outcomes":[]}',started_at=created_at,completed_at=now(),updated_at=now()
        WHERE job_kind='import' AND status='queued'`,
    );
    await inc.query(`UPDATE ${STATE} SET state='settled' WHERE state='pending'`);
  };
  const tsp = scopeOf("scope_tsp");
  const cardsOnly = scopeOf("scope_tsp", { productForm: "single-card" });

  // A scope starts, waits for its imports and ends with them.
  await gone();
  await magic("scope_tsp");
  await batch("one", [{ of: tsp }]);
  await turned("b-started");
  await turned("b-waiting");
  await inc.query(`UPDATE ${UNITS} SET claim_owner_id=NULL,claimed_until=NULL`);
  await imported();
  await turned("b-ended");

  // What was imported is not imported again, unless there is a reason to.
  const without = async () => {
    await inc.query(`DELETE FROM ${UNITS}`);
    await inc.query(`DELETE FROM ${BATCHES}`);
  };
  /** One turn over a new batch of the scope after a change of the rows, which are then put back. */
  const briefly = async (label: string, change: string, of = tsp, more: Parameters<typeof batch>[2] = {}) => {
    for (const table of [JOBS, STATE, CANDIDATES]) {
      await inc.query(`DROP TABLE IF EXISTS aside_${table}`);
      await inc.query(`CREATE TABLE aside_${table} AS TABLE ${table}`);
    }
    if (change) await inc.query(change);
    await batch("next", [{ of }], more);
    await turned(label);
    await without();
    for (const table of [JOBS, STATE, CANDIDATES]) {
      await inc.query(`DELETE FROM ${table}`);
      await inc.query(`INSERT INTO ${table} TABLE aside_${table}`);
      await inc.query(`DROP TABLE aside_${table}`);
    }
  };
  await inc.query(`DELETE FROM ${UNITS}`);
  await inc.query(`DELETE FROM ${BATCHES}`);
  const ofCards = `unit_key='${CARDS}'`;
  const digest = "child_execution_scope=jsonb_set(child_execution_scope,'{profileContentDigest}','\"another\"')";
  await briefly("c-skipped", "");
  await briefly("c-own-form", "", cardsOnly);
  await briefly("c-own-language", "", scopeOf("scope_tsp", { productForm: "single-card", languageCode: "en" }));
  await briefly("c-new-content", `UPDATE ${STATE} SET ${digest} WHERE ${ofCards}`);
  await briefly(
    "c-no-digest",
    `UPDATE ${STATE} SET child_execution_scope=child_execution_scope-'profileContentDigest' WHERE ${ofCards}`,
  );
  await briefly(
    "c-new-mapping",
    `UPDATE ${STATE} SET child_execution_scope=child_execution_scope||'{"setName":"Another"}' WHERE ${ofCards}`,
  );
  await briefly("c-failed-since", `UPDATE ${STATE} SET state='failed' WHERE ${ofCards}`);
  await briefly(
    "c-pruned",
    `DELETE FROM ${JOBS} WHERE job_kind='catalog-sync-scope' OR payload->'scope'->>'ingestionUnitKey'='${CARDS}'`,
  );
  await briefly(
    "c-since-failed",
    `UPDATE ${JOBS} SET status='failed' WHERE payload->'scope'->>'ingestionUnitKey'='${CARDS}'`,
  );
  await briefly("c-of-another", `UPDATE ${JOBS} SET event_context='${JSON.stringify(others)}'`);
  const conflicted = (status: string) =>
    `INSERT INTO ${CANDIDATES} (candidate_id,scope_record_id,identity_fingerprint,status,identity_json,promotion_intent)
      VALUES ('mc_one','scope_tsp','one','${status}','{}','create-catalog-item')`;
  await briefly("c-conflicts", conflicted("has-conflicts"));
  await briefly("c-no-conflicts", conflicted("ready"));
  // A choice to import again counts from when it was made.
  await briefly("g-again", "", tsp, { again: true, age: "-1 second" });
  await briefly("g-since", "", tsp, { again: true });

  // Imports that are under way are joined, if they are the operator's own and ask for the same.
  await gone();
  await magic("scope_tsp");
  await batch("first", [{ of: tsp }]);
  await turned("j-first");
  await without();
  await briefly("j-run", "");
  await briefly("j-imports", "", cardsOnly);
  const working = (until_: string) =>
    `UPDATE ${JOBS} SET status='running',claim_owner_id='another',claimed_until=now()+interval '${until_}',started_at=created_at,attempt_count=1,
        progress=progress||'{"phase":"processing"}',updated_at=created_at
      WHERE payload->'scope'->>'ingestionUnitKey'='${CARDS}'`;
  await briefly("j-working", working("1 hour"), cardsOnly);
  await briefly("j-stale", working("-1 hour"), cardsOnly);
  await briefly("j-of-another", `UPDATE ${JOBS} SET event_context='${JSON.stringify(others)}'`);
  await briefly(
    "j-other-version",
    `UPDATE ${JOBS} SET payload=jsonb_set(payload,'{profileSnapshot,profileVersion}','"1"') WHERE job_kind='import'`,
    cardsOnly,
  );
  await briefly("j-again", "", tsp, { again: true });

  // A dead worker's scope is taken up again, with the run it had started if there is one.
  const dead = "state='running',attempt_count=1,claim_owner_id='dead',claimed_until=now()-interval '1 second'";
  await inc.query(`DELETE FROM ${UNITS}`);
  await inc.query(`DELETE FROM ${BATCHES}`);
  await batch("left", [{ of: tsp, row: dead }], { status: "running" });
  await turned("l-with-run");
  await gone();
  await magic("scope_tsp");
  await batch("left", [{ of: tsp, row: dead }], { status: "running" });
  await turned("l-without");
  await gone();

  // What may not start, and what is refused.
  await batch("bare", [{ of: tsp }]);
  await turned("r-unmapped");
  await gone();
  await batch("odd", [{ of: scopeOf("scope_tsp", { productDomain: "chess" }) }]);
  await turned("r-no-game");
  await gone();
  await batch("nameless", [{ of: scopeOf("scope_tsp", { productDomain: " " }) }]);
  await turned("r-nameless");
  await gone();
  await magic("scope_tsp");
  await batch("unnamed", [{ of: scopeOf("scope_tsp", { reference: { kind: "set", scopeRecordId: "" } }) }]);
  await turned("r-no-record");
  await gone();
  const stops: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    "r-one-provider": { CATALOG_INTEGRATION_IMPORTS_DISABLED: "scryfall" },
    "r-one-unit": { CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED: PRINTS },
    "r-read-only": { CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "read-only" },
  };
  for (const [label, variables] of Object.entries(stops)) {
    await magic("scope_tsp");
    await batch("stopped", [{ of: tsp }]);
    await turned(label, variables);
    if (label === "r-one-provider") {
      await imported();
      await turned(label + "-ended", variables);
    }
    await gone();
  }

  // One turn starts as many as the batch allows and its providers have room for.
  const sets = ["scope_a", "scope_b", "scope_c", "scope_d"];
  const several = async (budget: JsonObject, rows: readonly (string | undefined)[] = []) => {
    await gone();
    for (const record of sets) await magic(record);
    await batch(
      "several",
      sets.map((record, n) => ({ of: scopeOf(record), row: rows[n] })),
      { budget },
    );
  };
  await several({ maxScopesPerTurn: 3, defaultProviderConcurrency: 2 });
  await turned("t-room-for-two");
  await several({ maxScopesPerTurn: 4, defaultProviderConcurrency: 4, providerConcurrency: { scryfall: 1 } });
  await turned("t-room-of-one-provider");
  const ended = (state: string) => `state='${state}',completed_at=now()`;
  await several({ maxScopesPerTurn: 2, providerFailureThreshold: 1 }, [ended("failed")]);
  await turned("t-too-many-failures");
  await several({ maxScopesPerTurn: 1 }, [
    ended("cancelled"),
    "claim_owner_id='another',claimed_until=now()+interval '30 minutes'",
    "claim_owner_id='another',claimed_until=now()-interval '30 minutes'",
  ]);
  await turned("t-claimed");
  await several({ maxScopesPerTurn: 4 });
  await inc.query(`UPDATE ${BATCHES} SET status='cancelled'`);
  await turned("t-cancelled");
  await gone();
  await magic("scope_a");
  await magic("scope_b");
  await batch("newer", [{ of: scopeOf("scope_a") }], { age: "1 hour" });
  await batch("older", [{ of: scopeOf("scope_b") }], { age: "2 hours" });
  await turned("t-older-first");
  await gone();

  // Another game, whose cards come from one provider.
  await placed("scope_daa", POKEMON, {
    set_id: "swsh3",
    set_name: "Darkness Ablaze",
    language_coordinates: { languageCode: "en" },
  });
  const daa = scopeOf("scope_daa", { productDomain: "pokemon", languageCode: "en" });
  await batch("pokemon", [{ of: daa, providers: ["tcgdex"] }]);
  await turned("o-pokemon");
  await gone();

  await requestsOf({
    inc,
    native,
    raw,
    start,
    note,
    turned,
    gone,
    placed,
    magic,
    batch,
    without,
    scopeOf,
    copy,
    said,
    named,
  });

  const alone = async (label: string, pass: Promise<string> = start().receipt()) => {
    const receipt = await pass;
    const name = await named(native);
    const batches = await all(native, `SELECT batch_id FROM ${BATCHES} ORDER BY 1`);
    note(label, `${receipt} | ${await runs(native)}`);
    for (const { batch_id: id } of batches) note(`${label}-${String(id)}`, name(await said(native, String(id))));
  };
  const paying = await paidOf({ inc, turned, gone, placed, batch, scopeOf });

  // A scope that says nothing is refused in words for the operator.
  await batch("empty", [{ of: {} }]);
  await copy();
  await alone("u-empty");
  await gone();

  // Someone else is starting the same choice to import again: it is left to them, for as long as they have it.
  await magic("scope_tsp");
  await batch("again", [{ of: tsp }], { again: true });
  await copy();
  await start().receipt();
  const [{ key }] = (await all(
    native,
    `SELECT payload->>'idempotencyKey' AS key FROM ${JOBS} WHERE job_kind='catalog-sync-scope'`,
  )) as [{ key: string }];
  await copy();
  await native.query(
    `INSERT INTO ${LEASES} (lease_key,holder_id,expires_at) VALUES ($1,'another',now()+interval '30 minutes')`,
    ["catalog-fanout:" + key],
  );
  await alone("w-leased");
  await native.query(`UPDATE ${LEASES} SET expires_at=now()-interval '1 second'`);
  await native.query(`UPDATE ${UNITS} SET claimed_until=now()-interval '1 second'`);
  await alone("w-lapsed");
  expect(await all(native, "SELECT FROM " + LEASES)).toEqual([]);

  // However many scopes of a batch are left to somebody else, the next batch has its turn.
  await gone();
  for (const record of sets) await magic(record);
  const ofOthers = sets.slice(0, 3).map((record) => ({ of: scopeOf(record) }));
  await batch("theirs", ofOthers, {
    again: true,
    age: "2 days",
    budget: { maxScopesPerTurn: 3, defaultProviderConcurrency: 3 },
  });
  await copy();
  await start().receipt();
  const keys = await all(
    native,
    `SELECT payload->>'idempotencyKey' AS key FROM ${JOBS} WHERE job_kind='catalog-sync-scope'`,
  );
  expect(keys).toHaveLength(3);
  await inc.query(`UPDATE ${BATCHES} SET budget=budget||'{"maxScopesPerTurn":1}'`);
  await batch("ours", [{ of: scopeOf("scope_d") }]);
  await copy();
  await native.query(
    `INSERT INTO ${LEASES} (lease_key,holder_id,expires_at) SELECT 'catalog-fanout:'||key,'another',now()+interval '30 minutes' FROM unnest($1::text[]) key`,
    [keys.map(({ key: one }) => one)],
  );
  await alone("w-all-leased");
  await native.query("DELETE FROM " + LEASES);

  // A request for the extension that the database refuses to open keeps no scope waiting.
  await gone();
  await magic("scope_tsp");
  await batch("one", [{ of: tsp }]);
  await copy();
  await native.query(`REVOKE SELECT ON ${REQUESTS} FROM ${role}`);
  await alone("v-request-refused");
  await native.query(`GRANT SELECT ON ${REQUESTS} TO ${role}`);

  const hinder = (what: string) =>
    native.query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${what}; RETURN NEW; END$$;
      CREATE TRIGGER hinder BEFORE INSERT ON ${STATE} FOR EACH ROW EXECUTE FUNCTION hinder();
      GRANT EXECUTE ON FUNCTION hinder() TO ${role}`);
  const unhinder = () => native.query(`DROP TRIGGER hinder ON ${STATE}; DROP FUNCTION hinder()`);
  const asleep = async () =>
    (await raw.query("SELECT FROM pg_stat_activity WHERE usename=$1 AND wait_event='PgSleep'", [role])).rows.length > 0;
  const anew = async (row?: string) => {
    await gone();
    await magic("scope_tsp");
    await batch("one", [{ of: tsp, row }]);
    await copy();
  };

  // A worker that dies while it starts a scope leaves nothing behind.
  await anew();
  await hinder("PERFORM pg_sleep(30)");
  const killed = start({ owner: "dying-worker" });
  await until("a scope is being started", asleep);
  await killed.crash();
  await raw.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1", [role]);
  await until("its sessions ended", async () => !(await asleep()));
  await unhinder();
  await control.query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'");
  await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
  note("x-killed", `${await said(native, "one")} | ${await runs(native)}`);
  await alone("x-next");

  // What the database refuses leaves nothing either: the scope steps aside, and has failed after five times.
  await anew();
  await hinder("RAISE EXCEPTION 'no'");
  await alone("y-refused");
  await unhinder();
  await native.query(`UPDATE ${UNITS} SET claimed_until=now()-interval '1 second'`);
  await alone("y-next");
  await anew("attempt_count=4");
  await hinder("RAISE EXCEPTION 'no'");
  await alone("y-fifth");
  await unhinder();

  // A batch that is cancelled while one of its scopes starts stays cancelled.
  await anew();
  await hinder("PERFORM pg_sleep(1)");
  const starting = start().receipt();
  await until("a scope is being started", asleep);
  const cancelled = servicesOf(native).scopeSyncBatches.cancel({ batchId: "one", context: asked });
  await alone(
    "z-cancelled",
    starting.then(async (receipt) => (await cancelled, receipt)),
  );
  // And it imports nothing that is paid for, also what it asked for just before.
  await paying("one");
  await copy();
  const asking = start().receipt();
  await until("a paid scope is being started", asleep);
  const stopped = servicesOf(native).scopeSyncBatches.cancel({ batchId: "one", context: asked });
  await alone(
    "z-cancelled-paid",
    asking.then(async (receipt) => (await stopped, receipt)),
  );
  for (const { says } of await all(
    native,
    `SELECT concat_ws(' ',status,error_message) AS says FROM ${JOBS} WHERE job_kind='import'`,
  ))
    note("z-cancelled-paid-import", String(says));
  await unhinder();

  // The import lane sees to the batches before its jobs, so it takes the import that a scope just asked for. One that
  // may take none still does the first.
  const provider = await startProvider();
  try {
    for (const [label, variables] of Object.entries<Readonly<Record<string, string>>>({
      "q-lane": {},
      "q-lane-disabled": { CATALOG_INTEGRATION_WORKER_MODE: "disabled" },
    })) {
      await gone();
      await magic("scope_tsp");
      await batch("one", [{ of: cardsOnly }]);
      await copy();
      provider.heard();
      await alone(label, start({ variables, lane: provider.base }).receipt());
      const asked = provider.heard().length;
      for (const { says } of await all(
        native,
        `SELECT concat_ws(' ',status,attempt_count,error_message) AS says FROM ${JOBS} WHERE job_kind='import'`,
      ))
        note(label + "-import", `${String(says)} | asked ${asked}`);
      // Nothing is left that the lane would be asked for before the scope is looked at again.
      expect(await all(native, PENDING), label).toHaveLength(label === "q-lane" ? 0 : 1);
    }
  } finally {
    await provider.close();
  }
}
