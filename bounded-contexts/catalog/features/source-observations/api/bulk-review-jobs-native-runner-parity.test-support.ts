import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
} from "@chase-sets/bounded-context-runtime";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createS3ObjectStorage } from "@chase-sets/object-storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as catalogModule } from "../../../index";
import { createCatalogServices } from "../../../support/authoring-support/services";
import { counting } from "./worker-counts-parity.test-support";

const name = "catalog_bulk_review_jobs_runner_parity";
export const lane = "job:catalog.source-observation-bulk-jobs.lane-1";
export const secondLane = "job:catalog.source-observation-bulk-jobs.lane-2";
/** Both runtimes claim units as this worker, unless a case says otherwise. */
export const WORKER = "bulk-review-jobs-worker";
export const channels = ["platform_event_store_commits", "catalog_source_observation_durable_job_events"] as const;
export const roles = [
  "bulk_review_jobs_target_writer",
  "bulk_review_jobs_lease_writer",
  "bulk_review_jobs_terminal_writer",
] as const;
/** Each role's own schema, then the incumbent's three. */
export const schemas = [
  "bulk_review_jobs_native",
  "bulk_review_jobs_control",
  "bulk_review_jobs_terminals",
  "bulk_review_jobs_incumbent",
  "incumbent_control",
  "incumbent_terminals",
] as const;
export const JOBS = "catalog_source_observation_bulk_review_jobs";
export const JOB_EVENTS = "catalog_source_observation_bulk_review_job_events";
export const UNITS = "catalog_source_observation_bulk_review_work_units";
/** What the worker asks before it takes the host for a pass, as its registry of native jobs has it. */
export const PENDING =
  "SELECT 1 WHERE EXISTS (SELECT 1 FROM catalog_source_observation_bulk_review_work_units AS unit" +
  " JOIN catalog_source_observation_bulk_review_jobs AS job ON job.job_id = unit.job_id" +
  " WHERE job.status IN ('queued', 'running') AND job.job_kind IN ('reject', 'defer', 'promote', 'reapply'," +
  " 'merge-candidate-promote', 'merge-candidate-defer', 'merge-candidate-promote-application-v1')" +
  " AND ((unit.state = 'running' AND unit.claim_owner_id = 'parked:job:catalog.source-observation-bulk-jobs.lane-1')" +
  " OR ((unit.state = 'queued' OR (unit.state = 'running' AND unit.claimed_until <= now()))" +
  " AND (job.status = 'queued' OR unit.job_id NOT IN (SELECT job_id FROM catalog_source_observation_bulk_review_work_units" +
  " WHERE state = 'queued' AND attempt_count > 0 AND updated_at > now()" +
  " - LEAST(60000, 1000 * power(2, LEAST(attempt_count - 1, 10))) * interval '1 millisecond')))))" +
  " OR EXISTS (SELECT 1 FROM catalog_source_observation_bulk_review_jobs AS job WHERE job.status IN ('queued', 'running')" +
  " AND job.job_kind IN ('reject', 'defer', 'promote', 'reapply'," +
  " 'merge-candidate-promote', 'merge-candidate-defer', 'merge-candidate-promote-application-v1')" +
  " AND (job.claimed_until IS NULL OR job.claimed_until <= now()) AND job.created_at <= now() - interval '5 minutes'" +
  " AND NOT EXISTS (SELECT 1 FROM catalog_source_observation_bulk_review_work_units AS unit WHERE unit.job_id = job.job_id" +
  " AND unit.state NOT IN ('completed', 'failed', 'skipped')))";

export function configuration() {
  const url = process.env.CATALOG_BULK_REVIEW_JOBS_RUNNER_URL,
    marker = process.env.CATALOG_BULK_REVIEW_JOBS_RUNNER_MARKER,
    binary = process.env.CATALOG_BULK_REVIEW_JOBS_RUNNER_BINARY,
    // The program that makes a picture's sizes, which only promotions need.
    maker = process.env.CATALOG_BULK_REVIEW_JOBS_RUNNER_PICTURE_MAKER ?? "",
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_BULK_REVIEW_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_bulk_review_jobs_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_bulk_review_jobs_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary) ||
    (maker && !isAbsolute(maker))
  )
    throw new Error("invalid catalog bulk review jobs runner fixture");
  return { url: u, marker, binary, maker, major: Number(major) };
}

export function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

export async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "catalog-bulk-review-jobs-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      // No statement may read a time in the session's zone.
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [native, control, terminals, inc, otherControl, otherTerminals] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Catalog's whole deployed schema, its migrations included.
  // One migration looks for this table's columns in every schema, so the first copy's is out of sight for the second.
  const seen = "catalog_tcgplayer_automation_domain_rate_limits";
  await bootstrapContextDatabase(catalogModule, native);
  await native.query(`ALTER TABLE ${seen} RENAME TO ${seen}_aside`);
  await bootstrapContextDatabase(catalogModule, inc);
  await native.query(`ALTER TABLE ${seen}_aside RENAME TO ${seen}`);
  // The functions its indexes call find each other in public, where a deployment has them.
  const functions = await all(
    inc,
    "SELECT pg_get_functiondef(oid) AS made FROM pg_proc WHERE pronamespace=current_schema()::regnamespace AND proconfig::text LIKE '%public%' ORDER BY oid",
  );
  for (const { made } of functions) await raw.query(String(made).replaceAll(schemas[3] + ".", "public."));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The requests that may have reserved an item's category have their terminals in Marketplace.
  for (const db of [terminals, otherTerminals]) {
    await db.query(composeModuleSchemaSql({ schemaSql: "" }));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await db.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
    await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  }
  // The lane reads the observations' rows and which send window a job was asked in, keeps
  // its jobs and units, and appends to the streams of what it reviews. A promotion reads what
  // an item is authored and named from, and holds the profiles as they are.
  await native.query(`GRANT SELECT ON catalog_source_observations,catalog_provider_send_job_bindings TO bulk_review_jobs_target_writer;
        GRANT SELECT ON catalog_scope_records,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_group_generations,event_projection_blocked_streams TO bulk_review_jobs_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_sync_fanout_leases,catalog_source_observation_alias_candidates TO bulk_review_jobs_target_writer;
        GRANT SELECT ON catalog_dimensions,catalog_fields,catalog_components,catalog_blueprints,catalog_categories,catalog_admin_category_list_pages,catalog_reference_types,catalog_reference_records,catalog_admin_catalog_item_list_pages,catalog_admin_catalog_item_detail_pages,catalog_items,catalog_external_product_references,catalog_external_catalog_item_references,catalog_display_templates,catalog_item_aliases,catalog_reference_record_aliases TO bulk_review_jobs_target_writer;
        GRANT SELECT,UPDATE ON catalog_provider_integration_profile_versions,event_owner_stream_reservations TO bulk_review_jobs_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_owner_stream_invalidations TO bulk_review_jobs_target_writer;
        GRANT SELECT,UPDATE ON ${JOBS},${UNITS} TO bulk_review_jobs_target_writer;
        GRANT SELECT,INSERT ON ${JOB_EVENTS},event_store_events TO bulk_review_jobs_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO bulk_review_jobs_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO bulk_review_jobs_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO bulk_review_jobs_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO bulk_review_jobs_lease_writer`);
  await terminals.query(`GRANT SELECT ON event_configuration_store_identity TO bulk_review_jobs_terminal_writer;
        GRANT SELECT,UPDATE ON event_request_terminals TO bulk_review_jobs_terminal_writer`);
  return { native, control, terminals, inc, otherControl, otherTerminals, passwords };
}

/** What the incumbent's side holds, which each case is made of before the native side is given a copy. */
export async function mirrored(
  raw: PgTransactionalPool,
  inc: PgQueryable,
  [to, from]: readonly [string, string] = [schemas[0], schemas[3]],
) {
  const tables = (await all(
    inc,
    `SELECT c.relname AS table,string_agg(quote_ident(a.attname),',' ORDER BY a.attnum) AS columns FROM pg_class c
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
      WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' GROUP BY 1 ORDER BY 1`,
  )) as { table: string; columns: string }[];
  /** Statements on the incumbent's side that no trigger or reference of a table has a say in. */
  const plainly = (sql: string, values: readonly unknown[] = []) =>
    withPgTransaction(raw, async (db) => {
      await db.query("SET LOCAL session_replication_role=replica");
      await db.query("SET LOCAL search_path TO " + from);
      await db.query(sql, values);
    });
  const copy = () =>
    withPgTransaction(raw, async (db) => {
      await db.query("SET LOCAL session_replication_role=replica");
      await db.query(`TRUNCATE ${tables.map(({ table }) => `${to}."${table}"`).join(",")}`);
      for (const { table, columns } of tables)
        await db.query(
          `INSERT INTO ${to}."${table}" (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM ${from}."${table}"`,
        );
      await db.query(
        "SELECT setval(format('%I.%I',$2::text,sequencename)::regclass,COALESCE(last_value,1),last_value IS NOT NULL) FROM pg_sequences WHERE schemaname=$1",
        [from, to],
      );
    });
  /** Every row of the tables that are not compared by name: a lane that wrote anywhere else would show. */
  const elsewhere = (db: PgQueryable, compared: readonly string[]) =>
    all(
      db,
      tables
        .filter(({ table }) => !compared.includes(table))
        .map(
          ({ table }) =>
            `SELECT '${table}' AS name,md5(string_agg(whole_row::text,'|' ORDER BY whole_row::text)) AS digest FROM "${table}" whole_row`,
        )
        .join(" UNION ALL ") + " ORDER BY name",
    );
  return { tables, plainly, copy, elsewhere };
}

/** What both runtimes count. */
export const counts = counting();
export const servicesOf = (target: PgTransactionalPool, ports: Parameters<typeof createCatalogServices>[1] = {}) =>
  createCatalogServices(createProjectionAwarePool(target), { sourceObservationTelemetry: counts.telemetry, ...ports });
export type Services = ReturnType<typeof servicesOf>;
/** What is made while the process has these settings. */
export function under<T>(settings: Readonly<Record<string, string>>, make: () => T): T {
  const before = Object.keys(settings).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, settings);
  try {
    return make();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The worker's own runner of a lane, over these services. */
function incumbent(catalog: Services, workerId: string, name: string, lanes: number) {
  const runners = catalogModule.workerJobFactories.createCatalogBulkJobRunners({
    services: { catalog },
    config: {
      workerId,
      leaseTtlMs: 30_000,
      sourceObservationBulkJobLaneCount: lanes,
      sourceObservationBulkJobWorkflowMaxActiveClaims: lanes,
      sourceObservationBulkJobMaxActiveClaimsPerJob: lanes,
      sourceObservationIntegrationJobLaneCount: 1,
      sourceObservationIntegrationJobWorkflowMaxActiveClaims: 1,
      sourceObservationIntegrationJobMaxActiveClaimsPerJob: 1,
      catalogAuthoringBulkJobLaneCount: 1,
      catalogAuthoringBulkJobWorkflowMaxActiveClaims: 1,
      catalogAuthoringBulkJobMaxActiveClaimsPerJob: 1,
    },
  } as never);
  const found = runners.filter((runner) => runner.name === name);
  expect(found.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return found[0]!;
}

/**
 * The incumbent, until its lane is idle, as the worker keeps it running. A turn that gives its unit back
 * processed none, and the next takes it again.
 */
export async function drained(
  catalog: Services,
  plane: PgTransactionalPool,
  {
    worker = WORKER,
    signal,
    name = lane,
    lanes = 1,
  }: { worker?: string; signal?: AbortSignal; name?: string; lanes?: number } = {},
) {
  const runner = incumbent(catalog, worker, name, lanes);
  for (let processed = 0, idle = 0; ; ) {
    const turn = await tryRunWithRenewedLease(
      createPostgresWorkerLeasePort(plane),
      { leaseName: "job:" + name, ownerId: worker, ttlMs: 30_000, renewIntervalMs: 1_500, signal },
      (context) => runner.runOnce(context),
    );
    if (!turn.acquired) return "contended";
    idle = turn.result.processed === 0 ? idle + 1 : 0;
    if (idle > 5) return `processed ${processed}`;
    processed += turn.result.processed;
  }
}

/** Native passes until one finds nothing to do, as the host keeps making them. */
export async function worked(probe: () => Promise<string>) {
  const sum = [0, 0, 0, 0];
  for (;;) {
    const receipt = await probe();
    const counts = /^ran (\d+) (\d+) (\d+) (\d+)$/u.exec(receipt)?.slice(1).map(Number);
    if (!counts) return receipt;
    if (!counts.some(Boolean)) return "ran " + sum.join(" ");
    counts.forEach((count, i) => (sum[i]! += count));
  }
}

export async function until(what: string, met: () => Promise<boolean>) {
  for (let tries = 0; !(await met()); tries++) {
    if (tries > 2_000) throw new Error("it never came to " + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The statement and values with which another appends to a stream that is there. */
export const moving = (streamId: string, eventType: string, payload: JsonObject, eventId: string) =>
  [
    `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
      INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
      SELECT $4,$1,moved.current_version,'tnt_other',e.stream_context_name,e.stream_category,$2,$3::text::jsonb,e.recorded_at,e.recorded_at,'usr_other','acc_other'
        FROM moved JOIN event_store_events e ON e.stream_id=$1 AND e.stream_version=moved.current_version-1`,
    [streamId, eventType, JSON.stringify(payload), eventId],
  ] as const;

/** What gets in the way of a pass, and what a case waits for before it does. */
export function disturbances(raw: PgTransactionalPool, role: string = roles[0], table = UNITS) {
  const busy = async (where: string) =>
    (await raw.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${where}`)).rows.length > 0;
  const asleep = () => busy("wait_event='PgSleep'");
  const ended = (db: PgQueryable, job: string, count: number) =>
    until("ended units", async () => {
      const sql = `SELECT count(*)::int AS n FROM ${table} WHERE job_id=$1 AND completed_at IS NOT NULL`;
      return Number((await all(db, sql, [job]))[0]?.n) >= count;
    });
  /** Each row that statements store in, or change of, this table does this first. */
  const hinder = async (how: string, dbs: readonly PgQueryable[], on = "INSERT ON event_store_events") => {
    for (const db of dbs)
      await db.query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NEW; END$$;
        CREATE TRIGGER hinder BEFORE ${on} FOR EACH ROW EXECUTE FUNCTION hinder()`);
  };
  const unhinder = async (dbs: readonly PgQueryable[]) => {
    for (const db of dbs) await db.query("DROP FUNCTION hinder() CASCADE");
  };
  /** A pass that comes to wait for what another transaction does, and goes on once that is done. */
  const against = async (
    db: PgTransactionalPool,
    sql: string,
    values: readonly unknown[],
    pass: () => Promise<string>,
  ) => {
    const other = await db.connect();
    try {
      await other.query("BEGIN");
      await other.query(sql, values);
      const receipt = pass();
      await until("a statement that waits", () => busy("wait_event_type='Lock'"));
      await other.query("COMMIT");
      return await receipt;
    } catch (error) {
      await other.query("ROLLBACK");
      throw error;
    } finally {
      other.release();
    }
  };
  /** Whether the native lane has a session. */
  const working = () => busy(`usename='${role}'`);
  return { busy, asleep, working, ended, hinder, unhinder, against };
}

export const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
export const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
export const jobs = (db: PgQueryable, table = JOBS) =>
  all(
    db,
    `SELECT job_id,job_kind,status,payload::text AS payload,progress::text AS progress,result::text AS result,error_message,
        event_context::text AS event_context,claim_owner_id,CASE WHEN claimed_until IS NOT NULL THEN 'claimed' END AS claimed,
        attempt_count,created_at::text AS created_at,next_eligible_at::text AS next_eligible_at,
        started_at>=created_at AS started,completed_at>=COALESCE(started_at,created_at) AS ended,
        updated_at>=COALESCE(completed_at,updated_at) AS moved_last,updated_at>now()-interval '10 minutes' AS recent
        FROM ${table} j ORDER BY j.created_at,job_id`,
  );
export const units = (db: PgQueryable, table = UNITS) =>
  all(
    db,
    `SELECT job_id,unit_id,unit_kind,state,payload::text AS payload,result::text AS result,error_message,claim_owner_id,
        CASE WHEN claimed_until IS NOT NULL THEN 'claimed' END AS claimed,CASE WHEN claim_token IS NOT NULL THEN 'taken' END AS taken,
        state='running' OR (claimed_until IS NULL AND claim_token IS NULL) AS freed,attempt_count,created_at::text AS created_at,
        completed_at>=created_at AS ended,updated_at=COALESCE(completed_at,updated_at) AS moved_last
        FROM ${table} ORDER BY job_id,unit_id`,
  );
// What a job's readers were told.
export const told = (db: PgQueryable, table = JOBS, tableOfEvents = JOB_EVENTS) =>
  all(
    db,
    `SELECT e.job_id,e.event_name,(e.snapshot-'updatedAt'-'startedAt'-'completedAt')::text AS snapshot,
        (e.snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',e.created_at) AS at_once,
        (e.snapshot->>'startedAt')::timestamptz=date_trunc('milliseconds',j.started_at) AS started,
        (e.snapshot->>'completedAt')::timestamptz=date_trunc('milliseconds',j.completed_at) AS ended
        FROM ${tableOfEvents} e JOIN ${table} j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
  );
export const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval
        FROM platform_scheduled_runners ORDER BY 1`,
  );

/** What a provider answers for one address: a picture unless it says otherwise. */
export type Answer = Readonly<{
  status?: number;
  type?: string;
  body?: Uint8Array;
  /** Another address it sends the asker on to. */
  to?: string;
  /** What it waits for before it answers. */
  held?: () => Promise<unknown>;
  /** It hangs up instead of answering. */
  dropped?: boolean;
  /** It sends the first byte of the picture and no more. */
  stalled?: boolean;
}>;
const BUCKET = "fixture-bucket";
const PUBLIC_URL = "https://pictures.fixture.invalid/assets/";

/**
 * The providers' picture hosts and the bucket Catalog keeps its pictures in, on this machine and for one of the
 * two runtimes. What a provider has at `https://host/path` is at `<here>/host/path`, and it sends the asker on to
 * an address as a provider does.
 */
export async function startPictures(answers: ReadonlyMap<string, Answer>) {
  const asks: string[] = [];
  const objects = new Map<string, { type: string; cache: string; access: string; body: Buffer }>();
  const bucket = { refuses: false };
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      const said = (name: string) => String(request.headers[name] ?? "");
      const path = decodeURIComponent((request.url ?? "/").slice(1));
      const end = (status: number, headers: Record<string, string> = {}, body: Uint8Array = Buffer.alloc(0)) =>
        response.writeHead(status, { ...headers, "Content-Length": body.length, Connection: "close" }).end(body);
      if (path.startsWith(BUCKET + "/")) {
        const key = path.slice(BUCKET.length + 1).split("?")[0]!;
        const kept = objects.get(key);
        if (bucket.refuses) end(403);
        else if (request.method === "GET") end(kept ? 200 : 404, kept && { "Content-Type": kept.type }, kept?.body);
        else {
          const [type, cache, access] = [said("content-type"), said("cache-control"), said("x-amz-acl")];
          objects.set(key, { type, cache, access, body: Buffer.concat(parts) });
          end(200);
        }
        return;
      }
      const address = "https://" + path;
      asks.push(`${said("accept")} ${address}`);
      const answer = answers.get(address) ?? { status: 404 };
      const headers = {
        ...(answer.type && { "Content-Type": answer.type }),
        ...(answer.to && { Location: answer.to }),
      };
      void Promise.resolve(answer.held?.()).then(() => {
        if (answer.stalled)
          response.writeHead(200, { ...headers, "Content-Length": 2, Connection: "close" }).write("x");
        else if (answer.dropped) response.destroy();
        else end(answer.status ?? 200, headers, answer.body);
      });
    });
  });
  const here = () => "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    asks,
    objects,
    bucket,
    /** What it keeps, by hash. */
    kept: () =>
      [...objects]
        .map(([key, { body, ...rest }]) => ({ key, ...rest, hash: createHash("sha256").update(body).digest("hex") }))
        .sort((one, other) => (one.key < other.key ? -1 : 1)),
    /** The studio of a native lane that makes its pictures with these. */
    studio: (maker: string, library: string) => ({
      maker,
      library,
      here: here(),
      bucket: BUCKET,
      publicUrl: PUBLIC_URL,
    }),
    storage: createS3ObjectStorage({
      bucket: BUCKET,
      region: "fixture",
      publicBaseUrl: PUBLIC_URL,
      endpoint: here(),
      forcePathStyle: true,
      accessKeyId: "fixture",
      secretAccessKey: "fixture",
    }),
    address: (url: string) => url.replace("https:/", here()),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export type ProbeInput = {
  interval?: number;
  owner?: string;
  windows?: boolean;
  hosted?: boolean;
  settings?: Record<string, string>;
  pictures?: Record<string, string>;
  /** Which lane has a pass, the first unless it says so, or both at once in one process. */
  lane?: 1 | 2 | 12;
  /** How many units may be claimed at a time, in all and of one job. */
  claims?: readonly [number, number];
  /** How far behind a reader of a set's cards is at each read, which is the last one again after the last. */
  behind?: readonly number[];
};
export type Pass = Readonly<{
  receipt: () => Promise<string>;
  /** Tells it that its worker is stopping. */
  stop: () => void;
  /** Kills it, as when its machine is lost. */
  crash: () => Promise<void>;
}>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

export async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (start: (input?: ProbeInput) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-bulk-review-jobs-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, terminals] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const start = (input: ProbeInput = {}): Pass => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 75_000,
          windowsHide: true,
        });
        counts.hear(proc);
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 64) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        // It may end before it reads all it is told.
        proc.stdin.on("error", () => {});
        const told = {
          ...{ target, control, terminals, wakes: true, marker: config.marker, interval: 1, owner: WORKER },
          // Through what a host calls, which knows no window.
          hosted: !input.windows,
          ...input,
        };
        proc.stdin.write(JSON.stringify(told) + "\n");
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("catalog bulk review jobs runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
            return receipt;
          },
          stop: () => void proc.stdin.write("stop\n"),
          crash: async () => {
            proc.kill("SIGKILL");
            expect(await done).toBe(false);
          },
        };
      };
      // A host cannot run the lane where a provider send window may be armed.
      await copyFile(cert.caA, fixtureCaPath(dir));
      expect(await start({ hosted: true, windows: true }).receipt()).toBe("settings refused");
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await start().receipt()).toBe("session refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const others = {
  tenantId: "tnt_other",
  audit: { performedByUserId: "usr_other", forAccountId: "acc_other" },
} as EventStoreContext;
// What the lane appends carries the context its job was asked in.
export const asked = {
  tenantId: "tnt_bulk_review_fixture",
  audit: { performedByUserId: "usr_asker", forAccountId: "acc_asker" },
  trace: {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
    parentSpanId: "53995c3f42cd8ad8",
    traceState: "fixture=1",
  },
} as EventStoreContext;
