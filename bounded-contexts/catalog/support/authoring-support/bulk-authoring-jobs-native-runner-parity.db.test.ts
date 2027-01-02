import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
  drainLocalProjectionHandlerSets,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  ownerPredicateKey,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as catalogModule } from "../../index";
import { createCatalogBulkJobRunners } from "../runtime-support/worker-jobs";
import type { CatalogAuthoringBulkJobKind } from "./bulk-authoring-jobs";
import { createCatalogServices } from "./services";

const name = "catalog_authoring_jobs_runner_parity";
const lane = "job:catalog.authoring-bulk-jobs.lane-1";
/** Both runtimes claim jobs as this worker, unless a case says otherwise. */
const WORKER = "authoring-jobs-worker";
const channels = ["platform_event_store_commits", "durable_job_events"] as const;
const roles = [
  "authoring_jobs_target_writer",
  "authoring_jobs_lease_writer",
  "authoring_jobs_terminal_writer",
] as const;
/** Each role's own schema, then the incumbent's three. */
const schemas = [
  "authoring_jobs_native",
  "authoring_jobs_control",
  "authoring_jobs_terminals",
  "authoring_jobs_incumbent",
  "incumbent_control",
  "incumbent_terminals",
] as const;

function configuration() {
  const url = process.env.CATALOG_AUTHORING_JOBS_RUNNER_URL,
    marker = process.env.CATALOG_AUTHORING_JOBS_RUNNER_MARKER,
    binary = process.env.CATALOG_AUTHORING_JOBS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_AUTHORING_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_authoring_jobs_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_authoring_jobs_runner_parity$/u.test(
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
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid catalog authoring jobs runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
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

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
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
          [name, "catalog-authoring-jobs-runner-parity:" + marker, roles, major],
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
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The requests that may have reserved an item's category have their terminals in Marketplace.
  for (const db of [terminals, otherTerminals]) {
    await db.query(composeModuleSchemaSql({ schemaSql: "" }));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await db.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
    await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  }
  // The lane reads the records' own rows and what an item's display identity is
  // resolved from, keeps its jobs and units, and appends to the records' streams.
  await native.query(`GRANT SELECT ON catalog_dimensions,catalog_fields,catalog_components,catalog_blueprints,catalog_admin_category_list_pages,catalog_reference_types,catalog_reference_records,catalog_admin_catalog_item_list_pages,catalog_admin_catalog_item_detail_pages,catalog_items,catalog_external_product_references,catalog_external_catalog_item_references,catalog_display_templates,catalog_item_aliases,catalog_reference_record_aliases TO authoring_jobs_target_writer;
        GRANT SELECT ON catalog_product_measure_profiles TO authoring_jobs_target_writer;
        GRANT SELECT,UPDATE ON catalog_item_display_identities,catalog_authoring_bulk_jobs,event_owner_stream_reservations TO authoring_jobs_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_authoring_bulk_work_units TO authoring_jobs_target_writer;
        GRANT SELECT,INSERT ON catalog_authoring_bulk_job_events,event_store_events TO authoring_jobs_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO authoring_jobs_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO authoring_jobs_target_writer`);
  await terminals.query(`GRANT SELECT ON event_configuration_store_identity TO authoring_jobs_terminal_writer;
        GRANT SELECT,UPDATE ON event_request_terminals TO authoring_jobs_terminal_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO authoring_jobs_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO authoring_jobs_lease_writer`);
  return { native, control, terminals, inc, otherControl, otherTerminals, passwords };
}

const servicesOf = (target: PgTransactionalPool, terminals: PgTransactionalPool) =>
  createCatalogServices(createProjectionAwarePool(target), { pricingPredicateConsumerPool: terminals });

/** The worker's own runner of the lane, over these services. */
function incumbent(catalog: ReturnType<typeof servicesOf>, workerId: string) {
  const runners = createCatalogBulkJobRunners({
    services: { catalog },
    config: {
      workerId,
      leaseTtlMs: 30_000,
      sourceObservationBulkJobLaneCount: 1,
      sourceObservationBulkJobWorkflowMaxActiveClaims: 1,
      sourceObservationBulkJobMaxActiveClaimsPerJob: 1,
      sourceObservationIntegrationJobWorkflowMaxActiveClaims: 1,
      sourceObservationIntegrationJobMaxActiveClaimsPerJob: 1,
      catalogAuthoringBulkJobWorkflowMaxActiveClaims: 1,
      catalogAuthoringBulkJobMaxActiveClaimsPerJob: 1,
    },
  } as never);
  const found = runners.filter((runner) => runner.name === lane);
  expect(found.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return found[0]!;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
/** The kinds whose jobs are served a unit at a time. The others are served whole. */
const PUBLISH = "catalog.authoring.items.publish";
const REMOVE = "catalog.authoring.items.remove-drafts";
/** What the worker asks before it takes the host for a pass, as its registry of native jobs has it. */
const PENDING =
  "SELECT 1 WHERE EXISTS (SELECT 1 FROM catalog_authoring_bulk_jobs WHERE job_kind IN ('catalog.authoring.dimensions.lifecycle'," +
  " 'catalog.authoring.fields.lifecycle', 'catalog.authoring.components.lifecycle', 'catalog.authoring.blueprints.lifecycle'," +
  " 'catalog.authoring.categories.lifecycle', 'catalog.authoring.reference-types.lifecycle'," +
  " 'catalog.authoring.reference-records.lifecycle', 'catalog.authoring.items.lifecycle', 'catalog.authoring.items.edit')" +
  " AND ((status = 'running' AND claim_owner_id IN ('parked:job:catalog.authoring-bulk-jobs.lane-1'," +
  " 'parked:job:catalog.authoring-bulk-jobs.lane-1~last'))" +
  " OR ((status = 'queued' OR (status = 'running' AND claimed_until <= now())) AND next_eligible_at <= now())))" +
  " OR EXISTS (SELECT 1 FROM catalog_authoring_bulk_work_units AS unit" +
  " JOIN catalog_authoring_bulk_jobs AS job ON job.job_id = unit.job_id WHERE job.status IN ('queued', 'running')" +
  " AND job.job_kind IN ('catalog.authoring.items.publish', 'catalog.authoring.items.remove-drafts')" +
  " AND ((unit.state = 'running' AND unit.claim_owner_id = 'parked:job:catalog.authoring-bulk-jobs.lane-1')" +
  " OR (unit.state = 'queued' OR (unit.state = 'running' AND unit.claimed_until <= now()))))" +
  // A job no unit is left to end, once it is old enough for a pass to end it.
  " OR EXISTS (SELECT 1 FROM catalog_authoring_bulk_jobs AS job WHERE job.status IN ('queued', 'running')" +
  " AND job.job_kind IN ('catalog.authoring.items.publish', 'catalog.authoring.items.remove-drafts')" +
  " AND (job.claimed_until IS NULL OR job.claimed_until <= now()) AND job.created_at <= now() - interval '5 minutes'" +
  " AND NOT EXISTS (SELECT 1 FROM catalog_authoring_bulk_work_units AS unit WHERE unit.job_id = job.job_id" +
  " AND unit.state NOT IN ('completed', 'failed', 'skipped')))";
// An item published under a name that was resolved again just before says when that was.
const RESOLVED_AGAIN =
  "event_type='catalog.catalog-item.display-identity-resolved' AND performed_by_user_id='usr_asker' AND (payload->>'resolvedAt')::timestamptz>now()-interval '10 minutes'";
// Every column of the events but the ids and times of the lane's own, and the
// order it appended those in.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        CASE WHEN ${RESOLVED_AGAIN} THEN jsonb_set(payload,'{resolvedAt}','"again"') ELSE payload END::text AS payload,
        CASE WHEN ${RESOLVED_AGAIN} THEN payload->>'resolvedAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}000Z$' END AS resolved_form,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        CASE WHEN performed_by_user_id<>'usr_asker' THEN event_id END AS event_id,
        event_id ~ '^evt_(moved_\\d+|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        row_number() OVER (PARTITION BY performed_by_user_id ORDER BY global_position) AS turn,
        performed_by_user_id<>'usr_asker' OR recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY stream_id,stream_version`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
const jobs = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id,job_kind,status,payload::text AS payload,progress::text AS progress,result::text AS result,error_message,
        event_context::text AS event_context,claim_owner_id,CASE WHEN claimed_until IS NOT NULL THEN 'claimed' END AS claimed,
        claimed_until IS NULL OR status='running' AS freed,attempt_count,created_at::text AS created_at,
        CASE WHEN next_eligible_at=created_at THEN 'at once' WHEN attempt_count=1 THEN (next_eligible_at-started_at)::text
          ELSE 'beyond the claim '||(next_eligible_at>started_at+interval '121 seconds')::text END AS waits,
        started_at>=created_at AS started,completed_at>=COALESCE(started_at,created_at) AS ended,
        updated_at=COALESCE(completed_at,updated_at) AS moved_last,updated_at>now()-interval '10 minutes' AS recent
        FROM catalog_authoring_bulk_jobs ORDER BY catalog_authoring_bulk_jobs.created_at,job_id`,
  );
const units = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id,unit_id,unit_kind,state,payload::text AS payload,result::text AS result,error_message,claim_owner_id,
        CASE WHEN claimed_until IS NOT NULL THEN 'claimed' END AS claimed,CASE WHEN claim_token IS NOT NULL THEN 'taken' END AS taken,
        state='running' OR (claimed_until IS NULL AND claim_token IS NULL) AS freed,attempt_count,created_at::text AS created_at,
        completed_at>=created_at AS ended,updated_at=COALESCE(completed_at,updated_at) AS moved_last
        FROM catalog_authoring_bulk_work_units ORDER BY job_id,unit_id`,
  );
// What a job's readers were told. How often a job served whole says how far it
// has come after its first record is each runtime's own.
async function told(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT e.job_id,e.event_name,e.snapshot-'updatedAt'-'startedAt'-'completedAt' AS snapshot,
        (e.snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',e.created_at) AS at_once,
        (e.snapshot->>'startedAt')::timestamptz=date_trunc('milliseconds',j.started_at) AS started,
        (e.snapshot->>'completedAt')::timestamptz=date_trunc('milliseconds',j.completed_at) AS ended
        FROM catalog_authoring_bulk_job_events e JOIN catalog_authoring_bulk_jobs j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
  );
  return rows.filter((row) => {
    const { kind, progress } = row.snapshot as { kind: string; progress: { phase: string; completed: number } };
    return [PUBLISH, REMOVE].includes(kind) || progress.phase !== "running" || progress.completed <= 1;
  });
}
// Every column of the items' display identities, but for the time one was
// resolved again.
const identities = (db: PgQueryable, since: string) =>
  all(
    db,
    `SELECT (to_jsonb(i)-'resolved_at'-'updated_at')::text AS identity,
        CASE WHEN resolved_at>$1::text::timestamptz THEN 'again' END AS resolved,updated_at>=resolved_at AS moved
        FROM catalog_item_display_identities i ORDER BY catalog_item_id,language_code`,
    [since],
  );
// What changing an item's category leaves in Catalog, and in Marketplace of the
// requests that had reserved it.
const owners = async (db: PgQueryable, marketplace: PgQueryable) => ({
  reservations: await all(
    db,
    "SELECT reservation_id,owner_stream_id,status,release_status,released_at>created_at AS released FROM event_owner_stream_reservations ORDER BY reservation_id",
  ),
  invalidations: await all(
    db,
    "SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at>now()-interval '10 minutes' AS recent FROM event_owner_stream_invalidations ORDER BY owner_stream_id",
  ),
  terminals: await all(
    marketplace,
    "SELECT request_id,status,binding,updated_at>created_at AS moved FROM event_request_terminals ORDER BY request_id",
  ),
});
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval
        FROM platform_scheduled_runners ORDER BY 1`,
  );

type ProbeInput = { interval?: number; owner?: string };
type Pass = Readonly<{
  receipt: () => Promise<string>;
  /** Tells it that its worker is stopping. */
  stop: () => void;
  /** Kills it, as when its machine is lost. */
  crash: () => Promise<void>;
}>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (start: (input?: ProbeInput) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-authoring-jobs-runner-"));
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
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 75_000,
          windowsHide: true,
        });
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
          ...input,
        };
        proc.stdin.write(JSON.stringify(told) + "\n");
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("catalog authoring jobs runner exited without receipt");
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

const english = (en: string) => ({ defaultLocale: "en", values: { en } });
const pad = (i: number) => String(i).padStart(2, "0");
const range = (count: number) => Array.from({ length: count }, (_, i) => i);
const statuses = ["draft", "active", "deprecated", "archived"] as const;
type Status = (typeof statuses)[number];
const actions = { activated: "activate", published: "publish", deprecated: "deprecate", archived: "archive" } as const;

/**
 * What a kind of record is called in its events, what those say of one besides
 * its texts, which one leaves its status alone, and where its rows are.
 */
type Shape = Readonly<{
  record: string;
  id: string;
  first: "activated" | "published";
  quiet: "revised" | "configured";
  also: JsonObject;
  /** The last one is the list a job reads. */
  tables: readonly string[];
  key: string;
  /** What a filter may ask of a list's rows besides the common members. */
  row: (i: number) => JsonObject;
  queries: readonly JsonObject[];
}>;
const rule = { required: true, allowedOptionIds: [] };
const kinds = {
  dimensions: {
    record: "dimension",
    id: "dimensionId",
    first: "activated",
    quiet: "revised",
    also: { valueKind: "unordered", optionMatching: "exact" },
    tables: ["catalog_dimensions"],
    key: "dimension_id",
    row: (i) => ({ value_kind: i % 2 ? "ordered" : "unordered" }),
    queries: [{ valueKind: "ordered" }, { valueKind: "ordered", status: "active" }, { valueKind: "odd" }],
  },
  fields: {
    record: "field",
    id: "fieldId",
    first: "activated",
    quiet: "configured",
    also: { valueType: "string", behavior: { filterable: false, searchable: false, sortable: false } },
    tables: ["catalog_fields"],
    key: "field_id",
    row: (i) => ({
      value_type: i % 3 ? "string" : "number",
      filterable: i % 2 === 0,
      searchable: i % 3 === 0,
      sortable: i % 4 === 0,
    }),
    queries: [
      { valueType: "number" },
      { filterable: "true" },
      { filterable: "false", valueType: "number" },
      { searchable: "true", sortable: "false" },
      { sortable: "true" },
      { filterable: "yes", searchable: "", sortable: "TRUE" },
    ],
  },
  components: {
    record: "component",
    id: "componentId",
    first: "activated",
    quiet: "revised",
    also: {},
    tables: ["catalog_components"],
    key: "component_id",
    row: (i) => ({
      field_rules: i % 2 ? [{ fieldId: "fld_a", required: true }] : [],
      dimension_rules: i % 3 ? [{ dimensionId: "dim_a", ...rule }] : [],
    }),
    queries: [
      { hasFieldRules: "true" },
      { hasFieldRules: "false", hasDimensionRules: "true" },
      { hasDimensionRules: "false" },
      { hasDimensionRules: "maybe" },
    ],
  },
  blueprints: {
    record: "blueprint",
    id: "blueprintId",
    first: "published",
    quiet: "revised",
    also: {},
    tables: ["catalog_blueprints"],
    key: "blueprint_id",
    row: (i) => ({
      field_rules: i % 2 ? [{ fieldId: "fld_a", required: true }] : [],
      dimension_rules: i % 3 ? [{ dimensionId: "dim_a", ...rule }] : [],
      component_ids: i % 4 ? ["cmp_a"] : [],
    }),
    queries: [
      { hasFieldRules: "true" },
      { hasDimensionRules: "false" },
      { hasComponents: "true", hasFieldRules: "false" },
      { hasComponents: "false" },
      { hasComponents: "maybe" },
    ],
  },
  categories: {
    record: "category",
    id: "categoryId",
    first: "published",
    quiet: "revised",
    also: { parentCategoryId: null, displayOrder: 1 },
    tables: ["catalog_categories", "catalog_admin_category_list_pages"],
    key: "category_id",
    row: (i) => ({ parent_category_id: i % 3 ? null : "cat_parent", display_order: i % 4 }),
    queries: [
      { parentCategoryId: "cat_parent" },
      { parentCategoryId: "cat_none" },
      { hierarchy: "root" },
      { hierarchy: "child", status: "draft" },
      { hierarchy: "odd" },
    ],
  },
  "reference-types": {
    record: "reference-type",
    id: "referenceTypeId",
    first: "published",
    quiet: "revised",
    also: { attributeKeys: [] },
    tables: ["catalog_reference_types"],
    key: "reference_type_id",
    row: (i) => ({ attribute_keys: i % 2 ? ["color", "size"] : [] }),
    queries: [{ attributeKey: "size" }, { attributeKey: "none" }],
  },
  "reference-records": {
    record: "reference-record",
    id: "referenceRecordId",
    first: "published",
    quiet: "revised",
    also: { typeKey: "series", attributes: {}, relationships: [] },
    tables: ["catalog_reference_records"],
    key: "reference_record_id",
    row: (i) => ({
      type_key: i % 2 ? "series" : "expansion",
      attributes: i % 3 ? {} : { code: "A_" + pad(i), "printed-card-count": i },
      relationships: i % 4 ? [] : [{ relationshipType: i % 8 ? "series" : "set", referenceId: "ref_" + (i % 16) }],
    }),
    queries: [
      { typeKey: "series" },
      { relationshipType: "series" },
      { relatedReferenceId: "ref_4" },
      { relationshipType: "set", relatedReferenceId: "ref_4" },
      { attributeKey: "code" },
      { attributeKey: "code", attributeValue: "a_03" },
      { attributeKey: "code", attributeValue: "A%" },
      { attributeKey: "printed-card-count", attributeValue: "6" },
      { attributeValue: "a_03" },
    ],
  },
} satisfies Record<string, Shape>;
type Kind = keyof typeof kinds;
const everyKind = Object.keys(kinds) as Kind[];
const shape = (kind: Kind): Shape => kinds[kind];
const streamOf = (kind: Kind, id: string) => `catalog.${shape(kind).record}-${id}`;
const itemStream = (id: string) => "catalog.item-" + id;

const config = configuration();
it.skipIf(!config)(
  "changes, edits, publishes and removes Catalog's records natively with the incumbent's claims, selections, refusals, appended events, display identities, saved progress, attempts, wakes and handback",
  async () => {
    if (!config) throw new Error("missing catalog authoring jobs fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    try {
      const { native, control, terminals, inc, otherControl, otherTerminals, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      type Wake = Record<string, unknown> & { channel: string };
      const wakes: Wake[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", ({ channel, payload }) => {
        const { emittedAt, ...rest } = JSON.parse(payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        wakes.push({ channel, ...rest, emitted: typeof emittedAt });
      });
      for (const channel of channels) await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channels[0], JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const services = new Map([
        [native, servicesOf(native, terminals)],
        [inc, servicesOf(inc, otherTerminals)],
      ]);
      // What the lane appends carries the context its job was asked in.
      const asked = {
        tenantId: "tnt_authoring_jobs_fixture",
        audit: { performedByUserId: "usr_asker", forAccountId: "acc_asker" },
        trace: {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          parentSpanId: "53995c3f42cd8ad8",
          traceState: "fixture=1",
        },
      } as EventStoreContext;
      const others = {
        tenantId: "tnt_other",
        audit: { performedByUserId: "usr_other", forAccountId: "acc_other" },
      } as EventStoreContext;

      // Everything is made on the incumbent's side, and then copied.
      const tables = (await all(
        inc,
        `SELECT c.relname AS table,string_agg(quote_ident(a.attname),',' ORDER BY a.attnum) AS columns FROM pg_class c
          JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
          WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' GROUP BY 1 ORDER BY 1`,
      )) as { table: string; columns: string }[];
      // What a deployment itself leaves, its ledger of migrations for one, stays.
      const deployed = await all(
        inc,
        tables
          .map(({ table }) => `SELECT '${table}' AS name WHERE EXISTS (SELECT FROM "${table}")`)
          .join(" UNION ALL "),
      );
      const emptied = tables.map(({ table }) => table).filter((table) => !deployed.some((row) => row.name === table));
      const gone = async () => {
        // Tables the deployment filled may refer to these, which a TRUNCATE refuses.
        await withPgTransaction(pools.admin, async (db) => {
          await db.query("SET LOCAL session_replication_role=replica");
          await db.query(emptied.map((table) => `DELETE FROM ${schemas[3]}."${table}"`).join(";"));
        });
        for (const db of [terminals, otherTerminals]) await db.query("TRUNCATE event_request_terminals CASCADE");
      };
      let copied = "";
      let read = 0;
      const copy = async () => {
        const [to, , , from] = schemas;
        await withPgTransaction(pools.admin, async (db) => {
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
        copied = String((await all(inc, "SELECT now()::text AS now"))[0]!.now);
        const stored = "SELECT COALESCE(max(global_position),0)::int AS at FROM event_store_events";
        read = Number((await all(native, stored))[0]!.at);
      };
      /** Its rows as its own events leave them. */
      const project = () => drainLocalProjectionHandlerSets("catalog", inc, services.get(inc)!.projectors);

      const store = createPostgresEventStore({ pool: inc });
      const fact = async (streamId: string, eventType: string, payload: JsonObject = {}) => {
        await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: others,
          events: [{ eventType: "catalog." + eventType, payload }],
        });
      };
      const rows = async (table: string, given: readonly JsonObject[]) => {
        const columns = Object.keys(given[0]!).join(",");
        await inc.query(
          `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::text::jsonb)`,
          [JSON.stringify(given)],
        );
      };
      /** Another row like that one. */
      const alike = async (table: string, key: string, id: string, given: JsonObject) => {
        await inc.query(
          `INSERT INTO ${table} SELECT (jsonb_populate_record(t,$2::text::jsonb)).* FROM ${table} t WHERE ${key}=$1`,
          [id, JSON.stringify(given)],
        );
      };
      const texts = (id: string) => ({
        key: "key-" + id,
        name: english("Name " + id),
        description: english("About " + id),
      });
      /** What takes a record on from this status. */
      const move = (kind: Kind, id: string, from: Status) => {
        const { record, first } = shape(kind);
        const next = { draft: first, active: "deprecated", deprecated: "archived", archived: "" }[from];
        return fact(streamOf(kind, id), `${record}.${next}`);
      };
      const make = async (kind: Kind, id: string, status: Status = "draft", given: JsonObject = {}) => {
        const { record, id: member, also } = shape(kind);
        await fact(streamOf(kind, id), record + ".created", { [member]: id, ...texts(id), ...also, ...given });
        for (const at of range(statuses.indexOf(status))) await move(kind, id, statuses[at]!);
      };
      type Given = Readonly<{
        status?: "draft" | "active" | "archived";
        language?: string;
        title?: JsonObject;
        subtitle?: JsonObject;
        blueprint?: string;
        fields?: JsonObject;
        categories?: readonly string[];
        tags?: readonly string[];
      }>;
      const onItem = (id: string, type: string, payload: JsonObject = {}) =>
        fact(itemStream(id), "catalog-item." + type, payload);
      const item = async (id: string, given: Given = {}) => {
        await onItem(id, "created", {
          itemId: id,
          languageCode: given.language ?? "en",
          title: given.title ?? english("Title " + id),
          subtitle: given.subtitle ?? null,
          description: english(""),
        });
        if (given.blueprint) await onItem(id, "blueprint-assigned", { blueprintId: given.blueprint });
        for (const [fieldId, value] of Object.entries(given.fields ?? {}))
          await onItem(id, "field-value-set", { fieldId, value: value! });
        for (const categoryId of given.categories ?? []) await onItem(id, "category-assigned", { categoryId });
        if (given.tags) await onItem(id, "tags-set", { tags: [...given.tags] });
        if (given.status === "active" || given.status === "archived")
          await onItem(id, "published", { blueprintId: given.blueprint ?? "bp_a" });
        if (given.status === "archived") await onItem(id, "archived");
      };
      const itemTables = ["catalog_items", "catalog_admin_catalog_item_list_pages"];
      // For the cases that are about the lane and not about its records, no
      // projection runs: so many draft fields or items, and their rows.
      const batch = async (count: number) => {
        const made = range(count).map((i) => "fld_" + pad(i + 1));
        for (const id of made) await make("fields", id);
        await rows(
          "catalog_fields",
          made.map((id) => ({ field_id: id, key: "key-" + id, name: "Name " + id })),
        );
        return made;
      };
      const drafts = async (...made: string[]) => {
        for (const id of made) await item(id);
        for (const table of itemTables)
          await rows(
            table,
            made.map((id) => ({ catalog_item_id: id, title: "Title " + id, title_i18n: english("Title " + id) })),
          );
        return made;
      };

      type Selection = Readonly<{ mode: string; ids?: readonly string[]; query?: JsonObject }>;
      const chosen = (ids: readonly string[]): Selection => ({ mode: "ids", ids });
      const found = (query?: JsonObject): Selection => ({ mode: "filter", query });
      const ask = async (
        kind: CatalogAuthoringBulkJobKind,
        action: string,
        given: { selection?: Selection; itemIds?: readonly string[]; operation?: unknown },
      ) => {
        const { ids } = given.selection ?? {};
        const clean = ids?.length && ids.every((id, i) => id && id === id.trim() && ids.indexOf(id) === i);
        // An earlier release stored whatever was chosen, a filter too, and counted it as one.
        const earlier = given.selection && !clean;
        const { jobId } = await services.get(inc)!.authoringBulkJobs.enqueue({
          kind,
          action,
          context: asked,
          ...given,
          ...(earlier && { selection: chosen(["any"]) }),
        } as Parameters<ReturnType<typeof servicesOf>["authoringBulkJobs"]["enqueue"]>[0]);
        if (earlier)
          await inc.query(
            "UPDATE catalog_authoring_bulk_jobs SET payload=jsonb_set(payload,'{selection}',$2::text::jsonb) WHERE job_id=$1",
            [jobId, JSON.stringify(given.selection)],
          );
        return jobId;
      };
      const change = (kind: Kind | "items", action: string, selection?: Selection) =>
        ask(`catalog.authoring.${kind}.lifecycle`, action, { selection });
      const edit = (operation: unknown, selection?: Selection) =>
        ask("catalog.authoring.items.edit", "edit", { selection, operation });
      const publish = (...itemIds: string[]) => ask(PUBLISH, "publish", { itemIds });
      const remove = (...itemIds: string[]) => ask(REMOVE, "remove-drafts", { itemIds });
      const activate = (ids: readonly string[]) => change("fields", "activate", chosen(ids));

      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      /** Every wait and claim of the open jobs and units is over. */
      const lapse = async (dbs: readonly PgQueryable[] = [native, inc]) => {
        for (const db of dbs) {
          await db.query(
            "UPDATE catalog_authoring_bulk_jobs SET next_eligible_at=now()-interval '1 second',claimed_until=claimed_until-interval '1 day' WHERE status IN ('queued','running')",
          );
          await db.query(
            "UPDATE catalog_authoring_bulk_work_units SET claimed_until=claimed_until-interval '1 day' WHERE state='running'",
          );
          await db.query(
            "UPDATE catalog_authoring_bulk_work_units SET updated_at=updated_at-interval '1 day' WHERE state='queued'",
          );
        }
      };
      // The incumbent runs until its lane is idle, as the worker keeps it running.
      const ts = async (
        db = inc,
        plane = otherControl,
        { worker = WORKER, signal }: { worker?: string; signal?: AbortSignal } = {},
      ) => {
        const runner = incumbent(services.get(db)!, worker);
        for (let processed = 0; ; ) {
          const turn = await tryRunWithRenewedLease(
            createPostgresWorkerLeasePort(plane),
            { leaseName: "job:" + lane, ownerId: worker, ttlMs: 30_000, renewIntervalMs: 1_500, signal },
            (context) => runner.runOnce(context),
          );
          if (!turn.acquired) return "contended";
          if (turn.result.processed === 0) return `processed ${processed}`;
          processed += turn.result.processed;
        }
      };

      const line = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
        (await all(db, sql, values)).map((row) => String(row.line)).join("; ");
      /** Where a job stands, how long it waits if it does, and how its records ended. */
      const state = (db: PgQueryable, job: string) =>
        line(
          db,
          `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total'),'attempt '||attempt_count,
            CASE WHEN status='running' THEN CASE WHEN claim_owner_id LIKE 'parked:%' THEN 'parked' WHEN claim_owner_id IS NOT NULL THEN 'claimed' END END,
            CASE WHEN status='queued' THEN 'for '||extract(epoch FROM next_eligible_at-updated_at)::int||'s' END,error_message,
            (SELECT string_agg(split_part(key,'_',1)||' '||value,' ' ORDER BY key)
              FROM jsonb_each_text(CASE jsonb_typeof(result) WHEN 'object' THEN result END) WHERE key LIKE '%count')) AS line
            FROM catalog_authoring_bulk_jobs WHERE job_id=$1`,
          [job],
        );
      /** What became of each of a job's records. */
      const outcomes = (db: PgQueryable, job: string) =>
        line(
          db,
          `SELECT concat_ws(' ',COALESCE(record->>'catalog_item_id',record->>'id'),record->>'outcome',record->>'reason') AS line
            FROM catalog_authoring_bulk_jobs,jsonb_array_elements(result->'candidates') WITH ORDINALITY AS listed(record,at)
            WHERE job_id=$1 ORDER BY at`,
          [job],
        );
      /** The tags the native lane's item was last given. */
      const tagsOf = (id: string) =>
        line(
          native,
          `SELECT payload->>'tags' AS line FROM event_store_events
            WHERE stream_id=$1 AND event_type='catalog.catalog-item.tags-set' ORDER BY stream_version DESC LIMIT 1`,
          [itemStream(id)],
        );
      const unitStates = (db: PgQueryable, job: string) =>
        line(
          db,
          `SELECT concat_ws(' ',unit_id,state,'attempt '||attempt_count,error_message) AS line
            FROM catalog_authoring_bulk_work_units WHERE job_id=$1 ORDER BY unit_id`,
          [job],
        );
      /** What a job served whole keeps of its records meanwhile. */
      const parts = (job: string) =>
        line(
          native,
          "SELECT count(result)||' of '||count(*)||' parts' AS line FROM catalog_authoring_bulk_work_units WHERE job_id=$1 AND unit_kind='part'",
          [job],
        );
      const facts = (db: PgQueryable) =>
        line(
          db,
          "SELECT count(*)||' facts on '||count(DISTINCT stream_id)||' streams' AS line FROM event_store_events WHERE performed_by_user_id='usr_asker'",
        );
      /** What the native lane appended since this was last asked. */
      const news = async () => {
        const appended = await all(
          native,
          `SELECT max(global_position)::int AS at,regexp_replace(event_type,'^catalog\\.','')||' '||count(*) AS line FROM event_store_events
            WHERE performed_by_user_id='usr_asker' AND global_position>$1 GROUP BY event_type ORDER BY event_type`,
          [read],
        );
        read = Math.max(read, ...appended.map((row) => Number(row.at)));
        return appended.map((row) => String(row.line)).join(", ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...said: string[]) => receipts.push(`${tag}=${said.join(" | ")}`);

      const compared = [
        "catalog_authoring_bulk_jobs",
        "catalog_authoring_bulk_job_events",
        "catalog_authoring_bulk_work_units",
        "catalog_item_display_identities",
        "event_store_events",
        "event_store_streams",
        "event_owner_stream_reservations",
        "event_owner_stream_invalidations",
      ];
      // Every row of every other table: a lane that wrote anywhere else would show.
      const elsewhere = (db: PgQueryable) =>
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
      const none = (rows: readonly Record<string, unknown>[]) => {
        for (const row of rows) expect(Object.values(row)).not.toContain(false);
        return rows;
      };
      /** Equal but for the jobs, and the order of their work, where the native lane's own history differs. */
      async function parity(whole = true) {
        const inTurn = (rows: readonly Record<string, unknown>[]) =>
          whole ? rows : rows.map(({ turn: _, ...row }) => row);
        expect(inTurn(none(await events(native)))).toEqual(inTurn(await events(inc)));
        expect(none(await heads(native))).toEqual(await heads(inc));
        expect(none(await identities(native, copied))).toEqual(await identities(inc, copied));
        expect(await owners(native, terminals)).toEqual(await owners(inc, otherTerminals));
        expect(await elsewhere(native)).toEqual(await elsewhere(inc));
        expect(await all(control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (!whole) return;
        expect(none(await jobs(native))).toEqual(await jobs(inc));
        expect(none(await units(native))).toEqual(await units(inc));
        expect(none(await told(native))).toEqual(await told(inc));
      }
      const until = async (what: string, met: () => Promise<boolean>) => {
        for (let tries = 0; !(await met()); tries++) {
          if (tries > 2_000) throw new Error("it never came to " + what);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };
      const busy = async (where: string) =>
        (await pools.admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${where}`)).rows
          .length > 0;
      const asleep = () => busy("wait_event='PgSleep'");
      /** No statement or transaction of anyone else for a while. */
      const quiet = async () => {
        let still = 0;
        await until("rest", async () => {
          still = (await busy("pid<>pg_backend_pid() AND state<>'idle'")) ? 0 : still + 1;
          return still > 25;
        });
      };
      const saved = (job: string, completed: number) =>
        until("saved progress", async () => {
          const sql = "SELECT (progress->>'completed')::int AS n FROM catalog_authoring_bulk_jobs WHERE job_id=$1";
          return Number((await all(native, sql, [job]))[0]?.n) >= completed;
        });
      /** Each fact an own statement stores does this first. */
      const hinder = async (how: string, dbs: readonly PgQueryable[] = [native]) => {
        for (const db of dbs)
          await db.query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NEW; END$$;
            CREATE TRIGGER hinder BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION hinder()`);
      };
      const unhinder = async (dbs: readonly PgQueryable[] = [native]) => {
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
      /** A pass whose record another changes between its read and its append. */
      let moves = 0;
      const raced = async (streamId: string, eventType: string, payload: JsonObject, probe: () => Promise<string>) => {
        const values = [streamId, "catalog." + eventType, JSON.stringify(payload), `evt_moved_${++moves}`];
        const sql = `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
          INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
          SELECT $4,$1,moved.current_version,'tnt_other',e.stream_context_name,e.stream_category,$2,$3::text::jsonb,e.recorded_at,e.recorded_at,'usr_other','acc_other'
            FROM moved JOIN event_store_events e ON e.stream_id=$1 AND e.stream_version=moved.current_version-1`;
        return [await against(native, sql, values, probe), await against(inc, sql, values, () => ts())] as const;
      };

      const template = (id: string, type: string, given: JsonObject = {}) =>
        fact("catalog.display-template-" + id, "display-template." + type, {
          ...(type === "created" ? { displayTemplateId: id } : {}),
          ...texts(id),
          target: { kind: "global" },
          priority: 0,
          titleTemplate: "{item.title}",
          subtitleTemplate: null,
          requiredFieldKeys: [],
          ...given,
        });
      /** How many records each job was about, or why it was about none. */
      const totals = () =>
        line(
          native,
          "SELECT COALESCE(result->>'total',error_message) AS line FROM catalog_authoring_bulk_jobs ORDER BY created_at,job_id",
        );
      /** A job ends as its undisturbed twin does, whatever befell it before. */
      const sameEnd = async (job: string) => {
        const sql =
          "SELECT status,progress::text AS progress,result::text AS result,error_message FROM catalog_authoring_bulk_jobs WHERE job_id=$1";
        expect(await all(native, sql, [job])).toEqual(await all(inc, sql, [job]));
      };

      await withProbe(config, passwords, async (start) => {
        /** One pass. The worker's question before it finds something exactly when the pass does, or in vain. */
        const probe = async (input?: ProbeInput, vain = false) => {
          const asked = (await all(native, PENDING)).length > 0;
          const receipt = await start(input).receipt();
          if (receipt.startsWith("ran "))
            expect({ receipt, asked }).toEqual({ receipt, asked: vain !== !receipt.startsWith("ran 0 ") });
          return receipt;
        };
        /** Passes until one finds nothing to do, as the host keeps making them. */
        const worked = async () => {
          const sum = [0, 0, 0, 0];
          for (;;) {
            const receipt = await probe();
            const counts = /^ran (\d+) (\d+) (\d+) (\d+)$/u.exec(receipt)?.slice(1).map(Number);
            if (!counts) return receipt;
            if (!counts.some(Boolean)) return "ran " + sum.join(" ");
            counts.forEach((count, i) => (sum[i]! += count));
          }
        };
        /** Both lanes until they are idle. How many passes a long phase takes is the machine's matter. */
        const both = async (tag: string, counted = true) => {
          const receipt = await worked();
          expect(receipt).toMatch(/^ran /u);
          const processed = await ts();
          note(tag, ...(counted ? [receipt, processed] : []), await news());
          await parity();
        };

        await copy();
        const otherLease = {
          leaseName: "job:" + lane,
          ownerId: "other-worker",
          ttlMs: 30_000,
          renewIntervalMs: 1_500,
        };
        await tryRunWithRenewedLease(createPostgresWorkerLeasePort(control), otherLease, async () =>
          note("a-contended", await probe(), await ts(native, control)),
        );
        await both("a-idle");
        note("a-interval", await probe({ interval: 300_000 }), await probe({ interval: 300_000 }), await probe());
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        await both("a-due-again");
        console.info("a: contended, idle and not due");

        // Every kind of record in every status, and some that moved on since
        // their rows were written.
        for (const kind of everyKind) {
          for (const status of statuses) {
            await make(kind, `${kind}_${status}`, status);
            await make(kind, `${kind}_${status}_since`, status);
          }
          await make(kind, kind + "_unnamed");
        }
        // A blueprint is published once its order names each of its dimensions and each allows an option.
        const allowed = { ...rule, allowedOptionIds: ["chc_a"] };
        const ordered = async (id: string, dimensions: string[], order?: string[], later?: string[], own = allowed) => {
          const stream = streamOf("blueprints", id);
          const ask = (ids: string[]) =>
            fact(stream, "blueprint.dimensions-set", {
              dimensionRules: ids.map((dimensionId) => ({ dimensionId, ...own })),
            });
          await make("blueprints", id);
          await ask(dimensions);
          if (order) await fact(stream, "blueprint.product-resolution-rules-set", { canonicalDimensionOrder: order });
          if (later) await ask(later);
          return id;
        };
        const orders = [
          await ordered("bp_unordered", ["dim_a", "dim_b"]),
          await ordered("bp_ordered", ["dim_a", "dim_b"], ["dim_b", "dim_a"]),
          await ordered("bp_partial", ["dim_a", "dim_b"], ["dim_a"]),
          await ordered("bp_twice", ["dim_a"], ["dim_a", "dim_a"]),
          await ordered("bp_fewer", ["dim_a", "dim_b"], ["dim_b", "dim_a"], ["dim_a"]),
          await ordered("bp_more", ["dim_a"], ["dim_a"], ["dim_a", "dim_b"]),
          await ordered("bp_closed", ["dim_a"], ["dim_a"], undefined, rule),
        ];
        const sold = ["itm_draft", "itm_active", "itm_active_since", "itm_archived"];
        for (const id of sold) await item(id, { status: id.split("_")[1] as Given["status"], blueprint: "bp_ordered" });
        await project();
        for (const kind of everyKind) {
          const { tables: list, key } = shape(kind);
          for (const status of ["draft", "active", "deprecated"] as const)
            await move(kind, `${kind}_${status}_since`, status);
          for (const table of list) {
            await inc.query(`UPDATE ${table} SET name='' WHERE ${key}=$1`, [kind + "_unnamed"]);
            await alike(table, key, kind + "_draft", { [key]: kind + "_streamless", key: "key-streamless" });
          }
        }
        await onItem("itm_active_since", "archived");
        for (const table of itemTables)
          await alike(table, "catalog_item_id", "itm_active", { catalog_item_id: "itm_streamless" });
        const lifecycles = async () => {
          const asked: string[] = [];
          for (const kind of everyKind)
            for (const action of [actions[shape(kind).first], "deprecate", "archive"])
              asked.push(
                await change(
                  kind,
                  action,
                  chosen([
                    ` ${kind}_draft `,
                    ...statuses.flatMap((status) => [`${kind}_${status}`, `${kind}_${status}_since`]),
                    " ",
                    ...["unnamed", "streamless", "unknown"].map((what) => `${kind}_${what}`),
                    ...(kind === "blueprints" ? orders : []),
                  ]),
                ),
              );
          asked.push(await change("items", "archive", chosen([...sold, "itm_streamless", "itm_unknown"])));
          await copy();
          return asked;
        };
        const changed = await lifecycles();
        await both("b-changed", false);
        for (const at of [everyKind.indexOf("blueprints") * 3, changed.length - 1])
          note("b-changed-says", await outcomes(native, changed[at]!));
        // Their rows are still what they were.
        const again = await lifecycles();
        await both("b-changed-again", false);
        note("b-changed-again-says", await outcomes(native, again[0]!));
        await gone();
        const come = await activate(await batch(23));
        await copy();
        await both("b-come");
        note(
          "b-come-says",
          await line(
            native,
            `SELECT concat_ws(' ',snapshot->'progress'->>'phase',snapshot->'progress'->>'completed',snapshot->'progress'->>'currentName') AS line
              FROM catalog_authoring_bulk_job_events WHERE job_id=$1 ORDER BY sequence`,
            [come],
          ),
        );
        await gone();
        console.info("b: every kind of record in every status");

        // Whatever a list's filter finds, in the list's order. Only a job of an earlier
        // release still has one.
        const common: readonly (JsonObject | undefined)[] = [
          undefined,
          {},
          { status: "active" },
          { status: "", search: "" },
          { search: "FOIL" },
          { search: "0%_\\" },
          { search: "key-1", status: "draft" },
          { search: "nothing like it" },
          { limit: 5, offset: 10 },
        ];
        const called = ["Foil", "foiled", "0%_\\", "0x_y", "Plain"];
        for (const kind of everyKind) {
          const { tables: list, key, row, queries } = shape(kind);
          const given = range(55).map((i) => ({
            [key]: `${kind}_${pad(i)}`,
            key: "key-" + pad((i * 37) % 55),
            name: `${called[i % 5]} ${pad((i * 23) % 55)}`,
            status: i % 11 ? ["draft", "active", "archived"][i % 3]! : "deprecated",
            ...row(i),
          }));
          for (const table of list) await rows(table, given);
          for (const query of [...common, ...queries]) await change(kind, "archive", found(query));
        }
        await copy();
        await both("c-filters", false);
        note("c-filters-found", await totals());
        await gone();

        await rows("catalog_blueprints", [
          {
            blueprint_id: "bp_asks",
            key: "key-asks",
            name: "Asks",
            field_rules: [
              { fieldId: "fld_a", required: true },
              { fieldId: "fld_b", required: false },
            ],
          },
          { blueprint_id: "bp_easy", key: "key-easy", name: "Easy", field_rules: [] },
        ]);
        const listed = range(60).map((i) => ({
          catalog_item_id: "itm_" + pad(i),
          title: `${called[i % 5]} ${pad((i * 23) % 60)}`,
          subtitle: i % 6 ? null : "Beneath the foil",
          status: ["active", "draft", "draft", "archived"][i % 4]!,
          tags: i % 7 ? ["alt"] : ["glossy", "alt"],
          language_code: i % 8 ? "en" : "ja",
          blueprint_id: [null, "bp_asks", "bp_easy", "bp_unknown"][Math.floor(i / 3) % 4]!,
        }));
        for (const table of itemTables) await rows(table, listed);
        await rows(
          "catalog_admin_catalog_item_detail_pages",
          range(58).map((i) => ({
            catalog_item_id: "itm_" + pad(i),
            blueprint_id: [null, "bp_asks", "bp_easy", "bp_unknown"][Math.floor(i / 3) % 4]!,
            field_values: i % 2 ? [{ fieldId: "fld_a", value: 1 }] : [{ fieldId: "fld_b", value: 1 }],
            description: i % 13 ? "" : "Signed by the artist",
            image_urls: i % 9 ? [] : ["https://cdn.example/a.png"],
            product_asset_sets: i % 10 ? [] : [{ productId: "prd_a", assets: [] }],
          })),
        );
        await rows(
          "catalog_external_product_references",
          range(12).map((i) => ({
            provider_key: i % 2 ? "scry" : "mtgjson",
            external_key: "ext-" + pad(i),
            catalog_item_id: "itm_" + pad(i * 3),
          })),
        );
        await rows(
          "catalog_external_catalog_item_references",
          range(10).map((i) => ({
            provider_key: i % 2 ? "scry" : "lorcana",
            external_key: "ref-" + pad(i),
            catalog_item_id: "itm_" + pad(i * 5),
          })),
        );
        for (const query of [
          ...common,
          { search: "beneath" },
          { search: "GLOSS" },
          { search: "crY" },
          { search: "ext-0" },
          { search: "the ARTIST" },
          { search: "itm_05" },
          { search: "itm_0" },
          { search: "ref-0", status: "draft" },
          { blueprintId: "bp_asks" },
          { tag: "glossy" },
          { tag: "gloss" },
          { language: "ja" },
          { blueprintState: "missing" },
          { blueprintState: "assigned", status: "draft" },
          { blueprintState: "odd" },
          { source: "scry" },
          { source: "lorcana", language: "en" },
          { source: "none" },
          { hasSourceReferences: "true" },
          { hasSourceReferences: "false", status: "active" },
          { hasImages: "true" },
          { hasImages: "false", blueprintId: "bp_easy" },
          { missingRequiredFields: "true" },
          { missingRequiredFields: "false", hasImages: "" },
          { missingRequiredFields: "maybe", hasSourceReferences: "TRUE" },
        ])
          await change("items", "archive", found(query));
        await edit({ action: "clearTags" }, found({ tag: "glossy" }));
        await copy();
        await both("c-items", false);
        note("c-items-found", await totals());
        await gone();
        console.info("c: filters");

        // Each edit over items it applies to, items it does not, and items that
        // moved on since their rows were written.
        const full = { blueprint: "bp_a", categories: ["cat_b", "cat_a"], tags: ["foil", "alt"] };
        const edited = ["plain", "full", "active", "archived", "odd"].map((id) => "itm_" + id);
        const moved = ["published", "archived", "retagged", "recategorized", "removed"].map((id) => `itm_${id}_since`);
        await item("itm_plain");
        for (const id of ["itm_full", "itm_odd"]) await item(id, full);
        for (const status of ["active", "archived"] as const) await item("itm_" + status, { ...full, status });
        for (const id of moved) await item(id, { ...full, status: id.startsWith("itm_archived") ? "active" : "draft" });
        await project();
        await onItem("itm_published_since", "published", { blueprintId: "bp_a" });
        await onItem("itm_archived_since", "archived");
        await onItem("itm_retagged_since", "tags-set", { tags: ["zeta"] });
        await onItem("itm_recategorized_since", "category-removed", { categoryId: "cat_a" });
        await onItem("itm_recategorized_since", "category-assigned", { categoryId: "cat_c" });
        await onItem("itm_removed_since", "draft-removed");
        // Entries no command stores.
        await inc.query(
          `UPDATE catalog_items SET tags='["b"," a ","b","",1]',category_ids='[1,"cat_b",null," cat_a "]' WHERE catalog_item_id='itm_odd'`,
        );
        await alike("catalog_items", "catalog_item_id", "itm_full", { catalog_item_id: "itm_streamless" });
        const everyItem = chosen([" itm_plain ", ...edited, ...moved, "", "itm_streamless", "itm_unknown"]);
        const edits = [
          { action: "assignBlueprint", blueprintId: " bp_b " },
          { action: "assignBlueprint", blueprintId: "bp_a" },
          { action: "assignCategory", categoryId: " cat_c " },
          { action: "assignCategory", categoryId: "cat_a" },
          { action: "removeCategory", categoryId: "cat_a" },
          { action: "setTags", tags: ["zeta", " alt", "Alt", "\u00c4ther", "", "zeta"] },
          { action: "setTags", tags: ["foil", "alt"] },
          { action: "clearTags" },
          { action: "clearTags", tags: ["ignored"], more: 1 },
        ];
        const editing: string[] = [];
        for (const operation of edits) editing.push(await edit(operation, everyItem));
        await copy();
        await both("d-edited", false);
        for (const at of [0, 2, 4, 5]) note("d-edited-says", await outcomes(native, editing[at]!));
        await gone();
        for (const tags of [["foil", "Beta"], ["alt"]]) {
          await item("itm_plain");
          for (const id of ["itm_full", "itm_removed_since"]) await item(id, full);
          for (const status of ["active", "archived"] as const) await item("itm_" + status, { ...full, status });
          await project();
          await onItem("itm_removed_since", "draft-removed");
          const items = ["itm_plain", "itm_full", "itm_active", "itm_archived", "itm_removed_since"];
          const merging = await edit({ action: "mergeTags", tags }, chosen(items));
          await copy();
          await both("d-merged", false);
          note("d-merged-says", await outcomes(native, merging), await tagsOf("itm_plain"), await tagsOf("itm_full"));
          await gone();
        }
        // A merge adds to the tags the item has by then.
        await item("itm_retagged_since", full);
        await project();
        await onItem("itm_retagged_since", "tags-set", { tags: ["zeta"] });
        const late = await edit({ action: "mergeTags", tags: ["Beta"] }, chosen(["itm_retagged_since"]));
        await copy();
        await both("d-merged-since");
        note("d-merged-since-says", await outcomes(native, late), await tagsOf("itm_retagged_since"));
        await gone();
        await drafts("itm_plain");
        const plain = chosen(["itm_plain"]);
        for (const operation of [
          undefined,
          null,
          "clearTags",
          [],
          {},
          { action: "paint" },
          { action: "assignBlueprint" },
          { action: "assignBlueprint", blueprintId: 5 },
          { action: "assignBlueprint", blueprintId: " " },
          { action: "assignCategory", categoryId: "" },
          { action: "removeCategory" },
          { action: "setTags", tags: "foil" },
          { action: "setTags", tags: ["foil", 1] },
          { action: "setTags", tags: [" ", ""] },
          { action: "mergeTags", tags: [] },
        ])
          await edit(operation, plain);
        // Which of two mistakes is told.
        await edit({ action: "paint" });
        await edit({ action: "clearTags" });
        await edit({ action: "paint" }, chosen([]));
        await edit({ action: "setTags", tags: [] }, chosen([]));
        for (const none of [chosen([]), chosen(["", " "]), found({ search: "nothing like it" })]) {
          await edit({ action: "clearTags" }, none);
          await change("fields", "archive", none);
          await change("fields", "paint", none);
        }
        await change("fields", "paint");
        await change("fields", "archive");
        await change("items", "publish", plain);
        await copy();
        await both("d-refused");
        note("d-refused-says", await totals());
        await gone();
        console.info("d: edits");

        // Re-read both Blueprint streams, not just the item row, before applying a move.
        for (const [id, options] of [
          ["bp_loose", ["raw", "graded"]],
          ["bp_promo", ["raw", "graded", "wrapped"]],
        ] as const) {
          await ordered(id, ["form"], ["form"], undefined, { ...allowed, allowedOptionIds: [...options] });
          await move("blueprints", id, "draft");
        }
        await item("itm_promo", { status: "active", blueprint: "bp_loose" });
        await item("itm_published_late", { status: "draft", blueprint: "bp_loose" });
        await project();
        const sizeFor = (id: string) =>
          inc.query(
            `INSERT INTO catalog_product_measure_profiles
             (profile_id, key, name, match_blueprint_id, match_selected_options, measure_snapshot)
           VALUES ($1, $1, $1, $1, '[{"dimensionId":"form","optionId":"raw"}]', '{}')`,
            [id],
          );
        await sizeFor("bp_loose");
        const missingSize = await edit({ action: "assignBlueprint", blueprintId: "bp_promo" }, chosen(["itm_promo"]));
        await copy();
        await both("d-missing-size", false);
        expect(await outcomes(native, missingSize)).toBe(
          "itm_promo skipped The new blueprint needs size profiles for every product the current blueprint covers.",
        );
        await sizeFor("bp_promo");
        await onItem("itm_published_late", "published", { blueprintId: "bp_loose" });
        const promo = chosen(["itm_promo", "itm_published_late"]);
        const forward = await edit({ action: "assignBlueprint", blueprintId: "bp_promo" }, promo);
        await copy();
        await both("d-promo", false);
        expect(await outcomes(native, forward)).toBe(
          "itm_promo succeeded; itm_published_late failed A published item can only move to an active blueprint that adds options without changing or removing any existing choices.",
        );
        await project();
        const back = await edit({ action: "assignBlueprint", blueprintId: "bp_loose" }, promo);
        await copy();
        await both("d-back", false);
        expect(await outcomes(native, back)).toContain("itm_promo skipped A published item can only move");
        await inc.query("DELETE FROM catalog_product_measure_profiles WHERE profile_id IN ('bp_loose', 'bp_promo')");
        await gone();

        // What a card's blueprint asks and its template shows.
        const shop = async () => {
          for (const [id, key] of [
            ["fld_name", "card-name"],
            ["fld_number", "card-number"],
            ["fld_note", "card-note"],
          ] as const)
            await make("fields", id, "active", { key });
          for (const id of ["cat_a", "cat_b"]) await make("categories", id, "active");
          for (const id of ["bp_card", "bp_bare"]) await make("blueprints", id, "active");
          await make("blueprints", "bp_draft");
          await fact(streamOf("blueprints", "bp_card"), "blueprint.fields-set", {
            fieldRules: [
              { fieldId: "fld_name", required: true },
              { fieldId: "fld_number", required: false },
            ],
          });
          await template("tpl_card", "created", {
            target: { kind: "blueprint", id: "bp_card" },
            titleTemplate: "{field.card-name} {field.card-number}",
            subtitleTemplate: "{field.card-note}",
            requiredFieldKeys: ["card-name"],
          });
          await template("tpl_card", "published");
          // A blueprint that asks for a field Catalog no longer has.
          await make("blueprints", "bp_orphan", "active");
          await fact(streamOf("blueprints", "bp_orphan"), "blueprint.fields-set", {
            fieldRules: [{ fieldId: "fld_gone", required: true }],
          });
          await template("tpl_orphan", "created", { target: { kind: "blueprint", id: "bp_orphan" } });
          await template("tpl_orphan", "published");
          await project();
          for (const db of [native, inc])
            expect(await all(db, "SELECT 1 FROM catalog_fields WHERE field_id='fld_gone'")).toEqual([]);
        };
        const numbered = { fld_name: english("Pikachu"), fld_number: "25" };
        const card = { blueprint: "bp_card", fields: numbered, categories: ["cat_b", "cat_a"] };
        const japanese = { en: "Pikachu", ja: "\u30d4\u30ab\u30c1\u30e5\u30a6" };
        const cards: Record<string, Given> = {
          current: card,
          subtitled: { ...card, subtitle: english(" Beneath ") },
          noted: { ...card, fields: { ...numbered, fld_note: "First" } },
          japanese: { ...card, language: "ja", title: { defaultLocale: "en", values: japanese } },
          british: { ...card, language: "EN-gb" },
          linked: card,
          // Made by hand, so its own id is its title until it is published.
          untitled: { ...card, title: english("itm_untitled") },
          untitled_british: { ...card, title: english("itm_untitled_british"), language: "EN-gb" },
          untitled_short: {
            fields: { fld_name: "Pikachu" },
            blueprint: "bp_card",
            title: english("itm_untitled_short"),
          },
          bare: {},
          unapproved: { ...card, blueprint: "bp_draft" },
          unknown_blueprint: { ...card, blueprint: "bp_unknown" },
          unnamed: { ...card, fields: { fld_number: "25" } },
          orphaned: { ...card, blueprint: "bp_orphan", fields: { fld_gone: "Holo" } },
          orphaned_unnamed: { ...card, blueprint: "bp_orphan", fields: {} },
          degraded: { ...card, fields: { fld_name: "Pikachu" } },
          untemplated: { ...card, blueprint: "bp_bare" },
          active: { ...card, status: "active" },
          archived: { ...card, status: "archived" },
          // Titles no command stores.
          foreign: { ...card, title: { defaultLocale: "fr", values: { fr: "Titre", en: "Title" } } },
          english_less: { ...card, title: { defaultLocale: "en", values: { ja: japanese.ja } } },
          blank: { ...card, title: english("  ") },
          bad_locale: { ...card, title: { defaultLocale: "en", values: { en: "Title", "x!": "Titel" } } },
          odd_language: { ...card, language: "jp" },
        };
        // Display identities that were stored of what an item no longer is.
        const tampered: Record<string, string> = {
          refreshed: "title='Old',display_identity_hash='old'",
          refreshed_subtitle: "subtitle='Old'",
          refreshed_untitled: "title='Old',display_identity_hash='old'",
          refreshed_template: "display_template_key='old',display_template_target_id=NULL",
          refreshed_status: "resolution_status='degraded',missing_tokens='[\"field.card-number\"]'",
          refreshed_degraded: "display_identity_hash='old'",
          old_version: "resolver_version=2",
          unsorted_tokens: 'missing_tokens=\'["b","a"]\'',
          odd_tokens: "missing_tokens='[1]'",
          object_tokens: "missing_tokens='{}'",
        };
        // What became of an item since its row was written.
        const since: Record<string, readonly [type: string, payload?: JsonObject]> = {
          retitled: [
            "metadata-revised",
            { languageCode: "en", title: english("Raichu"), subtitle: null, description: english("") },
          ],
          translated: [
            "metadata-revised",
            { languageCode: "ja", title: english("Title itm_translated"), subtitle: null, description: english("") },
          ],
          revalued: ["field-value-set", { fieldId: "fld_number", value: "26" }],
          valued: ["field-value-set", { fieldId: "fld_note", value: "First" }],
          cleared: ["field-value-cleared", { fieldId: "fld_name" }],
          reassigned: ["blueprint-assigned", { blueprintId: "bp_bare" }],
          misassigned: ["blueprint-assigned", { blueprintId: "bp_unknown" }],
          categorized: ["category-assigned", { categoryId: "cat_c" }],
          retagged: ["tags-set", { tags: ["foil"] }],
          published: ["published", { blueprintId: "bp_card" }],
          archived_since: ["archived"],
          removed: ["draft-removed"],
        };
        await shop();
        for (const [id, given] of Object.entries(cards)) await item("itm_" + id, given);
        for (const id of [...Object.keys(tampered), ...Object.keys(since), "unidentified"])
          await item(
            "itm_" + id,
            id === "refreshed_degraded"
              ? cards.degraded
              : id === "refreshed_untitled"
                ? { ...card, title: english("itm_refreshed_untitled") }
                : card,
          );
        await onItem("itm_linked", "external-product-reference-linked", {
          providerKey: "scry",
          externalKey: "x1",
          selectedOptions: [],
        });
        for (const providerKey of ["scry", "lorcana"])
          await onItem("itm_linked", "external-catalog-item-reference-linked", { providerKey, externalKey: "y1" });
        await project();
        for (const [id, set] of Object.entries(tampered))
          await inc.query(`UPDATE catalog_item_display_identities SET ${set} WHERE catalog_item_id=$1`, ["itm_" + id]);
        await inc.query("DELETE FROM catalog_item_display_identities WHERE catalog_item_id='itm_unidentified'");
        for (const [id, [type, payload]] of Object.entries(since)) await onItem("itm_" + id, type, payload);
        for (const [table, key] of [
          ["catalog_items", "catalog_item_id"],
          ["catalog_item_display_identities", "catalog_item_id"],
        ] as const)
          await alike(table, key, "itm_current", { catalog_item_id: "itm_streamless" });
        const shown = [cards, tampered, since]
          .flatMap((given) => Object.keys(given))
          .concat("unidentified", "streamless", "unknown")
          .map((id) => "itm_" + id);
        const published = await publish(" itm_current ", ...shown, "", "itm_current");
        await copy();
        await both("e-published", false);
        note("e-published-says", await outcomes(native, published));
        const republished = await publish(...shown);
        await copy();
        await both("e-published-again", false);
        note("e-published-again-says", await state(native, republished));
        await gone();
        // A template that changed since leaves every identity of its items behind.
        await shop();
        for (const id of ["itm_one", "itm_two"]) await item(id, card);
        await item("itm_short", cards.degraded);
        await project();
        await template("tpl_card", "revised", {
          target: { kind: "blueprint", id: "bp_card" },
          titleTemplate: "{field.card-name} no. {field.card-number}",
        });
        await project();
        const retitled = await publish("itm_one", "itm_two", "itm_short");
        await copy();
        await both("e-retitled");
        note("e-retitled-says", await outcomes(native, retitled));
        await gone();
        console.info("e: publishing");

        for (const status of ["draft", "active", "archived"] as const) await item("itm_" + status, { ...full, status });
        for (const id of ["itm_drafted", "itm_published", "itm_removed"]) await item(id, full);
        await project();
        await onItem("itm_published", "published", { blueprintId: "bp_a" });
        await onItem("itm_removed", "draft-removed");
        for (const table of itemTables)
          await alike(table, "catalog_item_id", "itm_draft", { catalog_item_id: "itm_streamless" });
        const dropped = ["draft", "drafted", "active", "archived", "published", "removed", "streamless"];
        const removals = [...dropped.map((id) => "itm_" + id), "itm_unknown"];
        const removed = await remove(" itm_draft ", ...removals, " ");
        await copy();
        await both("f-removed");
        note("f-removed-says", await state(native, removed), await outcomes(native, removed));
        const removedAgain = await remove(...removals);
        await copy();
        await both("f-removed-again");
        note("f-removed-again-says", await outcomes(native, removedAgain));
        await gone();
        console.info("f: removals");

        await batch(2);
        await drafts("itm_g");
        const contextless = [await activate(["fld_01"]), await remove("itm_g"), await publish("itm_g")];
        await inc.query("UPDATE catalog_authoring_bulk_jobs SET event_context=NULL WHERE job_id=ANY($1)", [
          contextless,
        ]);
        await copy();
        await both("g-contextless");
        for (const job of contextless)
          note("g-contextless-says", await state(native, job), await unitStates(native, job));
        await gone();
        // A stream no version of Catalog writes, and one whose head names an event it
        // does not have, fail their record and no other.
        await shop();
        await item("itm_card", card);
        await project();
        await batch(3);
        await drafts("itm_edited", "itm_removed", "itm_behind");
        await fact(streamOf("fields", "fld_01"), "field.repainted");
        for (const id of ["itm_card", "itm_edited", "itm_removed"]) await onItem(id, "repainted");
        await inc.query("UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=ANY($1)", [
          [streamOf("fields", "fld_03"), itemStream("itm_behind")],
        ]);
        const unread = [
          await activate(["fld_01", "fld_03", "fld_02"]),
          await edit({ action: "setTags", tags: ["alt"] }, chosen(["itm_edited"])),
          await publish("itm_card"),
          await remove("itm_removed", "itm_behind"),
        ];
        await copy();
        note("g-unread", await worked(), await ts(), await news());
        await parity(false);
        for (const db of [native, inc]) for (const job of unread) note("g-unread-says", await outcomes(db, job));
        await gone();
        console.info("g: refusals");

        // A job is tried ten times and a unit until it ends.
        await batch(3);
        const [spent, abandoned, last] = [
          await activate(["fld_01"]),
          await activate(["fld_02"]),
          await activate(["fld_03"]),
        ];
        await inc.query("UPDATE catalog_authoring_bulk_jobs SET attempt_count=10 WHERE job_id=$1", [spent]);
        await inc.query(
          "UPDATE catalog_authoring_bulk_jobs SET attempt_count=10,status='running',started_at=created_at,claim_owner_id='lost-worker',claimed_until=created_at WHERE job_id=$1",
          [abandoned],
        );
        await inc.query("UPDATE catalog_authoring_bulk_jobs SET attempt_count=9 WHERE job_id=$1", [last]);
        await copy();
        await both("h-attempts");
        for (const job of [spent, abandoned, last]) note("h-says", await state(native, job));
        await gone();
        await drafts("itm_worn");
        const worn = await remove("itm_worn");
        await inc.query("UPDATE catalog_authoring_bulk_work_units SET attempt_count=10 WHERE job_id=$1", [worn]);
        await copy();
        await both("h-unit");
        note("h-unit-says", await unitStates(native, worn), await state(native, worn));
        await gone();
        // Either fails a unit whose claims were lost ten times in a row, as its work may
        // be what ends the worker.
        await drafts("itm_fatal", "itm_nearly");
        const fatal = await remove("itm_fatal", "itm_nearly");
        await inc.query(
          "UPDATE catalog_authoring_bulk_jobs SET status='running',started_at=created_at WHERE job_id=$1",
          [fatal],
        );
        await inc.query(
          `UPDATE catalog_authoring_bulk_work_units SET state='running',attempt_count=10,claim_owner_id='lost-worker',
            claim_token='durable-job-claim_lost~'||CASE unit_id WHEN 'itm_fatal' THEN 9 ELSE 8 END,claimed_until=created_at WHERE job_id=$1`,
          [fatal],
        );
        await copy();
        note("h-lost", await probe(), await ts());
        for (const db of [native, inc]) note("h-lost-says", await unitStates(db, fatal), await state(db, fatal));
        await gone();
        // An item whose row it cannot read fails at once, and holds up none of the others.
        await shop();
        for (const id of ["itm_deep", "itm_shown"]) await item(id, card);
        await project();
        await inc.query(
          "UPDATE catalog_items SET field_values=(repeat('[',200)||repeat(']',200))::jsonb WHERE catalog_item_id='itm_deep'",
        );
        const deep = await publish("itm_deep", "itm_shown");
        await copy();
        note("h-unreadable", await probe(), await ts(), await news());
        for (const db of [native, inc]) note("h-unreadable-says", await unitStates(db, deep), await outcomes(db, deep));
        await gone();
        // A job that has fewer units than it was asked to change ends once it is five
        // minutes old, and one whose units have all ended ends at once.
        await drafts("itm_open");
        const young = await publish("itm_open");
        const unwritten = await remove("itm_open");
        const short = await publish("itm_open");
        const served = await remove("itm_open");
        await inc.query("DELETE FROM catalog_authoring_bulk_work_units WHERE job_id=ANY($1)", [[young, unwritten]]);
        await inc.query(
          `UPDATE catalog_authoring_bulk_work_units SET state='completed',attempt_count=1,completed_at=created_at,
            result=jsonb_build_object('itemId',unit_id,'result',jsonb_build_object('candidates',
              jsonb_build_array(jsonb_build_object('catalog_item_id',unit_id,'outcome',CASE unit_kind WHEN $1 THEN 'published' ELSE 'succeeded' END))))`,
          [PUBLISH],
        );
        await inc.query(
          "UPDATE catalog_authoring_bulk_jobs SET created_at=created_at-interval '5 minutes' WHERE job_id<>$1",
          [young],
        );
        await inc.query("UPDATE catalog_authoring_bulk_jobs SET progress=progress||'{\"total\":2}' WHERE job_id=$1", [
          short,
        ]);
        await copy();
        await both("h-open");
        for (const job of [young, unwritten, short, served])
          note("h-open-says", await state(native, job), await outcomes(native, job));
        await gone();
        console.info("h: attempts");

        // Another worker's claim is left alone for as long as it lasts, and one
        // unit claimed is as many as the workflow may have. The worker asks for a
        // pass even so.
        await batch(1);
        await drafts("itm_first", "itm_second");
        const taken = await activate(["fld_01"]);
        const first = await remove("itm_first");
        await remove("itm_second");
        await inc.query(
          "UPDATE catalog_authoring_bulk_jobs SET status='running',started_at=created_at,attempt_count=1,claim_owner_id='other-worker',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
          [taken],
        );
        await inc.query(
          "UPDATE catalog_authoring_bulk_jobs SET status='running',started_at=created_at WHERE job_id=$1",
          [first],
        );
        await inc.query(
          "UPDATE catalog_authoring_bulk_work_units SET state='running',attempt_count=1,claim_owner_id='other-worker',claim_token='durable-job-claim_other',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
          [first],
        );
        await copy();
        note("i-claimed", await probe({}, true), await ts(), await news());
        await parity();
        await lapse();
        await both("i-lapsed");
        note("i-says", await state(native, taken), await unitStates(native, first));
        await gone();
        console.info("i: claims of another worker");

        // A stream that moved meanwhile has the native lane decide again on what
        // the stream says now.
        const race = async (
          tag: string,
          job: string,
          streamId: string,
          type: string,
          payload: JsonObject = {},
          left?: () => Promise<string>,
        ): Promise<void> => {
          await copy();
          note(tag, ...(await raced(streamId, type, payload, probe)), await news(), ...(left ? [await left()] : []));
          for (const db of [native, inc]) note(tag + "-says", await state(db, job), await outcomes(db, job));
          await gone();
        };
        await batch(2);
        await race("j-status", await activate(["fld_01", "fld_02"]), streamOf("fields", "fld_01"), "field.activated");
        await batch(1);
        await race("j-quiet", await activate(["fld_01"]), streamOf("fields", "fld_01"), "field.configured");
        await drafts("itm_j");
        const merging = await edit({ action: "mergeTags", tags: ["foil"] }, chosen(["itm_j"]));
        await race("j-edit", merging, itemStream("itm_j"), "catalog-item.tags-set", { tags: ["alt"] }, () =>
          tagsOf("itm_j"),
        );
        await drafts("itm_j");
        await race("j-removal", await remove("itm_j"), itemStream("itm_j"), "catalog-item.tags-set", { tags: ["alt"] });
        await drafts("itm_j");
        await race("j-removed", await remove("itm_j"), itemStream("itm_j"), "catalog-item.draft-removed");
        for (const [tag, type, payload] of [
          ["j-publish", "tags-set", { tags: ["alt"] }],
          ["j-publish-outdated", "field-value-set", { fieldId: "fld_number", value: "26" }],
        ] as const) {
          await shop();
          await item("itm_j", card);
          await project();
          await race(tag, await publish("itm_j"), itemStream("itm_j"), "catalog-item." + type, payload);
        }
        console.info("j: streams that moved meanwhile");

        // A job that outlasts its slice waits for the lane's next pass, whoever
        // makes it, on the attempt it was claimed with. The incumbent leaves it be.
        const long = await activate(await batch(25));
        await copy();
        await hinder("PERFORM pg_sleep(0.6)");
        note("k-parked", await probe(), await state(native, long), await parts(long), await facts(native));
        note("k-left", await ts(native, control), await state(native, long));
        note("k-resumed", await probe({ owner: "another-worker" }), await state(native, long), await parts(long));
        note("k-done", await probe(), await state(native, long), await parts(long), await facts(native), await ts());
        await parity();
        await gone();
        // One parked on its last attempt still has it, though it counts one less meanwhile.
        const final = await activate(await batch(12));
        await inc.query("UPDATE catalog_authoring_bulk_jobs SET attempt_count=9 WHERE job_id=$1", [final]);
        await copy();
        note("k-last-parked", await probe(), await state(native, final));
        note("k-last-done", await probe(), await state(native, final), await ts());
        await unhinder();
        await parity();
        await gone();
        console.info("k: a job of several passes");

        // A worker told to stop gives its job back with the attempt refunded, once
        // what it had begun is saved, and takes no other unit.
        const halted = await activate(await batch(12));
        await copy();
        await hinder("PERFORM pg_sleep(0.2)");
        const stopping = start();
        await saved(halted, 1);
        stopping.stop();
        note("l-stopped", await stopping.receipt(), await state(native, halted), await parts(halted));
        note("l-waits", await probe());
        await lapse([native]);
        note("l-finished", await probe(), await state(native, halted), await facts(native), await ts());
        await parity(false);
        await sameEnd(halted);
        await gone();
        await unhinder();
        await drafts("itm_one", "itm_two");
        const pair = await remove("itm_one", "itm_two");
        await copy();
        await hinder("PERFORM pg_sleep(1)");
        const between = start();
        await until("a unit under way", asleep);
        between.stop();
        note("l-stopped-between", await between.receipt(), await unitStates(native, pair));
        note("l-units-finished", await probe(), await unitStates(native, pair), await ts());
        await unhinder();
        await parity();
        await gone();
        console.info("l: a worker that stops");

        // A worker that dies keeps the lease and its claim until they expire, and
        // the next goes on from what it saved, on another attempt. A record that
        // was changed is neither changed nor judged again.
        const orphan = await activate(await batch(12));
        await copy();
        await hinder("PERFORM pg_sleep(0.2)");
        const dying = start();
        await saved(orphan, 1);
        await until("its second part", asleep);
        await dying.crash();
        await until("the end of its session", async () => !(await busy(`usename='${roles[0]}'`)));
        note("m-crashed", await state(native, orphan), await facts(native), await probe({ owner: "another-worker" }));
        await control.query("UPDATE platform_control_leases SET expires_at=now()");
        note("m-still-claimed", await probe(), await ts(native, control));
        await lapse([native]);
        note("m-finished", await probe(), await state(native, orphan), await facts(native), await ts());
        await parity(false);
        await sameEnd(orphan);
        await gone();
        console.info("m: a worker that died");

        // Another worker takes the claim while the lane is at its second part.
        // That one stands and the lane writes nothing more.
        const stolen = await activate(await batch(12));
        await copy();
        const robbed = start();
        await saved(stolen, 1);
        await until("its second part", asleep);
        const thief = await native.connect();
        try {
          await thief.query("BEGIN");
          await thief.query("LOCK TABLE catalog_authoring_bulk_jobs IN EXCLUSIVE MODE");
          await thief.query(
            "UPDATE catalog_authoring_bulk_jobs SET claim_owner_id='other-worker',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
            [stolen],
          );
          await thief.query("COMMIT");
        } finally {
          thief.release();
        }
        note("n-robbed", await robbed.receipt(), await state(native, stolen), await facts(native));
        await lapse([native]);
        note("n-finished", await probe(), await state(native, stolen), await facts(native), await ts());
        await parity(false);
        await sameEnd(stolen);
        await gone();
        await unhinder();
        console.info("n: a claim taken over");

        // Another worker takes the lane's lease. What was under way is undone.
        const depose = async () => {
          await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
          await control.query(
            "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
        };
        const outlived = await activate(await batch(12));
        await copy();
        await hinder("PERFORM pg_sleep(0.3)");
        const deposed = start();
        await saved(outlived, 1);
        await until("its second part", asleep);
        await depose();
        note("o-deposed", await deposed.receipt(), await state(native, outlived), await facts(native));
        await control.query("DELETE FROM platform_control_leases");
        await lapse([native]);
        note("o-finished", await probe(), await state(native, outlived), await facts(native), await ts());
        await parity(false);
        await sameEnd(outlived);
        await gone();
        // The refresh of a display identity goes with the publication it was for. The
        // unit outlasts a renewal of the lease, which is when its loss is noticed.
        await unhinder();
        await shop();
        await item("itm_o", card);
        await project();
        await inc.query("UPDATE catalog_item_display_identities SET display_identity_hash='old'");
        const unpublished = await publish("itm_o");
        await copy();
        await hinder("PERFORM pg_sleep(3)");
        const publisher = start();
        await until("a unit under way", asleep);
        await depose();
        note("o-unit-deposed", await publisher.receipt(), await unitStates(native, unpublished), await facts(native));
        expect((await identities(native, copied)).map((row) => row.resolved)).toEqual([null]);
        await control.query("DELETE FROM platform_control_leases");
        await lapse([native]);
        note("o-unit-finished", await probe(), await unitStates(native, unpublished), await ts());
        await parity(false);
        await sameEnd(unpublished);
        await gone();
        await unhinder();
        console.info("o: a lease taken over");

        // What passes is tried again after a wait, twice as long each time. Meanwhile the
        // rest of a job in units waits too, and other jobs do not. What the database
        // refuses for good fails in the lane's own words.
        const hindered = async () => {
          await batch(1);
          await drafts("itm_p", "itm_then");
          const pair = [await activate(["fld_01"]), await remove("itm_p", "itm_then")] as const;
          await inc.query("UPDATE catalog_authoring_bulk_jobs SET attempt_count=5 WHERE job_id=$1", [pair[0]]);
          await inc.query("UPDATE catalog_authoring_bulk_work_units SET attempt_count=5 WHERE unit_id='itm_p'");
          await copy();
          return pair;
        };
        const [passing, passingUnits] = await hindered();
        await hinder("RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'", [native, inc]);
        note("p-passing", await probe(), await state(native, passing));
        note("p-passing-units", await unitStates(native, passingUnits), await state(native, passingUnits));
        note("p-waiting", await probe({}, true));
        note("p-incumbent", await ts(), await state(inc, passing), await outcomes(inc, passing));
        note("p-incumbent-units", await unitStates(inc, passingUnits), await outcomes(inc, passingUnits));
        await unhinder([native, inc]);
        // The unit waits as long as the job does, for 32 seconds after a sixth attempt.
        await native.query("UPDATE catalog_authoring_bulk_work_units SET updated_at=updated_at-interval '20 seconds'");
        note("p-still-waiting", await probe({}, true));
        await lapse([native]);
        note("p-passed", await probe(), await state(native, passing), await unitStates(native, passingUnits));
        await gone();
        const [refused, refusedUnits] = await hindered();
        await hinder("RAISE EXCEPTION 'never'", [native, inc]);
        note("p-refused", await probe(), await ts());
        for (const db of [native, inc]) {
          note("p-refused-says", await state(db, refused), await outcomes(db, refused));
          note("p-refused-units-say", await unitStates(db, refusedUnits), await outcomes(db, refusedUnits));
        }
        await unhinder([native, inc]);
        await parity(false);
        await gone();
        console.info("p: what the database refuses");

        // Those who wait for a job, and the projections of what it changed, hear
        // of each step from either.
        await batch(2);
        await drafts("itm_q");
        await activate(["fld_01", "fld_02"]);
        await remove("itm_q");
        await copy();
        await drainWakes();
        note("q-woke", await worked());
        const woken = await drainWakes();
        note("q-incumbent", await ts());
        expect(woken).toEqual(await drainWakes());
        note("q-wakes", ...channels.map((channel) => `${woken.filter((wake) => wake.channel === channel).length}`));
        await parity();
        await gone();
        console.info("q: wakes");

        // Both workers know the lane during a handover, and one has it at a time.
        await activate(await batch(12));
        await copy();
        await hinder("PERFORM pg_sleep(0.3)");
        const turn = start();
        await until("its turn", asleep);
        note(
          "r-meanwhile",
          await probe({ owner: "another-worker" }),
          await ts(native, control, { worker: "another-worker" }),
        );
        note("r-turn", await turn.receipt(), await ts());
        await parity();
        await gone();
        // What a stopped incumbent had changed is not changed again: the next lane
        // finds those records changed.
        const handed = await activate(await batch(12));
        await copy();
        const stop = new AbortController();
        const partial = ts(native, control, { signal: stop.signal });
        await saved(handed, 1);
        stop.abort();
        note("r-incumbent-stopped", await partial);
        await quiet();
        await lapse([native]);
        note("r-native-finished", await probe(), await facts(native), await ts());
        expect(
          (await outcomes(native, handed)).replaceAll(/failed Only draft fields can be activated\./gu, "succeeded"),
        ).toBe(await outcomes(inc, handed));
        await parity(false);
        await gone();
        await unhinder();
        // The incumbent takes a claim the native lane left once it expired, and
        // starts over. It leaves the parts of the native lane alone.
        const returned = await activate(await batch(25));
        await copy();
        await hinder("PERFORM pg_sleep(0.6)");
        note("r-parked", await probe(), await state(native, returned));
        await unhinder();
        await lapse([native]);
        note(
          "r-handed-back",
          await ts(native, control),
          await state(native, returned),
          await parts(returned),
          await facts(native),
          await probe(),
        );
        await gone();
        console.info("r: handover and handback");

        // An open repricing request of another context holds the category it was
        // priced by. A change closes it, and a request that has no terminal yet
        // is waited for.
        const reserved = async (ownerStreamId: string, request: string, status?: "OPEN" | "COMMITTED") => {
          const input = {
            reservationId: "res_" + request,
            operationId: "op_" + request,
            ownerStreamId,
            purpose: "repricing-catalog-category",
            resourceKey: ownerStreamId,
            consumer: { storeId: "marketplace", incarnation: "fixture", requestId: request },
            seal: { version: 0, storeIncarnation: "catalog-fixture" },
            target: { ownerStreamId },
            commandFingerprint: "print_" + request,
          };
          await inc.query(
            `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
              VALUES ($1,$2,$3,$4,$3,'marketplace','fixture',$5,0,'catalog-fixture',$6::text::jsonb,$7,'OPEN',now()-interval '1 day')`,
            [
              input.reservationId,
              input.operationId,
              ownerStreamId,
              input.purpose,
              request,
              JSON.stringify(input.target),
              input.commandFingerprint,
            ],
          );
          const settledAs = async (outcome: string) => {
            const binding = {
              consumerStoreId: "marketplace",
              consumerIncarnation: "fixture",
              requestId: request,
              commandFingerprint: input.commandFingerprint,
              target: input.target,
              reservations: [input],
              preparationDeadline: "2026-12-02T10:01:00.000Z",
            };
            for (const db of [terminals, otherTerminals])
              await db.query(
                "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,$2,$3::text::jsonb,now()-interval '1 day',now()-interval '1 day')",
                [request, outcome, JSON.stringify(binding)],
              );
          };
          if (status) await settledAs(status);
          return settledAs;
        };
        const priced = (id: string, category: string) => ownerPredicateKey("repricing-catalog-category", id, category);
        await drafts("itm_open", "itm_closed", "itm_apart", "itm_streamed");
        await reserved(priced("itm_open", "cat_a"), "open", "OPEN");
        await reserved(priced("itm_open", "cat_b"), "beside", "OPEN");
        await reserved(priced("itm_closed", "cat_a"), "closed", "COMMITTED");
        await reserved(itemStream("itm_streamed"), "streamed", "OPEN");
        await edit(
          { action: "assignCategory", categoryId: "cat_a" },
          chosen(["itm_open", "itm_closed", "itm_apart", "itm_streamed"]),
        );
        await copy();
        await both("s-settled");
        await gone();
        await drafts("itm_unsettled", "itm_after");
        const settledAs = await reserved(priced("itm_unsettled", "cat_a"), "unsettled");
        const unsettled = await edit(
          { action: "assignCategory", categoryId: "cat_a" },
          chosen(["itm_unsettled", "itm_after"]),
        );
        await copy();
        note("s-unsettled", await probe(), await state(native, unsettled), await facts(native));
        note("s-unsettled-incumbent", await ts(), await outcomes(inc, unsettled));
        await settledAs("COMMITTED");
        await lapse([native]);
        note("s-settled-since", await probe(), await state(native, unsettled), await outcomes(native, unsettled));
        expect((await owners(native, terminals)).reservations).toMatchObject([{ status: "RELEASED" }]);
        await gone();
        // One that is still held at the tenth attempt ends its job, at the claim after it.
        await drafts("itm_held");
        await reserved(priced("itm_held", "cat_a"), "held");
        const held = await edit({ action: "assignCategory", categoryId: "cat_a" }, chosen(["itm_held"]));
        await inc.query("UPDATE catalog_authoring_bulk_jobs SET attempt_count=9 WHERE job_id=$1", [held]);
        await copy();
        note("s-held", await probe(), await state(native, held));
        await lapse([native]);
        note("s-held-to-the-end", await probe(), await state(native, held), await facts(native));
        await gone();
        console.info("s: reserved categories");

        // Another transaction writes the display identity that a publication is
        // about to refresh. The native lane reads the item again.
        for (const [tag, set] of [
          ["t-overtaken", "title='Theirs'"],
          ["t-touched", "updated_at=now()"],
        ] as const) {
          await shop();
          await item("itm_t", card);
          await project();
          await inc.query("UPDATE catalog_item_display_identities SET display_identity_hash='old'");
          const overtaken = await publish("itm_t");
          await copy();
          const theirs = "UPDATE catalog_item_display_identities SET " + set;
          note(tag, await against(native, theirs, [], probe), await against(inc, theirs, [], () => ts()), await news());
          for (const db of [native, inc]) note(tag + "-says", await outcomes(db, overtaken));
          await gone();
        }
        console.info("t: display identities written meanwhile");

        expect(await schedules(control)).toEqual([{ runner_name: lane, interval_ms: 1, on_interval: true }]);
        expect(await schedules(otherControl)).toEqual([]);
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native pass took, worked through, changed and could not do; what the
// incumbent processed; what the native lane appended.
const RECEIPTS: readonly string[] = [
  "a-contended=contended | contended",
  "a-idle=ran 0 0 0 0 | processed 0 | ",
  "a-interval=ran 0 0 0 0 | not due | not due",
  "a-due-again=ran 0 0 0 0 | processed 0 | ",
  "b-changed=blueprint.archived 1, blueprint.deprecated 1, blueprint.published 4, catalog-item.archived 1, category.archived 1, category.deprecated 1, category.published 2, component.activated 2, component.archived 1, component.deprecated 1, dimension.activated 2, dimension.archived 1, dimension.deprecated 1, field.activated 2, field.archived 1, field.deprecated 1, reference-record.archived 1, reference-record.deprecated 1, reference-record.published 2, reference-type.archived 1, reference-type.deprecated 1, reference-type.published 2",
  "b-changed-says=blueprints_draft succeeded; blueprints_draft_since failed Only draft blueprints can be published.; blueprints_active skipped Only draft Blueprints can be published. Current status: active.; blueprints_active_since skipped Only draft Blueprints can be published. Current status: active.; blueprints_deprecated skipped Only draft Blueprints can be published. Current status: deprecated.; blueprints_deprecated_since skipped Only draft Blueprints can be published. Current status: deprecated.; blueprints_archived skipped Only draft Blueprints can be published. Current status: archived.; blueprints_archived_since skipped Only draft Blueprints can be published. Current status: archived.; blueprints_unnamed succeeded; blueprints_streamless failed Blueprint must be created first.; blueprints_unknown skipped Record was not found.; bp_unordered failed Published blueprints require a canonical order for every dimension.; bp_ordered succeeded; bp_partial failed Published blueprints require a canonical order for every dimension.; bp_twice failed Published blueprints require a canonical order for every dimension.; bp_fewer succeeded; bp_more failed Published blueprints require a canonical order for every dimension.; bp_closed failed Published blueprints require at least one allowed option for every dimension.",
  "b-changed-says=itm_draft skipped Only active Catalog Items can be archived in bulk. Current status: draft.; itm_active succeeded; itm_active_since failed Only draft or active items can be archived.; itm_archived skipped Only active Catalog Items can be archived in bulk. Current status: archived.; itm_streamless failed Catalog item must be created first.; itm_unknown skipped Record was not found.",
  "b-changed-again=",
  "b-changed-again-says=dimensions_draft failed Only draft dimensions can be activated.; dimensions_draft_since failed Only draft dimensions can be activated.; dimensions_active skipped Only draft Dimensions can be activated. Current status: active.; dimensions_active_since skipped Only draft Dimensions can be activated. Current status: active.; dimensions_deprecated skipped Only draft Dimensions can be activated. Current status: deprecated.; dimensions_deprecated_since skipped Only draft Dimensions can be activated. Current status: deprecated.; dimensions_archived skipped Only draft Dimensions can be activated. Current status: archived.; dimensions_archived_since skipped Only draft Dimensions can be activated. Current status: archived.; dimensions_unnamed failed Only draft dimensions can be activated.; dimensions_streamless failed Dimension must be created first.; dimensions_unknown skipped Record was not found.",
  "b-come=ran 1 1 1 0 | processed 1 | field.activated 23",
  "b-come-says=queued 0; queued 0; running 0; running 1 Name fld_01; running 11 Name fld_11; running 21 Name fld_21; completed 23",
  "c-filters=",
  "c-filters-found=55; 55; 17; 55; 22; 11; 8; Choose at least one record.; 55; 27; 9; Choose at least one record.; 55; 55; 17; 55; 22; 11; 8; Choose at least one record.; 55; 19; 28; 9; 14; 14; 55; 55; 55; 17; 55; 22; 11; 8; Choose at least one record.; 55; 27; 18; 19; 55; 39; 39; 17; 39; 16; 7; 8; Choose at least one record.; 39; 19; 19; 9; 11; 39; 39; 39; 17; 39; 16; 7; 8; Choose at least one record.; 39; 19; Choose at least one record.; 20; 17; 39; 55; 55; 17; 55; 22; 11; 8; Choose at least one record.; 55; 27; Choose at least one record.; 55; 55; 17; 55; 22; 11; 8; Choose at least one record.; 55; 27; 7; 4; Choose at least one record.; 19; 1; Choose at least one record.; 1; 55",
  "c-items=",
  "c-items-found=45; 45; 15; 45; 24; 9; Choose at least one record.; Choose at least one record.; 45; 10; 7; 6; 7; 4; 1; Choose at least one record.; 5; 10; 7; Choose at least one record.; 8; 15; 20; 45; 6; 3; Choose at least one record.; 15; 10; 11; 6; 5; 40; 45; 7",
  "d-edited=catalog-item.blueprint-assigned 6, catalog-item.category-assigned 7, catalog-item.category-removed 4, catalog-item.tags-set 21",
  "d-edited-says=itm_plain succeeded; itm_full succeeded; itm_active skipped A published item can only move to an active blueprint that adds options without changing or removing any existing choices.; itm_archived skipped Only draft or published items can change blueprint.; itm_odd succeeded; itm_published_since failed A published item can only move to an active blueprint that adds options without changing or removing any existing choices.; itm_archived_since skipped A published item can only move to an active blueprint that adds options without changing or removing any existing choices.; itm_retagged_since succeeded; itm_recategorized_since succeeded; itm_removed_since failed Only draft or published items can change blueprint.; itm_streamless failed Catalog item must be created first.; itm_unknown skipped Catalog Item was not found.",
  "d-edited-says=itm_plain succeeded; itm_full succeeded; itm_active succeeded; itm_archived skipped Archived Catalog Items cannot be modified.; itm_odd succeeded; itm_published_since succeeded; itm_archived_since failed Archived items cannot be modified.; itm_retagged_since succeeded; itm_recategorized_since failed Item already belongs to that category.; itm_removed_since failed Removed draft items cannot be modified.; itm_streamless failed Catalog item must be created first.; itm_unknown skipped Catalog Item was not found.",
  "d-edited-says=itm_plain skipped Catalog Item does not belong to that category.; itm_full succeeded; itm_active succeeded; itm_archived skipped Archived Catalog Items cannot be modified.; itm_odd skipped Catalog Item does not belong to that category.; itm_published_since succeeded; itm_archived_since failed Archived items cannot be modified.; itm_retagged_since succeeded; itm_recategorized_since failed Item does not belong to that category.; itm_removed_since failed Removed draft items cannot be modified.; itm_streamless failed Catalog item must be created first.; itm_unknown skipped Catalog Item was not found.",
  "d-edited-says=itm_plain succeeded; itm_full succeeded; itm_active succeeded; itm_archived skipped Archived Catalog Items cannot be modified.; itm_odd succeeded; itm_published_since succeeded; itm_archived_since failed Archived items cannot be modified.; itm_retagged_since succeeded; itm_recategorized_since succeeded; itm_removed_since failed Removed draft items cannot be modified.; itm_streamless failed Catalog item must be created first.; itm_unknown skipped Catalog Item was not found.",
  "d-merged=catalog-item.tags-set 3",
  'd-merged-says=itm_plain succeeded; itm_full succeeded; itm_active succeeded; itm_archived skipped Archived Catalog Items cannot be modified.; itm_removed_since failed Removed draft items cannot be modified. | ["Beta", "foil"] | ["alt", "Beta", "foil"]',
  "d-merged=catalog-item.tags-set 1",
  'd-merged-says=itm_plain succeeded; itm_full skipped Catalog Item already has those tags.; itm_active skipped Catalog Item already has those tags.; itm_archived skipped Archived Catalog Items cannot be modified.; itm_removed_since skipped Catalog Item already has those tags. | ["alt"] | ["foil", "alt"]',
  "d-merged-since=ran 1 1 1 0 | processed 1 | catalog-item.tags-set 1",
  'd-merged-since-says=itm_retagged_since succeeded | ["Beta", "zeta"]',
  "d-refused=ran 31 31 31 0 | processed 31 | ",
  "d-refused-says=Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Bulk blueprint assignment requires a blueprint ID.; Bulk category edits require a category ID.; Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Catalog Item bulk edit operation is invalid.; Bulk tag edits require at least one tag.; Bulk tag edits require at least one tag.; Catalog authoring bulk job requires a selection.; Catalog authoring bulk job requires a selection.; Catalog Item bulk edit operation is invalid.; Bulk tag edits require at least one tag.; Choose at least one Catalog Item to edit.; Choose at least one record.; Unknown bulk action: paint.; Choose at least one Catalog Item to edit.; Choose at least one record.; Unknown bulk action: paint.; Choose at least one Catalog Item to edit.; Choose at least one record.; Unknown bulk action: paint.; Catalog authoring bulk job requires a selection.; Catalog authoring bulk job requires a selection.; Unknown bulk action: publish.",
  "d-missing-size=",
  "d-promo=catalog-item.blueprint-assigned 1",
  "d-back=",
  "e-published=catalog-item.display-identity-resolved 2, catalog-item.published 12",
  "e-published-says=itm_active skipped Only draft Catalog Items can be bulk published.; itm_archived skipped Only draft Catalog Items can be bulk published.; itm_archived_since failed Only draft items can be published.; itm_bad_locale failed Locale codes must be valid BCP 47 language tags.; itm_bare skipped Catalog Item requires a blueprint before publish.; itm_blank failed Localized text maps require an English value.; itm_british failed Display identity is unavailable. Retry after Catalog projections recover.; itm_categorized failed Display identity is outdated. Recheck and retry publication.; itm_cleared failed Missing required field values: Name fld_name.; itm_current published; itm_degraded failed Display identity is degraded. Missing: field.card-number.; itm_english_less failed Localized text maps require an English value.; itm_foreign failed Localized text maps currently require English as the default locale.; itm_japanese published; itm_linked published; itm_misassigned failed Catalog Item blueprint must be active before publish.; itm_noted published; itm_object_tokens failed Display identity is unavailable. Retry after Catalog projections recover.; itm_odd_language skipped Catalog Item was not found.; itm_odd_tokens failed Display identity is unavailable. Retry after Catalog projections recover.; itm_old_version failed Display identity is unavailable. Retry after Catalog projections recover.; itm_orphaned published; itm_orphaned_unnamed skipped Missing required field values: unnamed field (fld_gone).; itm_published failed Only draft items can be published.; itm_reassigned failed Display identity is outdated. Recheck and retry publication.; itm_refreshed published; itm_refreshed_degraded failed Display identity is degraded. Missing: field.card-number.; itm_refreshed_status published; itm_refreshed_subtitle published; itm_refreshed_template published; itm_refreshed_untitled published; itm_removed failed Only draft items can be published.; itm_retagged published; itm_retitled failed Display identity is outdated. Recheck and retry publication.; itm_revalued failed Display identity is outdated. Recheck and retry publication.; itm_streamless failed Catalog item must be created first.; itm_subtitled failed Display identity is outdated. Recheck and retry publication.; itm_translated failed Display identity is outdated. Recheck and retry publication.; itm_unapproved skipped Catalog Item blueprint must be active before publish.; itm_unidentified failed Display identity is unavailable. Retry after Catalog projections recover.; itm_unknown skipped Catalog Item was not found.; itm_unknown_blueprint skipped Catalog Item blueprint must be active before publish.; itm_unnamed skipped Missing required field values: Name fld_name.; itm_unsorted_tokens failed Display identity is unavailable. Retry after Catalog projections recover.; itm_untemplated failed Display identity is degraded. Missing: template.; itm_untitled published; itm_untitled_british failed Display identity is unavailable. Retry after Catalog projections recover.; itm_untitled_short failed Display identity is degraded. Missing: field.card-number.; itm_valued failed Display identity is outdated. Recheck and retry publication.",
  "e-published-again=",
  "e-published-again-says=completed completed 49/49 attempt 0 failed 40 published 0 skipped 9",
  "e-retitled=ran 3 3 3 0 | processed 3 | catalog-item.published 2",
  "e-retitled-says=itm_one published; itm_short failed Display identity is degraded. Missing: field.card-number.; itm_two published",
  "f-removed=ran 8 8 5 0 | processed 8 | catalog-item.draft-removed 2",
  "f-removed-says=completed completed 8/8 attempt 0 failed 3 skipped 3 succeeded 2 | itm_active skipped Only draft items can be removed.; itm_archived skipped Only draft items can be removed.; itm_draft succeeded; itm_drafted succeeded; itm_published failed Only draft items can be removed.; itm_removed failed Only draft items can be removed.; itm_streamless failed Catalog item must be created first.; itm_unknown skipped Catalog Item was not found.",
  "f-removed-again=ran 8 8 5 0 | processed 8 | ",
  "f-removed-again-says=itm_active skipped Only draft items can be removed.; itm_archived skipped Only draft items can be removed.; itm_draft failed Only draft items can be removed.; itm_drafted failed Only draft items can be removed.; itm_published failed Only draft items can be removed.; itm_removed failed Only draft items can be removed.; itm_streamless failed Catalog item must be created first.; itm_unknown skipped Catalog Item was not found.",
  "g-contextless=ran 3 3 3 0 | processed 3 | ",
  "g-contextless-says=failed failed 0/1 attempt 1 Catalog authoring bulk job is missing event context. | ",
  "g-contextless-says=completed completed 1/1 attempt 0 failed 0 skipped 0 succeeded 0 | itm_g failed attempt 1 Catalog authoring bulk job is missing event context.",
  "g-contextless-says=completed completed 1/1 attempt 0 failed 0 published 0 skipped 0 | itm_g failed attempt 1 Catalog authoring bulk job is missing event context.",
  "g-unread=ran 5 5 5 0 | processed 5 | field.activated 1",
  "g-unread-says=fld_01 failed Bulk action failed.; fld_03 failed Bulk action failed.; fld_02 succeeded",
  "g-unread-says=itm_edited failed Bulk edit failed.",
  "g-unread-says=itm_card failed Catalog Item publication failed.",
  "g-unread-says=itm_behind failed Catalog Item removal failed.; itm_removed failed Catalog Item removal failed.",
  "g-unread-says=fld_01 failed Unhandled variant: catalog.field.repainted; fld_03 failed Bulk action failed.; fld_02 succeeded",
  "g-unread-says=itm_edited failed Unhandled variant: catalog.catalog-item.repainted",
  "g-unread-says=itm_card failed Unhandled variant: catalog.catalog-item.repainted",
  "g-unread-says=itm_behind failed Catalog Item removal failed.; itm_removed failed Unhandled variant: catalog.catalog-item.repainted",
  "h-attempts=ran 3 1 1 2 | processed 1 | field.activated 1",
  "h-says=failed queued 0/1 attempt 10 Durable job retry attempts exhausted.",
  "h-says=failed queued 0/1 attempt 10 Durable job retry attempts exhausted.",
  "h-says=completed completed 1/1 attempt 10 failed 0 skipped 0 succeeded 1",
  "h-unit=ran 1 1 1 0 | processed 1 | catalog-item.draft-removed 1",
  "h-unit-says=itm_worn completed attempt 11 | completed completed 1/1 attempt 0 failed 0 skipped 0 succeeded 1",
  "h-lost=ran 2 1 1 1 | processed 2",
  "h-lost-says=itm_fatal failed attempt 11 Catalog authoring bulk work unit failed.; itm_nearly completed attempt 11 | completed completed 2/2 attempt 0 failed 0 skipped 0 succeeded 1",
  "h-lost-says=itm_fatal failed attempt 11 Catalog authoring bulk work unit failed.; itm_nearly completed attempt 11 | completed completed 2/2 attempt 0 failed 0 skipped 0 succeeded 1",
  "h-unreadable=ran 2 1 1 1 | processed 2 | catalog-item.published 1",
  "h-unreadable-says=itm_deep failed attempt 1 Catalog authoring bulk work unit failed.; itm_shown completed attempt 1 | itm_shown published",
  "h-unreadable-says=itm_deep skipped attempt 1; itm_shown completed attempt 1 | itm_deep skipped Missing required field values: Name fld_name.; itm_shown published",
  "h-open=ran 3 3 3 0 | processed 1 | ",
  "h-open-says=queued queued 0/1 attempt 0 for 0s | ",
  "h-open-says=failed failed 0/1 attempt 0 Catalog authoring bulk job is missing enumerated work units. | ",
  "h-open-says=failed failed 1/2 attempt 0 Catalog authoring bulk job is missing enumerated work units. | ",
  "h-open-says=completed completed 1/1 attempt 0 failed 0 skipped 0 succeeded 1 | itm_open succeeded",
  "i-claimed=ran 0 0 0 0 | processed 0 | ",
  "i-lapsed=ran 3 3 3 0 | processed 3 | catalog-item.draft-removed 2, field.activated 1",
  "i-says=completed completed 1/1 attempt 2 failed 0 skipped 0 succeeded 1 | itm_first completed attempt 2",
  "j-status=ran 1 1 1 0 | processed 1 | field.activated 1",
  "j-status-says=completed completed 2/2 attempt 1 failed 1 skipped 0 succeeded 1 | fld_01 failed Only draft fields can be activated.; fld_02 succeeded",
  "j-status-says=completed completed 2/2 attempt 1 failed 1 skipped 0 succeeded 1 | fld_01 failed Bulk action failed.; fld_02 succeeded",
  "j-quiet=ran 1 1 1 0 | processed 1 | field.activated 1",
  "j-quiet-says=completed completed 1/1 attempt 1 failed 0 skipped 0 succeeded 1 | fld_01 succeeded",
  "j-quiet-says=completed completed 1/1 attempt 1 failed 1 skipped 0 succeeded 0 | fld_01 failed Bulk action failed.",
  'j-edit=ran 1 1 1 0 | processed 1 | catalog-item.tags-set 1 | ["alt", "foil"]',
  "j-edit-says=completed completed 1/1 attempt 1 failed 0 skipped 0 succeeded 1 | itm_j succeeded",
  "j-edit-says=completed completed 1/1 attempt 1 failed 1 skipped 0 succeeded 0 | itm_j failed Bulk edit failed.",
  "j-removal=ran 1 1 1 0 | processed 1 | catalog-item.draft-removed 1",
  "j-removal-says=completed completed 1/1 attempt 0 failed 0 skipped 0 succeeded 1 | itm_j succeeded",
  "j-removal-says=completed completed 1/1 attempt 0 failed 1 skipped 0 succeeded 0 | itm_j failed Catalog Item removal failed.",
  "j-removed=ran 1 1 1 0 | processed 1 | ",
  "j-removed-says=completed completed 1/1 attempt 0 failed 1 skipped 0 succeeded 0 | itm_j failed Only draft items can be removed.",
  "j-removed-says=completed completed 1/1 attempt 0 failed 1 skipped 0 succeeded 0 | itm_j failed Catalog Item removal failed.",
  "j-publish=ran 1 1 1 0 | processed 1 | catalog-item.published 1",
  "j-publish-says=completed completed 1/1 attempt 0 failed 0 published 1 skipped 0 | itm_j published",
  "j-publish-says=completed completed 1/1 attempt 0 failed 1 published 0 skipped 0 | itm_j failed Catalog Item publication failed.",
  "j-publish-outdated=ran 1 1 1 0 | processed 1 | ",
  "j-publish-outdated-says=completed completed 1/1 attempt 0 failed 1 published 0 skipped 0 | itm_j failed Display identity is outdated. Recheck and retry publication.",
  "j-publish-outdated-says=completed completed 1/1 attempt 0 failed 1 published 0 skipped 0 | itm_j failed Catalog Item publication failed.",
  "k-parked=ran 1 1 1 0 | running running 11/25 attempt 1 parked | 2 of 4 parts | 11 facts on 11 streams",
  "k-left=processed 0 | running running 11/25 attempt 1 parked",
  "k-resumed=ran 1 1 1 0 | running running 21/25 attempt 1 parked | 3 of 4 parts",
  "k-done=ran 1 1 1 0 | completed completed 25/25 attempt 1 failed 0 skipped 0 succeeded 25 | 0 of 0 parts | 25 facts on 25 streams | processed 1",
  "k-last-parked=ran 1 1 1 0 | running running 11/12 attempt 9 parked",
  "k-last-done=ran 1 1 1 0 | completed completed 12/12 attempt 10 failed 0 skipped 0 succeeded 12 | processed 1",
  "l-stopped=ran 1 1 1 0 | queued running 11/12 attempt 0 for 10s | 2 of 3 parts",
  "l-waits=ran 0 0 0 0",
  "l-finished=ran 1 1 1 0 | completed completed 12/12 attempt 1 failed 0 skipped 0 succeeded 12 | 12 facts on 12 streams | processed 1",
  "l-stopped-between=ran 1 1 1 0 | itm_one completed attempt 1; itm_two queued attempt 0",
  "l-units-finished=ran 1 1 1 0 | itm_one completed attempt 1; itm_two completed attempt 1 | processed 2",
  "m-crashed=running running 1/12 attempt 1 claimed | 1 facts on 1 streams | contended",
  "m-still-claimed=ran 0 0 0 0 | processed 0",
  "m-finished=ran 1 1 1 0 | completed completed 12/12 attempt 2 failed 0 skipped 0 succeeded 12 | 12 facts on 12 streams | processed 1",
  "n-robbed=ran 1 0 0 0 | running running 11/12 attempt 1 claimed | 11 facts on 11 streams",
  "n-finished=ran 1 1 1 0 | completed completed 12/12 attempt 2 failed 0 skipped 0 succeeded 12 | 12 facts on 12 streams | processed 1",
  "o-deposed=lease lost | running running 1/12 attempt 1 claimed | 1 facts on 1 streams",
  "o-finished=ran 1 1 1 0 | completed completed 12/12 attempt 2 failed 0 skipped 0 succeeded 12 | 12 facts on 12 streams | processed 1",
  "o-unit-deposed=lease lost | itm_o running attempt 1 | 0 facts on 0 streams",
  "o-unit-finished=ran 1 1 1 0 | itm_o completed attempt 2 | processed 1",
  "p-passing=ran 2 0 0 2 | queued running 0/1 attempt 6 for 32s",
  "p-passing-units=itm_p queued attempt 6; itm_then queued attempt 0 | running queued 0/2 attempt 0",
  "p-waiting=ran 0 0 0 0",
  "p-incumbent=processed 3 | completed completed 1/1 attempt 6 failed 1 skipped 0 succeeded 0 | fld_01 failed Bulk action failed.",
  "p-incumbent-units=itm_p failed attempt 6 Catalog Item removal failed.; itm_then failed attempt 1 Catalog Item removal failed. | itm_p failed Catalog Item removal failed.; itm_then failed Catalog Item removal failed.",
  "p-still-waiting=ran 0 0 0 0",
  "p-passed=ran 3 3 3 0 | completed completed 1/1 attempt 7 failed 0 skipped 0 succeeded 1 | itm_p completed attempt 7; itm_then completed attempt 1",
  "p-refused=ran 3 0 0 2 | processed 3",
  "p-refused-says=failed failed 0/1 attempt 6 Catalog authoring bulk job failed. | ",
  "p-refused-units-say=itm_p failed attempt 6 Catalog authoring bulk work unit failed.; itm_then failed attempt 1 Catalog authoring bulk work unit failed. | ",
  "p-refused-says=completed completed 1/1 attempt 6 failed 1 skipped 0 succeeded 0 | fld_01 failed Bulk action failed.",
  "p-refused-units-say=itm_p failed attempt 6 Catalog Item removal failed.; itm_then failed attempt 1 Catalog Item removal failed. | itm_p failed Catalog Item removal failed.; itm_then failed Catalog Item removal failed.",
  "q-woke=ran 2 2 2 0",
  "q-incumbent=processed 2",
  "q-wakes=3 | 6",
  "r-meanwhile=contended | contended",
  "r-turn=ran 1 1 1 0 | processed 1",
  "r-incumbent-stopped=processed 0",
  "r-native-finished=ran 1 1 1 0 | 12 facts on 12 streams | processed 1",
  "r-parked=ran 1 1 1 0 | running running 11/25 attempt 1 parked",
  "r-handed-back=processed 1 | completed completed 25/25 attempt 2 failed 11 skipped 0 succeeded 14 | 2 of 4 parts | 25 facts on 25 streams | ran 0 0 0 0",
  "s-settled=ran 1 1 1 0 | processed 1 | catalog-item.category-assigned 4",
  "s-unsettled=ran 1 0 0 1 | queued running 0/2 attempt 1 for 1s | 0 facts on 0 streams",
  "s-unsettled-incumbent=processed 1 | itm_unsettled failed Bulk edit failed.; itm_after succeeded",
  "s-settled-since=ran 1 1 1 0 | completed completed 2/2 attempt 2 failed 0 skipped 0 succeeded 2 | itm_unsettled succeeded; itm_after succeeded",
  "s-held=ran 1 0 0 1 | queued running 0/1 attempt 10 for 60s",
  "s-held-to-the-end=ran 1 0 0 1 | failed running 0/1 attempt 10 Durable job retry attempts exhausted. | 0 facts on 0 streams",
  "t-overtaken=ran 1 1 1 0 | processed 1 | catalog-item.published 1",
  "t-overtaken-says=itm_t published",
  "t-overtaken-says=itm_t failed Display identity is outdated. Recheck and retry publication.",
  "t-touched=ran 1 1 1 0 | processed 1 | catalog-item.published 1",
  "t-touched-says=itm_t published",
  "t-touched-says=itm_t published",
];
