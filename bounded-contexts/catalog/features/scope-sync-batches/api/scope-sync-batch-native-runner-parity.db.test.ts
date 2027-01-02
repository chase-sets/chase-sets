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
import { PENDING } from "../../source-observations/api/integration-jobs-native-runner-parity.test-support";
import { createCatalogProviderIntegrationProfileVersionStore } from "../../source-observations/api/provider-integration-profile-store";
import {
  BATCHES,
  BUDGET,
  JOBS,
  JOB_EVENTS,
  LEASES,
  LINKS,
  PARTS,
  RECORDS,
  REQUESTS,
  SETS,
  STATE,
  TTL,
  UNITS,
  WORKER,
  said,
  startsOf,
  type Pass,
  type Start,
} from "./scope-sync-batch-starts-parity.test-support";
import { PAID } from "./scope-sync-batch-paid-parity.test-support";

const name = "catalog_scope_sync_batch_runner_parity";
const roles = ["scope_sync_target_writer", "scope_sync_lease_writer"] as const;
/** Each role's own schema, then the incumbent's. */
const schemas = ["scope_sync_native", "scope_sync_control", "scope_sync_incumbent"] as const;

const WAKES = "catalog_source_observation_durable_job_events";
type Listener = Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
  on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
};

/** Hears the wakes of the import jobs from here on. */
async function wakesOf(raw: PgTransactionalPool) {
  const listener = (await raw.connect()) as Listener;
  const wakes: string[] = [];
  listener.on("notification", ({ payload }) => {
    const { emittedAt: _, ...told } = JSON.parse(payload ?? "null") as Record<string, unknown>;
    wakes.push(JSON.stringify(told));
  });
  await listener.query("LISTEN " + WAKES);
  /** The wakes since the last look, once one of its own came after them. */
  const heard = async () => {
    await raw.query("SELECT pg_notify($1,'{\"own\":true}')", [WAKES]);
    await until("its own wake", async () => wakes.includes('{"own":true}'));
    return wakes.splice(0).filter((wake) => wake !== '{"own":true}');
  };
  return { heard, release: () => listener.release() };
}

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
  await createCatalogProviderIntegrationProfileVersionStore(inc).seedProfileVersions();
  // Units activated at the same instant are listed in no certain order.
  await inc.query(`UPDATE catalog_provider_integration_profile_versions v SET activated_at=v.activated_at-n*interval '1 second'
        FROM (SELECT provider_key,profile_key,profile_version,row_number() OVER (ORDER BY provider_key,profile_key,profile_version) AS n
          FROM catalog_provider_integration_profile_versions) AS placed
        WHERE (v.provider_key,v.profile_key,v.profile_version)=(placed.provider_key,placed.profile_key,placed.profile_version)`);
  await native.query(`GRANT SELECT,UPDATE ON ${BATCHES},${UNITS} TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE ON ${JOBS},${STATE} TO ${roles[0]};
        GRANT SELECT,INSERT ON ${[JOB_EVENTS, ...LINKS].join()} TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE ON ${REQUESTS},catalog_source_observation_integration_work_units TO ${roles[0]};
        GRANT SELECT,UPDATE ON ${PARTS} TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE,DELETE ON ${LEASES} TO ${roles[0]};
        GRANT SELECT ON catalog_provider_integration_profile_versions,catalog_provider_scope_mappings,catalog_merge_candidates,${[SETS, RECORDS, ...PAID]}
          TO ${roles[0]}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${roles[1]};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${roles[1]}`);
  return { native, control, inc, passwords };
}

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: readonly string[],
  work: (start: Start) => Promise<void>,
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
      await work(({ owner = WORKER, variables = {}, lane } = {}): Pass => {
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
        const set = { NODE_ENV: process.env.NODE_ENV, DEPLOYMENT_ENVIRONMENT: process.env.DEPLOYMENT_ENVIRONMENT };
        const given = { target, control, marker: config.marker, interval: 1, owner };
        proc.stdin.end(JSON.stringify({ ...given, lane, variables: { ...set, ...variables } }));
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

const config = configuration();

it.skipIf(!config)(
  "starts and ends the scopes of a batch natively as the incumbent does",
  async () => {
    if (!config) throw new Error("missing catalog scope sync batch fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const receipts: string[] = [];
    try {
      const { native, control, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const incumbent = servicesOf(inc);
      const turn = (services = incumbent, claimOwnerId = WORKER) =>
        services.scopeSyncBatches.processNextScopeSyncBatch({ claimOwnerId, claimTtlMs: TTL });
      await withProbe(config, passwords, async (begin) => {
        /** A pass that does something is one that the worker would have asked for. */
        const start: Start = (input) => {
          const begun = all(native, PENDING).then((found) => ({ waited: found.length > 0, pass: begin(input) }));
          return {
            receipt: async () => {
              const { waited, pass } = await begun;
              const receipt = await pass.receipt();
              if (/^ran [1-9]/u.test(receipt)) expect(waited, receipt).toBe(true);
              return receipt;
            },
            crash: async () => (await begun).pass.crash(),
          };
        };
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
        expect(await all(native, PENDING)).toEqual([]);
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
          { state: "queued", claimed: "1 hour" },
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

        note("t-both", await pass());
        expect(await turn(servicesOf(native), "other")).toBe(1);
        note("t-both-says", await said(native, "twice"));

        // A worker that dies while it ends a scope leaves it as it was, and the next one ends it.
        await given([native], "killed", [whole]);
        await native.query(`CREATE FUNCTION hold() RETURNS trigger LANGUAGE plpgsql AS
          $$BEGIN PERFORM pg_sleep(30); RETURN NEW; END$$;
          CREATE TRIGGER hold BEFORE UPDATE ON ${BATCHES} FOR EACH ROW EXECUTE FUNCTION hold();
          GRANT EXECUTE ON FUNCTION hold() TO ${roles[0]}`);
        const killed = start({ owner: "dying-worker" });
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
        // One column is enough to lock the batch, which comes before the scope is taken.
        await native.query(
          `REVOKE UPDATE ON ${BATCHES} FROM ${roles[0]};GRANT UPDATE(batch_id) ON ${BATCHES} TO ${roles[0]}`,
        );
        note("d-refused", await pass());
        note("d-refused-says", await said(native, "hindered"));
        await native.query(
          `GRANT UPDATE ON ${BATCHES} TO ${roles[0]};UPDATE ${UNITS} SET claimed_until=now()-interval '1 second'
          WHERE batch_id='hindered'`,
        );
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("d-again", await pass());
        note("d-again-says", await said(native, "hindered"));

        // A batch that is cancelled while one of its scopes ends stays cancelled, and the scope has ended.
        await given([native], "late", [whole, whole]);
        await native.query(`CREATE OR REPLACE FUNCTION hold() RETURNS trigger LANGUAGE plpgsql AS
          $$BEGIN PERFORM pg_sleep(1); RETURN NEW; END$$;
          CREATE TRIGGER hold BEFORE UPDATE ON ${BATCHES} FOR EACH ROW EXECUTE FUNCTION hold()`);
        const ending = pass();
        await until("a scope is being ended", async () => (await sleeping()).rows.length > 0);
        await servicesOf(native).scopeSyncBatches.cancel({ batchId: "late", context: asked });
        note("n-late", await ending);
        note("n-late-says", await said(native, "late"));
        await native.query(`DROP TRIGGER hold ON ${BATCHES}`);

        const { heard, release } = await wakesOf(pools.admin);
        try {
          await startsOf({
            ...{ raw: pools.admin, native, control, inc, start, note, heard },
            ...{ schemas: [schemas[0], schemas[2]], role: roles[0] },
          });
        } finally {
          release();
        }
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
      "m-first-mixed=running told | scope_0 completed run_mixed_0 1 ended, scope_1 running run_mixed_1 1, scope_2 queued 1 another until 60 min, scope_3 cancelled 1",
      "m-second=ran 1 1",
      "m-second-mixed=queued told | scope_0 completed run_mixed_0 1 ended, scope_1 failed run_mixed_1 1 MTGJSON request failed with HTTP 429. ended, scope_2 queued 1 another until 60 min, scope_3 cancelled 1",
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
      "d-refused=ran 1 0 hindered 1",
      "d-refused-says=running | scope_0 running run_hindered_0 1 scope-sync-worker until 2 min",
      "d-again=ran 1 1",
      "d-again-says=completed ended told | scope_0 completed run_hindered_0 1 ended",
      "n-late=ran 1 1",
      "n-late-says=cancelled ended told | scope_0 completed run_late_0 1 ended, scope_1 cancelled run_late_1 1 ended",
      "b-started=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "b-started-one=running told | scope_tsp running job#1 1",
      "b-waiting=ran 1 0 wakes 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "b-waiting-one=running told | scope_tsp running job#1 1 scope-sync-worker until 2 min",
      "b-ended=ran 1 1 wakes 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "b-ended-one=completed ended told | scope_tsp completed job#1 1 ended",
      "c-skipped=ran 1 1 wakes 1 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card skipped job#4",
      "c-skipped-next=completed ended told | scope_tsp completed job#5 1 ended",
      "c-own-form=ran 1 1 wakes 1 | job#5 completed: mtgjson single-card skipped job#3, scryfall single-card skipped job#4",
      "c-own-form-next=completed ended told | scope_tsp completed job#5 1 ended",
      "c-own-language=ran 1 0 wakes 3 | job#5 completed: mtgjson single-card asked job#6, scryfall single-card asked job#7",
      "c-own-language-next=running told | scope_tsp running job#5 1",
      "c-new-content=ran 1 0 wakes 2 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card asked job#6",
      "c-new-content-next=running told | scope_tsp running job#5 1",
      "c-no-digest=ran 1 0 wakes 2 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card asked job#6",
      "c-no-digest-next=running told | scope_tsp running job#5 1",
      "c-new-mapping=ran 1 0 wakes 2 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card asked job#6",
      "c-new-mapping-next=running told | scope_tsp running job#5 1",
      "c-failed-since=ran 1 0 wakes 2 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card asked job#6",
      "c-failed-since-next=running told | scope_tsp running job#5 1",
      "c-pruned=ran 1 0 wakes 2 | job#3 completed: mtgjson set skipped job#1, mtgjson single-card skipped job#2, scryfall single-card asked job#4",
      "c-pruned-next=running told | scope_tsp running job#3 1",
      "c-since-failed=ran 1 0 wakes 2 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card asked job#6",
      "c-since-failed-next=running told | scope_tsp running job#5 1",
      "c-of-another=ran 1 1 wakes 1 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card skipped job#4",
      "c-of-another-next=completed ended told | scope_tsp completed job#5 1 ended",
      "c-conflicts=ran 1 0 wakes 4 | job#5 completed: mtgjson set asked job#6, mtgjson single-card asked job#7, scryfall single-card asked job#8",
      "c-conflicts-next=running told | scope_tsp running job#5 1",
      "c-no-conflicts=ran 1 1 wakes 1 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card skipped job#4",
      "c-no-conflicts-next=completed ended told | scope_tsp completed job#5 1 ended",
      "g-again=ran 1 0 wakes 4 | job#5 completed: mtgjson set asked job#6, mtgjson single-card asked job#7, scryfall single-card asked job#8",
      "g-again-next=running told | scope_tsp running job#5 1",
      "g-since=ran 1 1 wakes 1 | job#5 completed: mtgjson set skipped job#2, mtgjson single-card skipped job#3, scryfall single-card skipped job#4",
      "g-since-next=completed ended told | scope_tsp completed job#5 1 ended",
      "j-first=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "j-first-first=running told | scope_tsp running job#1 1",
      "j-run=ran 1 0 wakes 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "j-run-next=running told | scope_tsp running job#1 1",
      "j-imports=ran 1 0 wakes 1 | job#5 completed: mtgjson single-card joined job#3, scryfall single-card joined job#4",
      "j-imports-next=running told | scope_tsp running job#5 1",
      "j-working=ran 1 0 wakes 1 | job#5 completed: mtgjson single-card joined job#3, scryfall single-card joined job#4",
      "j-working-next=running told | scope_tsp running job#5 1",
      "j-stale=ran 1 0 wakes 2 | job#5 completed: mtgjson single-card joined job#3, scryfall single-card asked job#6",
      "j-stale-next=running told | scope_tsp running job#5 1",
      "j-of-another=ran 1 0 wakes 4 | job#5 completed: mtgjson set asked job#6, mtgjson single-card asked job#7, scryfall single-card asked job#8",
      "j-of-another-next=running told | scope_tsp running job#5 1",
      "j-other-version=ran 1 0 wakes 3 | job#5 completed: mtgjson single-card asked job#6, scryfall single-card asked job#7",
      "j-other-version-next=running told | scope_tsp running job#5 1",
      "j-again=ran 1 0 wakes 1 | job#5 completed: mtgjson set joined job#2, mtgjson single-card joined job#3, scryfall single-card joined job#4",
      "j-again-next=running told | scope_tsp running job#5 1",
      "l-with-run=ran 1 0 wakes 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "l-with-run-left=running | scope_tsp running job#1 1",
      "l-without=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "l-without-left=running | scope_tsp running job#1 1",
      "r-unmapped=ran 1 1 wakes 0 | no run",
      "r-unmapped-bare=failed ended told | scope_tsp failed 1 Catalog sync scope is not ready to start: scryfall:mtg:single-card:reference-data has no accepted provider scope mapping supplying its set-name coordinate for this Catalog scope. ended",
      "r-no-game=ran 1 1 wakes 0 | no run",
      "r-no-game-odd=failed ended told | scope_tsp failed 1 Catalog sync scope has no selected eligible provider units. ended",
      "r-nameless=ran 1 1 wakes 0 | no run",
      "r-nameless-nameless=failed ended told | scope_tsp failed 1 Catalog sync scope productDomain is required. ended",
      "r-no-record=ran 1 1 wakes 0 | no run",
      "r-no-record-unnamed=failed ended told | scope_unnamed failed 1 Catalog sync scope reference.scopeRecordId is required. ended",
      "r-one-provider=ran 1 0 wakes 3 | job#1 failed Catalog integration imports are disabled for the configured provider scope.: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card refused Catalog integration imports are disabled for the configured provider scope.",
      "r-one-provider-stopped=running told | scope_tsp running job#1 1",
      "r-one-provider-ended=ran 1 1 wakes 0 | job#1 failed Catalog integration imports are disabled for the configured provider scope.: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card refused Catalog integration imports are disabled for the configured provider scope.",
      "r-one-provider-ended-stopped=failed ended told | scope_tsp failed job#1 1 Scope Sync Run ended partial: scryfall / scryfall:mtg:single-card:reference-data (failed). ended",
      "r-one-unit=ran 1 0 wakes 3 | job#1 failed Catalog integration imports are disabled for the configured ingestion-unit scope.: mtgjson set asked job#2, mtgjson single-card refused Catalog integration imports are disabled for the configured ingestion-unit scope., scryfall single-card asked job#3",
      "r-one-unit-stopped=running told | scope_tsp running job#1 1",
      "r-read-only=ran 1 1 wakes 1 | job#1 failed Catalog Integration Control Plane read-only mode is active.: mtgjson set refused Catalog Integration Control Plane read-only mode is active., mtgjson single-card refused Catalog Integration Control Plane read-only mode is active., scryfall single-card refused Catalog Integration Control Plane read-only mode is active.",
      "r-read-only-stopped=failed ended told | scope_tsp failed job#1 1 Scope Sync Run ended failed: mtgjson / mtgjson:mtg:set:reference-data (failed). ended",
      "t-room-for-two=ran 3 0 wakes 8 | job#5 completed: mtgjson set asked job#6, mtgjson single-card asked job#7, scryfall single-card asked job#8",
      "t-room-for-two-several=running told | scope_a running job#1 1 scope-sync-worker until 2 min, scope_b running job#5 1, scope_c queued 0, scope_d queued 0",
      "t-room-of-one-provider=ran 2 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "t-room-of-one-provider-several=running told | scope_a running job#1 1 scope-sync-worker until 2 min, scope_b queued 0, scope_c queued 0, scope_d queued 0",
      "t-too-many-failures=ran 0 0 wakes 0 | no run",
      "t-too-many-failures-several=queued | scope_a failed 0 ended, scope_b queued 0, scope_c queued 0, scope_d queued 0",
      "t-claimed=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "t-claimed-several=running told | scope_a cancelled 0 ended, scope_b queued 0 another until 30 min, scope_c running job#1 1, scope_d queued 0",
      "t-cancelled=ran 0 0 wakes 0 | no run",
      "t-cancelled-several=cancelled | scope_a queued 0, scope_b queued 0, scope_c queued 0, scope_d queued 0",
      "t-older-first=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "t-older-first-newer=queued | scope_a queued 0",
      "t-older-first-older=running told | scope_b running job#1 1",
      "o-pokemon=ran 1 0 wakes 2 | job#1 completed: tcgdex single-card asked job#2",
      "o-pokemon-pokemon=running told | scope_daa running job#1 1",
      "e-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-asked-names=running told | scope_magic running job#1 1",
      "e-asked-requests=job#2 extension-set-names queued queued line 1 of job#1 waits",
      "e-opened=ran 1 1 wakes 1 | job#1 completed: tcgplayer single-card asked job#2",
      "e-opened-names=running told | scope_magic running job#1 1 another until 30 min",
      "e-opened-requests=job#2 extension-set-names running waiting-for-extension line 1 of job#1 open",
      "e-waits=ran 0 0 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-waits-names=running told | scope_magic running job#1 1 another until 30 min",
      "e-waits-requests=job#2 extension-set-names running waiting-for-extension line 1 of job#1 open",
      "e-once-more=ran 0 0 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-once-more-names=running told | scope_magic running job#1 1 another until 30 min",
      "e-once-more-requests=job#2 extension-set-names running waiting-for-extension line 1 of job#1 open",
      "e-tried-twice=ran 1 1 wakes 1 | job#1 completed: tcgplayer single-card asked job#2",
      "e-tried-twice-names=running told | scope_magic running job#1 1 another until 30 min",
      "e-tried-twice-requests=job#2 extension-set-names failed failed extension-unavailable line 1 of job#1 closed",
      "e-ended=ran 1 1 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-ended-names=failed ended told | scope_magic failed job#1 1 extension-unavailable ended",
      "e-ended-requests=job#2 extension-set-names failed failed extension-unavailable line 1 of job#1 closed",
      "e-two=ran 2 0 wakes 4 | job#3 completed: tcgplayer single-card asked job#4",
      "e-two-lines=running told | scope_magic running job#1 1, scope_duels running job#3 1",
      "e-two-requests=job#2 extension-set-names queued queued line 1 of job#1 waits, job#4 extension-set-names queued queued line 2 of job#3 waits",
      "e-two-first=ran 1 1 wakes 1 | job#3 completed: tcgplayer single-card asked job#4",
      "e-two-first-lines=running told | scope_magic running job#1 1 another until 30 min, scope_duels running job#3 1 another until 30 min",
      "e-two-first-requests=job#2 extension-set-names running waiting-for-extension line 1 of job#1 open, job#4 extension-set-names queued queued line 2 of job#3 waits",
      "e-two-next=ran 2 2 wakes 2 | job#3 completed: tcgplayer single-card asked job#4",
      "e-two-next-lines=running told | scope_magic running job#1 1 another until 30 min, scope_duels running job#3 1 another until 30 min",
      "e-two-next-requests=job#2 extension-set-names failed failed extension-unavailable line 1 of job#1 closed, job#4 extension-set-names running waiting-for-extension line 2 of job#3 open",
      "e-two-stays=ran 0 0 wakes 0 | job#3 completed: tcgplayer single-card asked job#4",
      "e-two-stays-lines=running told | scope_magic running job#1 1 another until 30 min, scope_duels running job#3 1 another until 30 min",
      "e-two-stays-requests=job#2 extension-set-names failed failed extension-unavailable line 1 of job#1 closed, job#4 extension-set-names running waiting-for-extension line 2 of job#3 open",
      "e-joined=ran 2 0 wakes 3 | job#3 completed: tcgplayer single-card joined job#2",
      "e-joined-shared=running told | scope_magic running job#1 1, scope_other running job#3 1",
      "e-joined-requests=job#2 extension-set-names queued queued line 1 of job#1 waits",
      "e-joined-opened=ran 1 1 wakes 1 | job#3 completed: tcgplayer single-card joined job#2",
      "e-joined-opened-shared=running told | scope_magic running job#1 1 another until 30 min, scope_other running job#3 1 another until 30 min",
      "e-joined-opened-requests=job#2 extension-set-names running waiting-for-extension line 1 of job#1 open",
      "e-joined-open=ran 1 0 wakes 1 | job#4 completed: tcgplayer single-card joined job#2",
      "e-joined-open-later=running told | scope_third running job#4 1",
      "e-joined-open-shared=running told | scope_magic completed job#1 1 another until 30 min, scope_other completed job#3 1 another until 30 min",
      "e-joined-open-requests=job#2 extension-set-names running waiting-for-extension line 1 of job#1 open",
      "e-after-answer=ran 1 0 wakes 2 | job#5 completed: tcgplayer single-card asked job#6",
      "e-after-answer-anew=running told | scope_fourth running job#5 1",
      "e-after-answer-later=running told | scope_third completed job#4 1",
      "e-after-answer-shared=running told | scope_magic completed job#1 1 another until 30 min, scope_other completed job#3 1 another until 30 min",
      "e-after-answer-requests=job#2 extension-set-names completed waiting-for-extension line 1 of job#1 closed, job#6 extension-set-names queued queued line 1 of job#5 waits",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-linked=ran 1 0 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-linked-dead=running told | scope_magic running job#1 1",
      "e-died-linked-requests=job#2 extension-set-names queued queued line 1 of job#1 waits",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-unlinked=ran 1 0 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-unlinked-dead=running told | scope_magic running job#1 1",
      "e-died-unlinked-requests=job#2 extension-set-names queued queued line 1 of job#1 waits",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-earlier=ran 1 0 wakes 1 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-earlier-dead=running told | scope_magic running job#1 1",
      "e-died-earlier-requests=job#2 extension-set-names queued queued line 1 of job#1 waits",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-opened=ran 1 0 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-opened-dead=running told | scope_magic running job#1 1",
      "e-died-opened-requests=job#2 extension-set-names running waiting-for-extension line 1 of job#1 open",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-answered=ran 1 1 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-answered-dead=completed ended told | scope_magic completed job#1 1 ended",
      "e-died-answered-requests=job#2 extension-set-names completed completed line 1 of job#1 closed",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-failed=ran 1 1 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-failed-dead=failed ended told | scope_magic failed job#1 1 extension-unavailable ended",
      "e-died-failed-requests=job#2 extension-set-names failed queued extension-unavailable line 1 of job#1 closed",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-cancelled=ran 1 1 wakes 0 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-cancelled-dead=failed ended told | scope_magic failed job#1 1 Scope Sync Run ended cancelled: tcgplayer / tcgplayer:mtg:single-card:source-observation-import (cancelled). ended",
      "e-died-cancelled-requests=job#2 extension-set-names failed queued Operator cancelled provider import job. line 1 of job#1 closed",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-of-another=ran 1 0 wakes 1 | job#3 completed: tcgplayer single-card joined job#2",
      "e-died-of-another-dead=running told | scope_magic running job#3 1",
      "e-died-of-another-requests=job#2 extension-set-names queued queued line 1 of job#1 waits",
      "e-died-asked=ran 1 0 wakes 2 | job#1 completed: tcgplayer single-card asked job#2",
      "e-died-asked-dead=running told | scope_magic running job#1 1",
      "e-died-another-attempt=ran 1 0 wakes 1 | job#3 completed: tcgplayer single-card joined job#2",
      "e-died-another-attempt-dead=running told | scope_magic running job#3 2",
      "e-died-another-attempt-requests=job#2 extension-set-names queued queued line 1 of job#1 waits",
      "p-by-name=ran 1 0 wakes 5 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4, tcgplayer sealed-product asked job#5",
      "p-by-name-set=running told | scope_tsp running job#1 1",
      "p-by-name-requests=job#5 extension-sealed-products queued queued line 1 of job#1 waits 2061 Time Spiral",
      "p-settled=ran 1 1 wakes 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4, tcgplayer sealed-product asked job#5",
      "p-settled-set=completed ended told | scope_tsp completed job#1 1 ended",
      "p-settled-requests=job#5 extension-sealed-products completed completed line 1 of job#1 closed 2061 Time Spiral",
      "p-by-label=ran 1 0 wakes 5 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4, tcgplayer sealed-product asked job#5",
      "p-by-label-set=running told | scope_tsp running job#1 1",
      "p-by-label-requests=job#5 extension-sealed-products queued queued line 1 of job#1 waits 2062 Time Spiral: Remastered ",
      "p-by-id=ran 1 0 wakes 5 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4, tcgplayer sealed-product asked job#5",
      "p-by-id-set=running told | scope_tsp running job#1 1",
      "p-by-id-requests=job#5 extension-sealed-products queued queued line 1 of job#1 waits 2061 Time Spiral",
      "p-typed=ran 1 0 wakes 5 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4, tcgplayer sealed-product asked job#5",
      "p-typed-set=running told | scope_tsp running job#1 1",
      "p-typed-requests=job#5 extension-sealed-products queued queued line 1 of job#1 waits 2061 Time Spiral",
      "p-from-page=ran 1 0 wakes 5 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4, tcgplayer sealed-product asked job#5",
      "p-from-page-set=running told | scope_tsp running job#1 1",
      "p-from-page-requests=job#5 extension-sealed-products queued queued line 1 of job#1 waits 2061 Time Spiral",
      "p-unlisted=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-unlisted-set=running told | scope_tsp running job#1 1",
      "p-unlisted-requests=none",
      "p-inactive=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-inactive-set=running told | scope_tsp running job#1 1",
      "p-inactive-requests=none",
      "p-ungranted=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-ungranted-set=running told | scope_tsp running job#1 1",
      "p-ungranted-requests=none",
      "p-odd-id=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-odd-id-set=running told | scope_tsp running job#1 1",
      "p-odd-id-requests=none",
      "p-large-id=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-large-id-set=running told | scope_tsp running job#1 1",
      "p-large-id-requests=none",
      "p-other-line=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-other-line-set=running told | scope_tsp running job#1 1",
      "p-other-line-requests=none",
      "p-other-language=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-other-language-set=running told | scope_tsp running job#1 1",
      "p-other-language-requests=none",
      "p-two-ids=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-two-ids-set=running told | scope_tsp running job#1 1",
      "p-two-ids-requests=none",
      "p-listed-twice=ran 1 0 wakes 4 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "p-listed-twice-set=running told | scope_tsp running job#1 1",
      "p-listed-twice-requests=none",
      "p-sealed-only=ran 1 0 wakes 2 | job#1 completed: tcgplayer sealed-product asked job#2",
      "p-sealed-only-set=running told | scope_tsp running job#1 1",
      "p-sealed-only-requests=job#2 extension-sealed-products queued queued line 1 of job#1 waits 2061 Time Spiral",
      "p-opened=ran 1 1 wakes 1 | job#1 completed: tcgplayer sealed-product asked job#2",
      "p-opened-set=running told | scope_tsp running job#1 1 another until 30 min",
      "p-opened-requests=job#2 extension-sealed-products running waiting-for-extension line 1 of job#1 open 2061 Time Spiral",
      "p-abandoned=ran 1 1 wakes 1 | job#1 completed: tcgplayer sealed-product asked job#2",
      "p-abandoned-set=running told | scope_tsp running job#1 1 another until 30 min",
      "p-abandoned-requests=job#2 extension-sealed-products failed failed extension-unavailable line 1 of job#1 closed 2061 Time Spiral",
      "p-abandoned-parts=2 0",
      "p-cards=ran 1 0 wakes 3 | job#1 completed: tcgplayer single-card asked job#2, ygoprodeck single-card asked job#3",
      "p-cards-cards=running told | scope_lob running job#1 1",
      "p-cards-requests=job#2 extension-sealed-products queued queued line 2 of job#1 waits 77 Legend of Blue Eyes",
      "p-cards-again=ran 1 0 wakes 2 | job#4 completed: tcgplayer single-card asked job#5, ygoprodeck single-card skipped job#3",
      "p-cards-again-again=running told | scope_lob running job#4 1",
      "p-cards-again-requests=job#2 extension-sealed-products completed completed line 2 of job#1 closed 77 Legend of Blue Eyes, job#5 extension-sealed-products queued queued line 2 of job#4 waits 77 Legend of Blue Eyes",
      "p-two-units=ran 1 0 wakes 4 | job#1 completed: tcgdex single-card asked job#2, tcgplayer sealed-product asked job#3, tcgplayer single-card asked job#4",
      "p-two-units-two=running told | scope_df running job#1 1",
      "p-two-units-requests=job#3 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers, job#4 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers",
      "p-two-units-one-answered=ran 1 0 wakes 0 | job#1 completed: tcgdex single-card asked job#2, tcgplayer sealed-product asked job#3, tcgplayer single-card asked job#4",
      "p-two-units-one-answered-two=running told | scope_df running job#1 1 scope-sync-worker until 2 min",
      "p-two-units-one-answered-requests=job#3 extension-sealed-products completed completed line 3 of job#1 closed 1411 Dragon Frontiers, job#4 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers",
      "p-two-units-answered=ran 1 1 wakes 0 | job#1 completed: tcgdex single-card asked job#2, tcgplayer sealed-product asked job#3, tcgplayer single-card asked job#4",
      "p-two-units-answered-two=completed ended told | scope_df completed job#1 1 ended",
      "p-two-units-answered-requests=job#3 extension-sealed-products completed completed line 3 of job#1 closed 1411 Dragon Frontiers, job#4 extension-sealed-products completed completed line 3 of job#1 closed 1411 Dragon Frontiers",
      "p-two-units-asked=ran 1 0 wakes 4 | job#1 completed: tcgdex single-card asked job#2, tcgplayer sealed-product asked job#3, tcgplayer single-card asked job#4",
      "p-two-units-asked-two=running told | scope_df running job#1 1",
      "p-two-units-asked-requests=job#3 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers, job#4 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers",
      "p-two-units-one-asked=ran 1 0 wakes 1 | job#1 completed: tcgdex single-card asked job#2, tcgplayer sealed-product asked job#3, tcgplayer single-card asked job#4",
      "p-two-units-one-asked-two=running told | scope_df running job#1 1",
      "p-two-units-one-asked-requests=job#3 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers, job#4 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers",
      "p-two-units-both-asked=ran 1 0 wakes 0 | job#1 completed: tcgdex single-card asked job#2, tcgplayer sealed-product asked job#3, tcgplayer single-card asked job#4",
      "p-two-units-both-asked-two=running told | scope_df running job#1 1",
      "p-two-units-both-asked-requests=job#3 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers, job#4 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers",
      "p-one-for-both=ran 1 0 wakes 4 | job#1 completed: tcgdex single-card asked job#2, tcgplayer sealed-product asked job#3, tcgplayer single-card asked job#4",
      "p-one-for-both-two=running told | scope_df running job#1 1",
      "p-one-for-both-requests=job#3 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers, job#4 extension-sealed-products queued queued line 3 of job#1 waits 1411 Dragon Frontiers",
      "p-one-for-both-answered=ran 1 1 wakes 0 | job#1 completed: tcgdex single-card asked job#2, tcgplayer sealed-product asked job#3, tcgplayer single-card asked job#3",
      "p-one-for-both-answered-two=failed ended told | scope_df failed job#1 1 Scope Sync Run ended partial: tcgplayer / tcgplayer:pokemon:single-card:source-observation-import (failed). ended",
      "p-one-for-both-answered-requests=job#3 extension-sealed-products completed completed line 3 of job#1 closed 1411 Dragon Frontiers, job#4 extension-sealed-products completed completed line 3 of job#1 closed 1411 Dragon Frontiers",
      "q-draft=ran 1 1 wakes 0 | no run",
      "q-draft-refused=failed ended told | scope_magic failed 1 Set-name discovery requires an active Catalog scope. ended",
      "q-draft-requests=none",
      "q-other-kind=ran 1 1 wakes 0 | no run",
      "q-other-kind-refused=failed ended told | scope_magic failed 1 Set-name discovery requires an active Catalog scope. ended",
      "q-other-kind-requests=none",
      "q-other-game=ran 1 1 wakes 0 | no run",
      "q-other-game-refused=failed ended told | scope_magic failed 1 Set-name discovery requires an active Catalog scope. ended",
      "q-other-game-requests=none",
      "q-no-record=ran 1 1 wakes 0 | no run",
      "q-no-record-refused=failed ended told | scope_magic failed 1 Set-name discovery requires an active Catalog scope. ended",
      "q-no-record-requests=none",
      "q-stopped=ran 1 1 wakes 1 | job#1 failed Catalog integration imports are disabled for the configured provider scope.: tcgplayer single-card refused Catalog integration imports are disabled for the configured provider scope.",
      "q-stopped-refused=failed ended told | scope_magic failed job#1 1 Scope Sync Run ended failed: tcgplayer / tcgplayer:mtg:single-card:source-observation-import (failed). ended",
      "q-stopped-requests=none",
      "q-emergency=ran 1 1 wakes 1 | job#1 failed Provider API emergency stop is active for the configured ingestion-unit scope.: tcgplayer single-card refused Provider API emergency stop is active for the configured ingestion-unit scope.",
      "q-emergency-refused=failed ended told | scope_magic failed job#1 1 Scope Sync Run ended failed: tcgplayer / tcgplayer:mtg:single-card:source-observation-import (failed). ended",
      "q-emergency-requests=none",
      "s-left-to-them=ran 1 0",
      "s-left-to-them-requests=job#2 extension-set-names queued queued line 1 of job#1 waits",
      "s-opened=ran 1 1",
      "s-opened-requests=job#2 extension-set-names running waiting-for-extension line 1 of job#1 open",
      "$-counted=ran 1 0 wakes 2 | job#1 completed: scrydex single-card asked job#2",
      "$-counted-paid=running told | scope_op running job#1 1",
      "$-counted-long-ago=ran 1 0 wakes 2 | job#1 completed: scrydex single-card asked job#2",
      "$-counted-long-ago-paid=running told | scope_op running job#1 1",
      "$-joined=ran 1 0 wakes 1 | job#3 completed: scrydex single-card joined job#2",
      "$-joined-joins=running told | scope_op running job#3 1",
      "$-over-its-limit=ran 1 1 wakes 1 | job#1 failed This import takes 2 Scrydex requests. The batch may make 1 and has used 0.: scrydex single-card refused This import takes 2 Scrydex requests. The batch may make 1 and has used 0.",
      "$-over-its-limit-small=failed ended told | scope_op failed job#1 1 This import takes 2 Scrydex requests. The batch may make 1 and has used 0. ended",
      "$-spent=ran 2 1 wakes 3 | job#3 failed This import takes 2 Scrydex requests. The batch may make 3 and has used 2.: scrydex single-card refused This import takes 2 Scrydex requests. The batch may make 3 and has used 2.",
      "$-spent-spent=running told | scope_op running job#1 1, scope_oq failed job#3 1 This import takes 2 Scrydex requests. The batch may make 3 and has used 2. ended",
      "$-larger-than-confirmed=ran 1 1 wakes 1 | job#1 failed This import takes 2 Scrydex requests. The batch may make 1 and has used 0.: scrydex single-card refused This import takes 2 Scrydex requests. The batch may make 1 and has used 0.",
      "$-larger-than-confirmed-larger=failed ended told | scope_op failed job#1 1 This import takes 2 Scrydex requests. The batch may make 1 and has used 0. ended",
      "$-counted-since=ran 2 1 wakes 3 | job#3 failed This import takes 2 Scrydex requests. The batch may make 3 and has used 2.: scrydex single-card refused This import takes 2 Scrydex requests. The batch may make 3 and has used 2.",
      "$-counted-since-since=running told | scope_op running job#1 1, scope_oq failed job#3 1 This import takes 2 Scrydex requests. The batch may make 3 and has used 2. ended",
      "$-tried=ran 1 0 wakes 2 | job#1 completed: scrydex single-card asked job#2",
      "$-tried-tried=running told | scope_op running job#1 1",
      "$-tried-again=ran 1 1 wakes 1 | job#3 failed This import takes 2 Scrydex requests. The batch may make 3 and has used 2.: scrydex single-card refused This import takes 2 Scrydex requests. The batch may make 3 and has used 2.",
      "$-tried-again-tried=failed ended told | scope_op failed job#3 2 This import takes 2 Scrydex requests. The batch may make 3 and has used 2. ended",
      "$-went-on=ran 1 0 wakes 2 | job#1 completed: scrydex single-card asked job#2",
      "$-went-on-went=running told | scope_op running job#1 1",
      "$-left-open=ran 1 0 wakes 0 | job#1 queued: none",
      "$-left-open-went=running told | scope_op running job#1 1",
      "$-refused=ran 1 1 wakes 1 | job#1 failed This import takes 2 Scrydex requests. The batch may make 1 and has used 0.: scrydex single-card refused This import takes 2 Scrydex requests. The batch may make 1 and has used 0.",
      "$-refused-guarded=queued told | scope_op failed job#1 1 This import takes 2 Scrydex requests. The batch may make 1 and has used 0. ended, scope_oq queued 0",
      "$-refused-next=ran 1 0 wakes 2 | job#2 completed: scrydex single-card asked job#3",
      "$-refused-next-guarded=running told | scope_op failed job#1 1 This import takes 2 Scrydex requests. The batch may make 1 and has used 0. ended, scope_oq running job#2 1",
      "$-failed-stops=ran 0 0 wakes 0 | job#2 completed: scrydex single-card asked job#3",
      "$-failed-stops-guarded=running told | scope_op queued 1, scope_oq failed job#2 1 Provider failed.",
      "$-month-is-over=ran 1 1 wakes 1 | job#1 failed This import takes 2 Scrydex requests, and 1 are left this month.: scrydex single-card refused This import takes 2 Scrydex requests, and 1 are left this month.",
      "$-month-is-over-month=failed ended told | scope_op failed job#1 1 This import takes 2 Scrydex requests, and 1 are left this month. ended",
      "$-month-is-over-for-the-count=ran 1 1 wakes 1 | job#1 failed This import takes 2 Scrydex requests, and 1 are left this month.: scrydex single-card refused This import takes 2 Scrydex requests, and 1 are left this month.",
      "$-month-is-over-for-the-count-month=failed ended told | scope_op failed job#1 1 This import takes 2 Scrydex requests, and 1 are left this month. ended",
      "$-month-ends-between=ran 2 1 wakes 3 | job#4 failed This import takes 2 Scrydex requests, and 1 are left this month.: scrydex single-card refused This import takes 2 Scrydex requests, and 1 are left this month.",
      "$-month-ends-between-since=running told | scope_op running job#2 1, scope_oq failed job#4 1 This import takes 2 Scrydex requests, and 1 are left this month. ended",
      "$-month-is-promised=ran 1 1 wakes 1 | job#1 failed This import takes 2 Scrydex requests, and 1 are left this month.: scrydex single-card refused This import takes 2 Scrydex requests, and 1 are left this month.",
      "$-month-is-promised-month=failed ended told | scope_op failed job#1 1 This import takes 2 Scrydex requests, and 1 are left this month. ended",
      "$-month-is-promised-other=running |",
      "$-month-began-anew=ran 1 0 wakes 2 | job#1 completed: scrydex single-card asked job#2",
      "$-month-began-anew-month=running told | scope_op running job#1 1",
      "$-by-hand-running=ran 1 1 wakes 1 | job#2 failed How many Scrydex credits are left this month is not known. Preview the batch again to read them.: scrydex single-card refused How many Scrydex credits are left this month is not known. Preview the batch again to read them.",
      "$-by-hand-running-month=failed ended told | scope_op failed job#2 1 How many Scrydex credits are left this month is not known. Preview the batch again to read them. ended",
      "$-by-hand-half-told=ran 1 1 wakes 1 | job#2 failed How many Scrydex credits are left this month is not known. Preview the batch again to read them.: scrydex single-card refused How many Scrydex credits are left this month is not known. Preview the batch again to read them.",
      "$-by-hand-half-told-month=failed ended told | scope_op failed job#2 1 How many Scrydex credits are left this month is not known. Preview the batch again to read them. ended",
      "$-by-hand-told=ran 1 0 wakes 2 | job#2 completed: scrydex single-card asked job#3",
      "$-by-hand-told-month=running told | scope_op running job#2 1",
      "$-usage-unknown=ran 1 1 wakes 1 | job#1 failed How many Scrydex credits are left this month is not known. Preview the batch again to read them.: scrydex single-card refused How many Scrydex credits are left this month is not known. Preview the batch again to read them.",
      "$-usage-unknown-unread=failed ended told | scope_op failed job#1 1 How many Scrydex credits are left this month is not known. Preview the batch again to read them. ended",
      "$-cost-unknown=ran 1 1 wakes 1 | job#1 failed How many Scrydex requests this import takes is not known. Count the set, then confirm a new batch.: scrydex single-card refused How many Scrydex requests this import takes is not known. Count the set, then confirm a new batch.",
      "$-cost-unknown-uncounted=failed ended told | scope_op failed job#1 1 How many Scrydex requests this import takes is not known. Count the set, then confirm a new batch. ended",
      "u-empty=ran 1 1 | no run",
      "u-empty-empty=failed ended told | scope_unread failed 1 Catalog sync scope productDomain is required. ended",
      "w-leased=ran 1 0 | no run",
      "w-leased-again=queued | scope_tsp queued 0 scope-sync-worker until 2 min",
      "w-lapsed=ran 1 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "w-lapsed-again=running told | scope_tsp running job#1 1",
      "w-all-leased=ran 4 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "w-all-leased-ours=running told | scope_d running job#1 1",
      "w-all-leased-theirs=queued | scope_a queued 0 scope-sync-worker until 2 min, scope_b queued 0 scope-sync-worker until 2 min, scope_c queued 0 scope-sync-worker until 2 min",
      "v-request-refused=ran 1 0 hindered 1 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "v-request-refused-one=running told | scope_tsp running job#1 1",
      "x-killed=queued | scope_tsp queued 0 | no run",
      "x-next=ran 1 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "x-next-one=running told | scope_tsp running job#1 1",
      "y-refused=ran 1 0 hindered 1 | no run",
      "y-refused-one=queued | scope_tsp queued 1 scope-sync-worker until 2 min",
      "y-next=ran 1 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "y-next-one=running told | scope_tsp running job#1 2",
      "y-fifth=ran 1 1 hindered 1 | no run",
      "y-fifth-one=failed ended told | scope_tsp failed 5 Scope Sync Run could not be advanced. ended",
      "z-cancelled=ran 1 0 | job#1 completed: mtgjson set asked job#2, mtgjson single-card asked job#3, scryfall single-card asked job#4",
      "z-cancelled-one=cancelled ended told | scope_tsp cancelled job#1 1 ended",
      "z-cancelled-paid=ran 1 0 | job#1 completed: scrydex single-card asked job#2",
      "z-cancelled-paid-one=cancelled ended told | scope_op cancelled job#1 1 ended",
      "z-cancelled-paid-import=failed Operator cancelled provider import job.",
      "q-lane=ran 4 2 | job#1 completed: mtgjson single-card asked job#2, scryfall single-card asked job#3",
      "q-lane-one=running told | scope_tsp running job#1 1 scope-sync-worker until 2 min",
      "q-lane-import=completed 1 | asked 2",
      "q-lane-import=completed 1 | asked 2",
      "q-lane-disabled=ran 1 0 | job#1 completed: mtgjson single-card asked job#2, scryfall single-card asked job#3",
      "q-lane-disabled-one=running told | scope_tsp running job#1 1",
      "q-lane-disabled-import=queued 0 | asked 0",
      "q-lane-disabled-import=queued 0 | asked 0",
    ]);
  },
  900_000,
);
