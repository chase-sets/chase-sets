import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { bootstrapContextDatabase, composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { module as catalogModule } from "../../../index";
import { all, schemaPool, told, type Pass } from "./bulk-review-jobs-native-runner-parity.test-support";
import { createCatalogProviderIntegrationProfileVersionStore } from "./provider-integration-profile-store";

export const name = "catalog_integration_jobs_runner_parity";
export const lane = "job:catalog.source-observation-integration-jobs.lane-1";
export const WORKER = "integration-jobs-worker";
export const JOBS = "catalog_source_observation_integration_durable_jobs";
export const JOB_EVENTS = "catalog_source_observation_integration_job_events";
export const UNITS = "catalog_source_observation_integration_work_units";
/** The checks of an account that is paid, and the lists that were read with it. */
export const PAID = [
  "catalog_scope_sync_count_history",
  "catalog_scope_sync_count_usage_authority",
  "catalog_provider_option_query_cache",
] as const;
/** What the worker asks before it takes the host for a pass, as its registry of native jobs has it. */
export const PENDING =
  "SELECT 1 WHERE EXISTS (SELECT 1 FROM catalog_source_observation_integration_durable_jobs WHERE job_kind IN" +
  " ('import') AND ((status = 'running' AND claim_owner_id IN" +
  " ('parked:job:catalog.source-observation-integration-jobs.lane-1'," +
  " 'parked:job:catalog.source-observation-integration-jobs.lane-1~last')) OR ((status = 'queued' OR (status =" +
  " 'running' AND claimed_until <= now())) AND next_eligible_at <= now()))) OR EXISTS (SELECT 1 FROM" +
  " catalog_source_observation_integration_work_units AS unit JOIN" +
  " catalog_source_observation_integration_durable_jobs AS job ON job.job_id = unit.job_id WHERE job.status IN" +
  " ('queued', 'running') AND job.job_kind IN ('reapply') AND ((unit.state = 'running' AND unit.claim_owner_id =" +
  " 'parked:job:catalog.source-observation-integration-jobs.lane-1') OR ((unit.state = 'queued' OR (unit.state =" +
  " 'running' AND unit.claimed_until <= now())) AND (job.status = 'queued' OR unit.job_id NOT IN (SELECT job_id" +
  " FROM catalog_source_observation_integration_work_units WHERE state = 'queued' AND attempt_count > 0 AND" +
  " updated_at > now() - LEAST(60000, 1000 * power(2, LEAST(attempt_count - 1, 10))) * interval '1" +
  " millisecond'))))) OR EXISTS (SELECT 1 FROM catalog_source_observation_integration_durable_jobs AS job WHERE" +
  " job.status IN ('queued', 'running') AND job.job_kind IN ('reapply') AND (job.claimed_until IS NULL OR" +
  " job.claimed_until <= now()) AND (job.status <> 'queued' OR coalesce(job.progress->>'total', '') = '0' OR" +
  " job.created_at <= now() - interval '5 minutes') AND NOT EXISTS (SELECT 1 FROM" +
  " catalog_source_observation_integration_work_units AS unit WHERE unit.job_id = job.job_id AND unit.state NOT IN" +
  " ('completed', 'failed', 'skipped'))) OR EXISTS (SELECT 1 FROM catalog_scope_sync_batch_units AS unit JOIN" +
  " catalog_scope_sync_batches AS batch ON batch.batch_id = unit.batch_id WHERE unit.state IN ('queued', 'running')" +
  " AND batch.status IN ('queued', 'running') AND (unit.claimed_until IS NULL OR unit.claimed_until < now())) OR" +
  " EXISTS (SELECT 1 FROM catalog_set_name_requests AS request WHERE request.closed_at IS NULL AND CASE WHEN" +
  " request.deadline IS NULL THEN NOT EXISTS (SELECT 1 FROM catalog_set_name_requests AS opened WHERE" +
  " opened.closed_at IS NULL AND opened.deadline IS NOT NULL) ELSE request.deadline <= clock_timestamp() OR" +
  " (request.attempt_until <= clock_timestamp() AND (request.attempts = 2 OR EXISTS (SELECT 1 FROM" +
  " catalog_sealed_request_parts AS part WHERE part.request_id = request.request_id))) END)";
export const roles = [
  "integration_jobs_target_writer",
  "integration_jobs_lease_writer",
  "integration_jobs_terminal_writer",
] as const;
/** Each role's own schema, then the incumbent's three. */
export const schemas = [
  "integration_jobs_native",
  "integration_jobs_control",
  "integration_jobs_terminals",
  "integration_jobs_incumbent",
  "incumbent_control",
  "incumbent_terminals",
] as const;
export const RUN = "run_imported";
export const UNIT = "scryfall:mtg:single-card:reference-data";
export const PICTURES = "scryfall:mtg:single-card:image-evidence";
/** To these the incumbent says who asks. */
const INTRODUCED = ["https://api.scryfall.com/", "https://db.ygoprodeck.com/"];
export const SET = "https://api.scryfall.com/cards/search?q=set%3Atsp&unique=prints";
export const CARD = "https://api.scryfall.com/cards/";

export type Settings = Readonly<Record<string, string>>;

/**
 * What a job's readers were told, in order. A turn says again that its job runs whenever it renews the claim, which
 * goes by the clock. So what is said of a running job twice in a row counts once. The incumbent then also names the
 * card of a TCGdex set it is at, where the lane names the set, so that is left out of what the incumbent said.
 */
export async function heard(db: PgQueryable, isIncumbent = false) {
  const said = await told(db, JOBS, JOB_EVENTS);
  for (const row of said) expect(Object.values(row)).not.toContain(false);
  const running = (row: (typeof said)[number]) => {
    const { status, progress, scope } = JSON.parse(String(row.snapshot)) as {
      status?: unknown;
      scope?: { provider?: unknown } | null;
      progress?: { currentName?: unknown } | null;
    };
    if (status !== "running") return undefined;
    return { isTcgdex: scope?.provider === "tcgdex", name: String(progress?.currentName) };
  };
  const isWaitedFor = (row: (typeof said)[number]) => {
    const now = running(row);
    return !!now?.isTcgdex && now.name.startsWith("Card ");
  };
  return said
    .filter((row) => !(isIncumbent && isWaitedFor(row)))
    .filter((row, i, kept) => !(running(row) && isDeepStrictEqual(row, kept[i - 1])));
}

export function configuration() {
  const url = process.env.CATALOG_INTEGRATION_JOBS_RUNNER_URL,
    marker = process.env.CATALOG_INTEGRATION_JOBS_RUNNER_MARKER,
    binary = process.env.CATALOG_INTEGRATION_JOBS_RUNNER_BINARY,
    // The program that makes a picture's sizes, which only reapplies need.
    maker = process.env.CATALOG_INTEGRATION_JOBS_RUNNER_PICTURE_MAKER ?? "",
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_INTEGRATION_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_integration_jobs_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_integration_jobs_runner_parity$/u.test(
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
    throw new Error("invalid catalog integration jobs runner fixture");
  return { url: u, marker, binary, maker, major: Number(major) };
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
          [name, "catalog-integration-jobs-runner-parity:" + marker, roles, major],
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
  // Catalog's whole deployed schema, its migrations included, with the profiles a deployment seeds.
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
  await createCatalogProviderIntegrationProfileVersionStore(inc).seedProfileVersions();
  // Units activated at the same instant are listed in no certain order.
  await inc.query(`UPDATE catalog_provider_integration_profile_versions v SET activated_at=v.activated_at-n*interval '1 second'
        FROM (SELECT provider_key,profile_key,profile_version,row_number() OVER (ORDER BY provider_key,profile_key,profile_version) AS n
          FROM catalog_provider_integration_profile_versions) AS placed
        WHERE (v.provider_key,v.profile_key,v.profile_version)=(placed.provider_key,placed.profile_key,placed.profile_version)`);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The requests that may have reserved an item's category have their terminals in Marketplace.
  for (const db of [terminals, otherTerminals]) {
    await db.query(composeModuleSchemaSql({ schemaSql: "" }));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await db.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
    await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  }
  await native.query(`GRANT SELECT ON catalog_provider_integration_profile_versions TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE ON catalog_scope_sync_state,event_store_streams TO ${roles[0]};
        GRANT SELECT,UPDATE ON ${JOBS} TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE ON ${UNITS} TO ${roles[0]};
        GRANT SELECT ON catalog_dimensions,catalog_fields,catalog_components,catalog_blueprints,catalog_categories,
          catalog_admin_category_list_pages,catalog_admin_catalog_item_list_pages,catalog_admin_catalog_item_detail_pages,
          catalog_items,catalog_external_product_references,catalog_external_catalog_item_references,catalog_display_templates,
          catalog_item_aliases,catalog_reference_record_aliases TO ${roles[0]};
        GRANT UPDATE ON catalog_provider_integration_profile_versions TO ${roles[0]};
        GRANT SELECT,UPDATE ON event_owner_stream_reservations TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE ON event_owner_stream_invalidations TO ${roles[0]};
        GRANT SELECT ON catalog_provider_scope_mappings,catalog_provider_scope_observations,catalog_merge_candidates,
          catalog_source_observations TO ${roles[0]};
        GRANT SELECT ON catalog_scope_records,catalog_reference_types,catalog_reference_records,event_subscription_checkpoints,
          event_projection_recovery_markers,event_projection_group_generations,event_projection_blocked_streams TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_sync_fanout_leases,catalog_source_observation_alias_candidates TO ${roles[0]};
        GRANT SELECT,INSERT ON ${JOB_EVENTS},event_store_events TO ${roles[0]};
        GRANT SELECT ON catalog_scope_sync_batches,catalog_scope_sync_batch_units TO ${roles[0]};
        GRANT SELECT,INSERT ON ${PAID[0]} TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE ON ${PAID[1]},${PAID[2]} TO ${roles[0]};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${roles[0]}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${roles[1]};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${roles[1]}`);
  await terminals.query(`GRANT SELECT ON event_configuration_store_identity TO ${roles[2]};
        GRANT SELECT,UPDATE ON event_request_terminals TO ${roles[2]}`);
  return { native, control, terminals, inc, otherControl, otherTerminals, passwords };
}

/** What the stand-in answers at one address, and what it waits for before it does. */
export type Reply = Readonly<{
  status?: number;
  body?: string;
  hangsUp?: true;
  cutShort?: true;
  /** Where the answer sends the one who asked, for `https://host/path`. */
  to?: string;
  held?: () => Promise<unknown>;
  /** How long it asks to be left alone. */
  retryAfter?: string;
  /** The answers to those who ask first after a look at what was asked, one each. */
  before?: readonly Reply[];
}>;
export type World = Readonly<Record<string, Reply>>;
/** An answer that ends before its stated length. */
export const cutShort = (body: string): Reply => ({ body, cutShort: true });
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stands in for every provider on this machine, at `<base>/host/path` for `https://host/path`. */
export async function startProvider() {
  let world: World = {};
  const heard: string[] = [];
  const server = createServer((request, response) => {
    const address = "https:/" + (request.url ?? "");
    const isIntroduced = INTRODUCED.some((host) => address.startsWith(host));
    const says = isIntroduced ? `${request.headers["user-agent"]} ${request.headers.accept} ` : "";
    const { accept, "x-api-key": key, "x-team-id": team } = request.headers;
    const shows = address.startsWith("https://api.scrydex.com/") ? `${key} ${team} ${accept} ` : "";
    const said = says + shows + address;
    const earlier = heard.filter((one) => one === said).length;
    heard.push(said);
    const known = world[address];
    const reply = known?.before?.[earlier] ?? known ?? { status: 404, body: JSON.stringify({ object: "error" }) };
    void Promise.resolve(reply.held?.()).then(() => {
      if (reply.hangsUp) return response.destroy();
      const body = Buffer.from(reply.body ?? "");
      response.writeHead(reply.status ?? 200, {
        "content-type": "application/json",
        "content-length": body.length + (reply.cutShort ? 1 : 0),
        ...(reply.retryAfter && { "retry-after": reply.retryAfter }),
        ...(reply.to && { location: reply.to.replace("https:/", "") }),
      });
      if (!reply.cutShort) return response.end(body);
      return response.write(body, () => response.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    says: (next: World) => {
      world = next;
    },
    /** What was asked since the last look. */
    heard: () => heard.splice(0),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export type ProbeInput = Readonly<{
  interval?: number;
  owner?: string;
  /** How many passes it makes one after another. */
  passes?: number;
  /** How many milliseconds it waits between two of them. */
  rest?: number;
  settings?: Settings;
  pictures?: Readonly<Record<string, string>>;
}>;

export async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  base: string,
  work: (start: (input?: ProbeInput) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-integration-jobs-runner-"));
  try {
    const cert = await createCertificates(dir);
    // The file the managed client trusts under RUNNER_TEMP in CI mode.
    const ca = join(dir, "digitalocean-managed-postgres-ca.pem");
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
          sslrootcert: ca,
        }).toString();
        return u.href;
      });
      const start = (input: ProbeInput = {}): Pass => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 90_000,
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
        const given = {
          ...{ target, control, terminals, base, wakes: true, marker: config.marker },
          ...{ interval: 1, owner: WORKER },
        };
        proc.stdin.write(JSON.stringify({ ...given, ...input }) + "\n");
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("catalog integration jobs runner exited without receipt");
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
      await copyFile(cert.caB, ca);
      expect(await start().receipt()).toBe("session refused");
      await copyFile(cert.caA, ca);
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const numberOf = (id: string) => id.replace(/\D/gu, "") || "0";
/** A card as the provider writes it, with what `given` says of it instead. */
export const card = (id: string, given: JsonObject = {}): JsonObject => ({
  object: "card",
  id,
  oracle_id: "oracle-" + id,
  name: "Card " + id,
  lang: "en",
  released_at: "2006-10-06",
  uri: CARD + id,
  set: "tsp",
  set_id: "set-tsp",
  set_name: "Time Spiral",
  collector_number: numberOf(id),
  rarity: "rare",
  artist: "Someone",
  image_uris: { normal: `https://cards.fixture.invalid/${id}.jpg`, png: `https://cards.fixture.invalid/${id}.png` },
  prices: { usd: "1.00" },
  finishes: ["nonfoil"],
  tcgplayer_id: 1000 + Number(numberOf(id)),
  ...given,
});
export const page = (cards: readonly unknown[], next?: string) => ({
  body: JSON.stringify({ object: "list", has_more: next !== undefined, next_page: next, data: cards }),
});
export const cards = (count: number) => Array.from({ length: count }, (_, i) => card("c" + (i + 1)));

export const observed = "stream_id LIKE 'catalog.source-observation-%'";
/** The streams of candidates and Items, which the end of an import writes. */
export const matched = "(stream_id LIKE 'catalog.merge-candidate-%' OR stream_id LIKE 'catalog.item-%')";
// Every column of the events of observations but the ids and times of the lane's own.
export const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,(payload-'observedAt')::text AS payload,
        NOT payload?'observedAt' OR performed_by_user_id<>'usr_asker' OR (payload->>'observedAt'~'^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND (payload->>'observedAt')::timestamptz BETWEEN recorded_at-interval '2 minutes' AND recorded_at+interval '1 second') AS observed,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        row_number() OVER (PARTITION BY performed_by_user_id ORDER BY global_position) AS turn
        FROM event_store_events WHERE ${observed} ORDER BY stream_id,stream_version`,
  );
/**
 * Every column of the events of candidates and Items. A time of the lane's own is only said to be one, and that of a
 * member by which revision of its observation it is.
 */
export const decisions = async (db: PgQueryable) => {
  const revisions = await all(
    db,
    `SELECT payload->>'observationId' AS id,payload->>'observedAt' AS at,stream_version AS version FROM event_store_events
        WHERE ${observed} AND payload?'observedAt' ORDER BY global_position`,
  );
  const instant = (id: unknown, at: unknown) => `${String(id)} ${Date.parse(String(at))}`;
  const revision = new Map(revisions.map(({ id, at, version }) => [instant(id, at), version]));
  const rows = await all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' OR performed_by_user_id<>'usr_asker' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at::text AS recorded_at FROM event_store_events WHERE ${matched} ORDER BY stream_id,stream_version`,
  );
  return rows.map(({ recorded_at: recordedAt, payload, ...row }) => {
    const end = Date.parse(String(recordedAt));
    const isOwn = (time: string) => Date.parse(time) > end - 120_000 && Date.parse(time) <= end + 1_000;
    const said: unknown = JSON.parse(String(payload), function (this: Record<string, unknown>, key, value: unknown) {
      if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/u.test(value)) return value;
      if (key === "observedAt")
        return `revision ${String(revision.get(instant(this.observationId, value)) ?? value)} in ${value.length}`;
      return isOwn(value) ? "then" : value;
    });
    return { ...row, payload: JSON.stringify(said) };
  });
};
/** All of what `PAID` holds. A time of the lane's own is only said to be one, and how long a list counts is told. */
export const paidFor = async (db: PgQueryable) => {
  const rows = await all(
    db,
    `SELECT 1 AS part,to_jsonb(h)::text AS kept FROM ${PAID[0]} h UNION ALL SELECT 2,to_jsonb(u)::text FROM ${PAID[1]} u
      UNION ALL SELECT 3,(to_jsonb(c)||jsonb_build_object('expires_at',(expires_at-fetched_at)::text,
        'stale_until',(stale_until-fetched_at)::text))::text FROM ${PAID[2]} c`,
  );
  const own = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  const lines = rows.map(({ part, kept }) => {
    const isNew = (time: string) => Math.abs(Date.now() - Date.parse(time)) < 180_000;
    const said: unknown = JSON.parse(String(kept), (key, value: unknown) => {
      if (typeof value !== "string") return value;
      if (key === "event_id") return own.test(value) ? "its own" : value;
      if (!/^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|\+00:00)$/u.test(value) || !isNew(value)) return value;
      return value.endsWith("Z") ? `then in ${value.length}` : "then";
    });
    return `${String(part)} ${JSON.stringify(said)}`;
  });
  return lines.sort();
};
export const scopes = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(s)-ARRAY['last_started_at','last_completed_at','updated_at'])::text AS kept,
        last_started_at IS NOT NULL AS has_started,last_completed_at IS NOT NULL AS has_ended,
        COALESCE(last_completed_at>=last_started_at,true) AS in_order,updated_at>now()-interval '10 minutes' AS recent
        FROM catalog_scope_sync_state s ORDER BY scope_key,provider_key,unit_key`,
  );
