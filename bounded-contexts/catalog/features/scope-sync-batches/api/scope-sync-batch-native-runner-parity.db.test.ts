import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as catalogModule } from "../../../index";
import {
  all,
  asked,
  others,
  schemaPool,
  servicesOf,
  until,
} from "../../source-observations/api/bulk-review-jobs-native-runner-parity.test-support";
import { createScopeSyncBatchStore } from "../read-model/store";
import { createScopeSyncBatchWorker } from "./worker";

const name = "catalog_scope_sync_batch_runner_parity";
const roles = ["scope_sync_target_writer", "scope_sync_lease_writer"] as const;
/** Each role's own schema, then the incumbent's. */
const schemas = ["scope_sync_native", "scope_sync_control", "scope_sync_incumbent"] as const;
const JOBS = "catalog_source_observation_integration_durable_jobs";
const BATCHES = "catalog_scope_sync_batches";
const UNITS = "catalog_scope_sync_batch_units";
const TTL = 120_000;

function configuration() {
  const url = process.env.CATALOG_SCOPE_SYNC_BATCH_RUNNER_URL,
    marker = process.env.CATALOG_SCOPE_SYNC_BATCH_RUNNER_MARKER,
    binary = process.env.CATALOG_SCOPE_SYNC_BATCH_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_SCOPE_SYNC_BATCH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url && new RegExp(`^postgresql://${name}:[0-9a-f]{64}@127\\.0\\.0\\.1:[1-9]\\d{0,4}/${name}$`, "u").test(url)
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
    throw new Error("invalid catalog scope sync batch runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    const fresh = await db.query(
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [name, "catalog-scope-sync-batch-runner-parity:" + marker, roles, major],
    );
    expect(fresh.rows).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      // No statement may read a time in the session's zone.
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const native = schemaPool(raw, schemas[0]);
  const control = schemaPool(raw, schemas[1]);
  const inc = schemaPool(raw, schemas[2]);
  // One migration looks for this table's columns in every schema, so the first copy's is out of sight for the second.
  const seen = "catalog_tcgplayer_automation_domain_rate_limits";
  await bootstrapContextDatabase(catalogModule, native);
  await native.query(`ALTER TABLE ${seen} RENAME TO ${seen}_aside`);
  await bootstrapContextDatabase(catalogModule, inc);
  await native.query(`ALTER TABLE ${seen}_aside RENAME TO ${seen}`);
  await control.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT,UPDATE ON ${BATCHES},${UNITS} TO ${roles[0]};
        GRANT SELECT ON ${JOBS} TO ${roles[0]}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${roles[1]};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${roles[1]}`);
  return { native, control, inc, passwords };
}

type Pass = Readonly<{ receipt: () => Promise<string>; crash: () => Promise<void> }>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: readonly string[],
  work: (start: (owner?: string) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-scope-sync-batch-runner-"));
  try {
    const cert = await createCertificates(dir);
    // The file the managed client trusts under RUNNER_TEMP in CI mode.
    const ca = join(dir, "digitalocean-managed-postgres-ca.pem");
    await copyFile(cert.caA, ca);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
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
      await work((owner = "scope-sync-worker") => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 90_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => (result += chunk));
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => {});
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, interval: 1, owner }));
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("scope sync batch runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
            return receipt;
          },
          crash: async () => {
            proc.kill("SIGKILL");
            expect(await done).toBe(false);
          },
        };
      });
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** One import of a run: how its run is linked to it, and the job itself unless it has none. */
type Child = Readonly<{
  link?: string;
  provider?: string;
  unit?: string;
  error?: string;
  job?: Readonly<{
    status: string;
    phase?: string;
    claimed?: string;
    result?: JsonObject;
    error?: string;
    scope?: JsonObject;
    context?: JsonObject;
  }>;
}>;
type Run = Readonly<{
  status?: string;
  error?: string;
  selected?: number;
  children?: readonly Child[];
  context?: JsonObject;
}>;
type Scope = Readonly<{ state?: string; run?: Run | null; claimed?: string }>;

const BUDGET = {
  maxScopesPerTurn: 1,
  defaultProviderConcurrency: 1,
  providerConcurrency: {},
  providerRequestLimits: {},
  creditedProviderRequestLimits: {},
  providerFailureThreshold: 3,
};
const done = (failed = 0, outcomes: readonly JsonObject[] = []) => ({ failed, outcomes });
const completed: Child = { job: { status: "completed", phase: "completed", result: done() } };

/** Puts a batch, the runs of its scopes and their imports in both copies, the scopes a minute apart. */
async function given(
  both: readonly PgQueryable[],
  batch: string,
  scopes: readonly Scope[],
  { budget = {}, status = "running", age = 0 }: { budget?: JsonObject; status?: string; age?: number } = {},
) {
  for (const db of both) {
    await db.query(
      `INSERT INTO ${BATCHES} (batch_id,selection,budget,plan_fingerprint,preview,status,event_context,created_at,updated_at)
        VALUES ($1,'{}',$2,$1,'{}',$3,$4,'2026-01-01'::timestamptz+$5*interval '1 hour','2026-01-02')`,
      [batch, JSON.stringify({ ...BUDGET, ...budget }), status, JSON.stringify(asked), age],
    );
    for (const [n, { state = "running", run, claimed }] of scopes.entries()) {
      const runId = run === undefined || run === null ? null : `run_${batch}_${n}`;
      await db.query(
        `INSERT INTO ${UNITS} (batch_id,scope_record_id,ordinal,plan,provider_keys,state,sync_run_id,attempt_count,claim_owner_id,claimed_until,created_at,updated_at)
          VALUES ($1,$2,$3,'{}',ARRAY['tcgdex'],$4,$5,1,CASE WHEN $6::text IS NOT NULL THEN 'another' END,now()+$6::interval,
            '2026-01-01','2026-01-01'::timestamptz+($7*60+$3)*interval '1 minute')`,
        [batch, "scope_" + n, n, state, run === null ? "run_lost" : runId, claimed ?? null, age],
      );
      if (!run) continue;
      const children = run.children ?? [];
      const links = children.map((child, at) => ({
        providerKey: child.provider ?? "tcgdex",
        unitKey: child.unit ?? "tcgdex:pokemon:single-card:reference-data",
        childJobId: child.job ? `${runId}_${at}` : null,
        syncRunLinkState: child.link ?? "attached-to-child-payload",
        errorMessage: child.error ?? null,
      }));
      const unit = { childExecutionScope: {} };
      await job(db, runId!, "catalog-sync-scope", {
        status: run.status ?? "completed",
        payload: {
          scope: {},
          preview: {},
          selectedUnits: Array.from({ length: run.selected ?? children.length }, () => unit),
        },
        result: { childJobs: links },
        error: run.error,
        context: run.context,
      });
      for (const [at, child] of children.entries())
        if (child.job)
          await job(db, `${runId}_${at}`, "import", {
            ...child.job,
            payload: { action: "import", scope: { provider: "tcgdex", ...child.job.scope } },
          });
    }
  }
}

function job(
  db: PgQueryable,
  id: string,
  kind: string,
  of: {
    status: string;
    phase?: string;
    claimed?: string;
    payload: JsonObject;
    result?: JsonObject;
    error?: string;
    context?: JsonObject;
  },
) {
  return db.query(
    `INSERT INTO ${JOBS} (job_id,job_kind,status,payload,progress,result,error_message,event_context,claimed_until,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now()+$9::interval,now(),now())`,
    [
      id,
      kind,
      of.status,
      JSON.stringify(of.payload),
      JSON.stringify({ phase: of.phase ?? "queued", completed: 0, total: 1 }),
      of.result ? JSON.stringify(of.result) : null,
      of.error ?? null,
      JSON.stringify(of.context ?? asked),
      of.claimed ?? null,
    ],
  );
}

/** What a batch and its scopes say. Times are only told as set or not, and a claim as how long it lasts. */
const said = (db: PgQueryable, batch: string) =>
  all(
    db,
    `SELECT concat_ws(' ',b.status,CASE WHEN b.completed_at IS NOT NULL THEN 'ended' END,
        CASE WHEN b.updated_at>now()-interval '1 hour' THEN 'told' END,'|',
        (SELECT string_agg(concat_ws(' ',u.scope_record_id,u.state,u.sync_run_id,u.attempt_count,u.error_message,u.claim_owner_id,
            CASE WHEN u.claimed_until>now() THEN 'until '||(ceil(extract(epoch FROM u.claimed_until-now())/60))||' min' END,
            CASE WHEN u.completed_at IS NOT NULL THEN 'ended' END),', ' ORDER BY u.ordinal)
          FROM ${UNITS} u WHERE u.batch_id=b.batch_id)) AS says
      FROM ${BATCHES} b WHERE b.batch_id=$1`,
    [batch],
  ).then((rows) => String(rows[0]!.says));

const config = configuration();

it.skipIf(!config)(
  "ends the scopes and batches of finished sync runs natively as the incumbent does",
  async () => {
    if (!config) throw new Error("missing catalog scope sync batch fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const receipts: string[] = [];
    try {
      const { native, control, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const { sourceObservations } = servicesOf(inc);
      const incumbent = createScopeSyncBatchWorker({
        repository: createScopeSyncBatchStore(inc).repository,
        enqueueCatalogSyncRun: () => Promise.reject(new Error("no scope starts here")),
        getCatalogSyncRun: sourceObservations.getCatalogSyncRun,
      });
      const turn = () => incumbent.processNext({ claimOwnerId: "scope-sync-worker", claimTtlMs: TTL });
      await withProbe(config, passwords, async (start) => {
        const pass = () => start().receipt();
        const note = (label: string, line: string) => receipts.push(label + "=" + line);
        const both = [native, inc] as const;
        /** One turn of each over what is there, which must leave the same. */
        const agreed = async (label: string, ...batches: string[]) => {
          const [ran] = [await pass(), await turn()];
          note(label, ran);
          for (const batch of batches) {
            const says = await said(native, batch);
            expect(says, label + " " + batch).toBe(await said(inc, batch));
            note(label + "-" + batch, says);
          }
        };

        // An idle turn.
        note("a-idle", await pass());

        // One run of each end, alone in its batch.
        const failing = (job: Partial<NonNullable<Child["job"]>>, child: Child = {}): Run => ({
          children: [{ ...child, job: { status: "failed", phase: "failed", ...job } }],
        });
        const reason = (words: string) => done(2, [{ status: "failed", reason: words }]);
        const ends: Readonly<Record<string, Run | null>> = {
          whole: { children: [completed, completed] },
          reused: { children: [{ link: "reused-settled-child-job" }] },
          waiting: { children: [completed, { job: { status: "queued" } }] },
          busy: { children: [{ job: { status: "running", phase: "processing", claimed: "1 hour" } }] },
          stale: { children: [{ job: { status: "running", phase: "processing", claimed: "-1 hour" } }] },
          pruned: { children: [{ link: "attached-to-child-payload" }] },
          fanning: { status: "running", selected: 1 },
          unfanned: { status: "failed", selected: 1, error: "Scryfall request failed with HTTP 503." },
          lost: null,
          foreign: { children: [completed], context: others as unknown as JsonObject },
          stranger: { children: [{ job: { ...completed.job!, context: others as unknown as JsonObject } }] },
          short: { children: [completed], selected: 2 },
          refused: failing({ error: "MTGJSON request failed with HTTP 429." }),
          quoting: failing({ error: "it said <secret>" }),
          partial: {
            children: [{ job: { ...completed.job!, result: reason("Scryfall request failed with HTTP 500.") } }],
          },
          counted: { children: [{ job: { ...completed.job!, result: reason("something else") } }, completed] },
          extension: failing({ error: "provider-response-unqualified" }),
          absent: failing({ error: "extension-unavailable" }),
          cancelled: failing({ error: "Operator cancelled provider import job." }),
          unlinked: { children: [{ link: "child-enqueue-failed", error: "It was refused." }] },
          scrydex: failing(
            {
              result: reason(
                "Catalog provider 'scrydex' source observation normalization failed at normalizedObservation.fields.name.en: x.",
              ),
            },
            { provider: "scrydex" },
          ),
        };
        for (const [label, run] of Object.entries(ends)) {
          await given(both, label, [{ run }]);
          await agreed("e", label);
          for (const db of both) await db.query(`DELETE FROM ${BATCHES} WHERE batch_id=$1`, [label]);
        }

        // A batch's scopes end one after another, and it says how they ended together.
        await given(both, "mixed", [
          { run: { children: [completed] } },
          { run: ends.refused },
          { state: "queued" },
          { state: "cancelled" },
        ]);
        await agreed("m-first", "mixed");
        await agreed("m-second", "mixed");
        for (const db of both) await db.query(`UPDATE ${UNITS} SET state='cancelled' WHERE state='queued'`);
        // Several in a turn, if the batch allows. Claimed scopes and ended batches are left alone.
        const whole = { run: { children: [completed] } };
        await given(both, "many", [whole, whole, { ...whole, claimed: "1 hour" }, { ...whole, claimed: "-1 hour" }], {
          budget: { maxScopesPerTurn: 2 },
        });
        await given(both, "over", [whole], { status: "cancelled", age: -1 });
        await given(both, "later", [whole], { age: 1 });
        await agreed("s-two", "many", "over", "later");
        await agreed("s-rest", "many", "over", "later");
        await agreed("s-none", "many", "over", "later");

        // Each runtime ends one of a batch's two scopes, and the second of them ends the batch.
        await given([native], "twice", [whole, whole]);
        const other = createScopeSyncBatchWorker({
          repository: createScopeSyncBatchStore(native).repository,
          enqueueCatalogSyncRun: () => Promise.reject(new Error("no scope starts here")),
          getCatalogSyncRun: servicesOf(native).sourceObservations.getCatalogSyncRun,
        });
        note("t-both", await pass());
        expect(await other.processNext({ claimOwnerId: "other", claimTtlMs: TTL })).toBe(1);
        note("t-both-says", await said(native, "twice"));

        // A worker that dies while it ends a scope leaves it as it was, and the next one ends it.
        await given([native], "killed", [whole]);
        await native.query(`CREATE FUNCTION hold() RETURNS trigger LANGUAGE plpgsql AS
          $$BEGIN PERFORM pg_sleep(30); RETURN NEW; END$$;
          CREATE TRIGGER hold BEFORE UPDATE ON ${BATCHES} FOR EACH ROW EXECUTE FUNCTION hold();
          GRANT EXECUTE ON FUNCTION hold() TO ${roles[0]}`);
        const killed = start("dying-worker");
        const sleeping = () =>
          pools.admin.query("SELECT FROM pg_stat_activity WHERE usename=$1 AND wait_event='PgSleep'", [roles[0]]);
        await until("a scope is being ended", async () => (await sleeping()).rows.length > 0);
        await killed.crash();
        await pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=ANY($1)", [
          [...roles],
        ]);
        await until("its sessions ended", async () => (await sleeping()).rows.length === 0);
        await native.query(`DROP TRIGGER hold ON ${BATCHES}`);
        note("k-killed", await said(native, "killed"));
        note("k-held", await pass());
        await control.query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'");
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("k-next", await pass());
        note("k-next-says", await said(native, "killed"));

        // A database that refuses ends the pass and not the scope.
        await given([native], "hindered", [whole]);
        await native.query(`REVOKE UPDATE ON ${BATCHES} FROM ${roles[0]}`);
        note("d-refused", await pass());
        note("d-refused-says", await said(native, "hindered"));
        await native.query(`GRANT UPDATE ON ${BATCHES} TO ${roles[0]}`);
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("d-again", await pass());
        note("d-again-says", await said(native, "hindered"));
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
    expect(receipts).toEqual([
      "a-idle=ran 0 0",
      "e=ran 1 1",
      "e-whole=completed ended told | scope_0 completed run_whole_0 1 ended",
      "e=ran 1 1",
      "e-reused=completed ended told | scope_0 completed run_reused_0 1 ended",
      "e=ran 1 0",
      "e-waiting=running | scope_0 running run_waiting_0 1 scope-sync-worker until 2 min",
      "e=ran 1 0",
      "e-busy=running | scope_0 running run_busy_0 1 scope-sync-worker until 2 min",
      "e=ran 1 0",
      "e-stale=running | scope_0 running run_stale_0 1 scope-sync-worker until 2 min",
      "e=ran 1 0",
      "e-pruned=running | scope_0 running run_pruned_0 1 scope-sync-worker until 2 min",
      "e=ran 1 0",
      "e-fanning=running | scope_0 running run_fanning_0 1 scope-sync-worker until 2 min",
      "e=ran 1 1",
      "e-unfanned=failed ended told | scope_0 failed run_unfanned_0 1 Scryfall request failed with HTTP 503. ended",
      "e=ran 1 1",
      "e-lost=failed ended told | scope_0 failed run_lost 1 Scope Sync Run was not found while reconciling the batch unit. ended",
      "e=ran 1 1",
      "e-foreign=failed ended told | scope_0 failed run_foreign_0 1 Scope Sync Run was not found while reconciling the batch unit. ended",
      "e=ran 1 0",
      "e-stranger=running | scope_0 running run_stranger_0 1 scope-sync-worker until 2 min",
      "e=ran 1 1",
      "e-short=failed ended told | scope_0 failed run_short_0 1 Scope Sync Run ended partial. ended",
      "e=ran 1 1",
      "e-refused=failed ended told | scope_0 failed run_refused_0 1 MTGJSON request failed with HTTP 429. ended",
      "e=ran 1 1",
      "e-quoting=failed ended told | scope_0 failed run_quoting_0 1 Scope Sync Run ended failed: tcgdex / tcgdex:pokemon:single-card:reference-data (failed). ended",
      "e=ran 1 1",
      "e-partial=failed ended told | scope_0 failed run_partial_0 1 Scryfall request failed with HTTP 500. ended",
      "e=ran 1 1",
      "e-counted=failed ended told | scope_0 failed run_counted_0 1 Scope Sync Run ended partial: tcgdex / tcgdex:pokemon:single-card:reference-data (partial, 2 failed). ended",
      "e=ran 1 1",
      "e-extension=failed ended told | scope_0 failed run_extension_0 1 provider-response-unqualified ended",
      "e=ran 1 1",
      "e-absent=failed ended told | scope_0 failed run_absent_0 1 extension-unavailable ended",
      "e=ran 1 1",
      "e-cancelled=failed ended told | scope_0 failed run_cancelled_0 1 Scope Sync Run ended cancelled: tcgdex / tcgdex:pokemon:single-card:reference-data (cancelled). ended",
      "e=ran 1 1",
      "e-unlinked=failed ended told | scope_0 failed run_unlinked_0 1 Scope Sync Run ended failed: tcgdex / tcgdex:pokemon:single-card:reference-data (failed). ended",
      "e=ran 1 1",
      "e-scrydex=failed ended told | scope_0 failed run_scrydex_0 1 source-observation-normalization-failed: normalizedObservation.fields.name ended",
      "m-first=ran 1 1",
      "m-first-mixed=running told | scope_0 completed run_mixed_0 1 ended, scope_1 running run_mixed_1 1, scope_2 queued 1, scope_3 cancelled 1",
      "m-second=ran 1 1",
      "m-second-mixed=queued told | scope_0 completed run_mixed_0 1 ended, scope_1 failed run_mixed_1 1 MTGJSON request failed with HTTP 429. ended, scope_2 queued 1, scope_3 cancelled 1",
      "s-two=ran 2 2",
      "s-two-many=running told | scope_0 completed run_many_0 1 ended, scope_1 completed run_many_1 1 ended, scope_2 running run_many_2 1 another until 60 min, scope_3 running run_many_3 1 another",
      "s-two-over=cancelled | scope_0 running run_over_0 1",
      "s-two-later=running | scope_0 running run_later_0 1",
      "s-rest=ran 2 2",
      "s-rest-many=running told | scope_0 completed run_many_0 1 ended, scope_1 completed run_many_1 1 ended, scope_2 running run_many_2 1 another until 60 min, scope_3 completed run_many_3 1 ended",
      "s-rest-over=cancelled | scope_0 running run_over_0 1",
      "s-rest-later=completed ended told | scope_0 completed run_later_0 1 ended",
      "s-none=ran 0 0",
      "s-none-many=running told | scope_0 completed run_many_0 1 ended, scope_1 completed run_many_1 1 ended, scope_2 running run_many_2 1 another until 60 min, scope_3 completed run_many_3 1 ended",
      "s-none-over=cancelled | scope_0 running run_over_0 1",
      "s-none-later=completed ended told | scope_0 completed run_later_0 1 ended",
      "t-both=ran 1 1",
      "t-both-says=completed ended told | scope_0 completed run_twice_0 1 ended, scope_1 completed run_twice_1 1 ended",
      "k-killed=running | scope_0 running run_killed_0 1",
      "k-held=contended",
      "k-next=ran 1 1",
      "k-next-says=completed ended told | scope_0 completed run_killed_0 1 ended",
      "d-refused=scope refused",
      "d-refused-says=running | scope_0 running run_hindered_0 1",
      "d-again=ran 1 1",
      "d-again-says=completed ended told | scope_0 completed run_hindered_0 1 ended",
    ]);
  },
  600_000,
);
