import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  localProjectionCheckpointKey,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformPolicySchemaSql } from "@chase-sets/platform-policy/schema";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as discovery } from "../index";
import { fixtureCaPath } from "../features/search/read-model/native-suggestion-probe.test-support";

const name = "policy_runner_parity";
const identity = "platform-policy-document-projection";
const key = identity + ":discovery:v1";
const leaseName = "projection-group:discovery." + identity;
const roles = ["policy_source_reader", "policy_target_writer", "policy_lease_writer"] as const;
const schemas = ["policy_events", "policy_native", "policy_control", "policy_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.DISCOVERY_POLICY_RUNNER_URL,
    marker = process.env.DISCOVERY_POLICY_RUNNER_MARKER,
    binary = process.env.DISCOVERY_POLICY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_POLICY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/policy_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/policy_runner_parity$/u.test(url)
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
    throw new Error("invalid policy runner fixture");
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
          [name, "policy-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [source, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: platformPolicySchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO policy_source_reader",
  );
  // The replay-only group never deletes a document or history row.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON platform_policy_documents,platform_policy_document_history TO policy_target_writer;
        GRANT USAGE ON SEQUENCE platform_policy_document_history_history_id_seq TO policy_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO policy_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO policy_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds a context's own handler set into the local subscription
// below (createLocalProjectionSubscription); the runner reads its source from
// a separate schema here so the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const sets = discovery.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(set).toMatchObject({
    eventTypes: ["platform-policy.document.created", "platform-policy.document.revised"],
    streamPrefixes: ["platform-policy.document-"],
    errorPolicy: "strict-per-stream",
    batchSize: 100,
    checkpointBatchSize: 100,
    inlineApply: false,
  });
  const runner = createSubscriptionRunner("discovery", target, source, {
    subscriptionName: "discovery." + identity,
    handlerKind: "projection",
    sourceContextName: "discovery",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: set.streamPrefixes,
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({ checkpointKey: localProjectionCheckpointKey("discovery", identity) });
  expect(runner.checkpointKey).toBe(key);
  const groups = discovery.buildProjectionGroups(services).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "discovery",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...discovery, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the policy lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='discovery' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Timestamps as the server renders them and values as stored jsonb text.
async function documents(db: PgQueryable) {
  return (
    await db.query(
      `SELECT document_id,policy_key,context_name,schema_summary,status,value::text AS value,effective_from::text AS effective_from,
        effective_until::text AS effective_until,created_at::text AS created_at,updated_at::text AS updated_at,stream_version
        FROM platform_policy_documents ORDER BY document_id`,
    )
  ).rows;
}
// history_id is a sequence value, which a replay over deleted rows advances.
async function history(db: PgQueryable) {
  return (
    await db.query(
      `SELECT event_id,document_id,policy_key,event_type,actor_user_id,status,value::text AS value,effective_from::text AS effective_from,
        effective_until::text AS effective_until,recorded_at::text AS recorded_at
        FROM platform_policy_document_history ORDER BY event_id`,
    )
  ).rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key],
      )
    ).rows,
  };
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "policy-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control] = roles.map((role, i) => {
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
      const probe = async (input: ProbeInput) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("policy runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({})).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "replays stored policy document facts natively with the incumbent's rows, history, ledger, quarantine and recovery",
  async () => {
    if (!config) throw new Error("missing policy fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_policy_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const append = (doc: string, type: "created" | "revised", payload: JsonObject) =>
        appendTo("platform-policy.document-" + doc, "platform-policy.document." + type, payload);
      const created = (doc: string, extra: JsonObject = {}): JsonObject => ({
        documentId: doc,
        policyKey: "discovery.fixture." + doc,
        contextName: "discovery",
        schemaSummary: "fixture",
        status: "active",
        value: { limit: 3 },
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId: "usr_author",
        ...extra,
      });
      const revised = (doc: string, extra: JsonObject = {}): JsonObject => ({
        documentId: doc,
        policyKey: "discovery.fixture." + doc,
        status: "active",
        value: { limit: 4 },
        effectiveFrom: "2026-02-01T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId: "usr_reviser",
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "policy-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "policy-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await documents(native)).toEqual(await documents(inc));
        expect(await history(native)).toEqual(await history(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe({}));
        // Creates and revisions with the value shapes JSON.stringify sends:
        // nested objects, arrays, a large integer through a double, a fraction,
        // a JSON null, a string with escapes and non-ASCII text, and the
        // timestamp spellings PostgreSQL accepts from a text bind.
        await append(
          "doc_a",
          "created",
          created("doc_a", {
            value: {
              nested: { list: [1, "two", null, true] },
              big: 12345678901234567890,
              frac: 0.1,
              // Doubles a parser can read one bit off, and the largest finite one.
              precise: [0.9259338926496359, 0.30000000000000004, 5e-324],
              max: Number.MAX_VALUE,
              s: 'q"\u00e9\n',
            },
            effectiveFrom: "2026-01-01T00:00:00.123456+05:30",
            effectiveUntil: "2027-01-01 00:00:00",
          }),
        );
        await append("doc_a", "revised", revised("doc_a", { status: "retired", value: [9007199254740993, -0, 1e21] }));
        await append("doc_b", "created", created("doc_b", { value: null }));
        // A revision of a document that was never created writes history only.
        await append("doc_orphan", "revised", revised("doc_orphan", { value: "plain" }));
        // Policy event types outside the prefix and other types on a policy
        // stream are not read by either side.
        await appendTo("discovery.fixture-x", "platform-policy.document.created", created("doc_foreign"));
        await appendTo("platform-policy.documentary-x", "platform-policy.document.created", created("doc_near"));
        await appendTo("platform-policy.document-doc_a", "platform-policy.document.archived", {});
        note("a", await probe({}));
        await ts();
        await parity();
        console.info("documents", JSON.stringify(await documents(native)));
        console.info("history", JSON.stringify(await history(native)));
        console.info("checkpoint", JSON.stringify(await checkpoint(native)), head);
        console.info("a: creates, revisions, value and timestamp shapes, the prefix filter");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await append("doc_b", "revised", revised("doc_b", { value: { by: "incumbent" } }));
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "policy-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "policy-incumbent" });
        await append("doc_b", "revised", revised("doc_b", { value: { by: "native" } }));
        const handedBack = await token(control);
        note("b-native", await probe({}));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "policy-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker after rows were lost makes the native step
        // reset and replay the group over the kept rows, restoring them.
        const settledDocuments = await documents(native);
        const settledHistory = await history(native);
        await native.query("DELETE FROM platform_policy_document_history WHERE document_id='doc_a'");
        await native.query("DELETE FROM platform_policy_documents WHERE document_id='doc_b'");
        await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const steps: string[] = [];
        for (let i = 0; i < 8 && !["completed", "current", "recovery refused"].includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        note("c-steps", steps.join(","));
        expect(await documents(native)).toEqual(settledDocuments);
        expect(await history(native)).toEqual(settledHistory);
        note("c-current", await probe({ step: "recover" }));
        note("c-after", await probe({}));
        await parity();
        console.info("c: lost marker reset and replay restores deleted rows");

        // A non-string status and a missing actor: the incumbent applies each
        // (node-postgres sends a number's text; the actor falls back to the
        // audit user), the native runner stalls the group without writing.
        // Each stalls and hands back on its own.
        async function stallAndHandBack(label: string, write: () => Promise<number>) {
          const before = await ledger(native);
          const at = await write();
          note(label + "-native", await probe({}));
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          // The stall records the refused fact as transient and applies nothing.
          const stalled = await ledger(native);
          expect(stalled.slice(0, before.length)).toEqual(before);
          expect(stalled.slice(before.length)).toMatchObject([{ global_position: String(at), status: "transient" }]);
          expect((await quarantineDetail(native)).blocked).toEqual([]);
          note(label + "-incumbent", String((await ts(native, control, "policy-incumbent")).processed));
          note(label + "-resume", await probe({}));
          await ts();
          await parity();
        }
        await stallAndHandBack("d", () => append("doc_d", "created", created("doc_d", { status: 5 })));
        expect((await documents(native)).map((r) => r.document_id)).toContain("doc_d");
        await stallAndHandBack("d-actor", () => append("doc_d", "revised", revised("doc_d", { actorUserId: null })));
        expect(
          (await history(native))
            .filter((r) => r.document_id === "doc_d")
            .map((r) => [r.event_type, r.status, r.actor_user_id]),
        ).toEqual([
          ["created", "5", "usr_author"],
          ["revised", "active", "usr_audit"],
        ]);
        console.info("d: port-only refusals stall the native group; the incumbent applies them on handback");

        // An invalid timestamp and an absent value (NOT NULL jsonb) fail in
        // PostgreSQL on both sides and quarantine their streams, while another
        // stream keeps moving.
        await append("doc_e", "created", created("doc_e", { effectiveFrom: "not a date" }));
        await append("doc_e", "revised", revised("doc_e"));
        const noValue = created("doc_f");
        delete noValue.value;
        await append("doc_f", "created", noValue);
        await append("doc_a", "revised", revised("doc_a", { status: "active", value: { still: "moving" } }));
        note("e", await probe({}));
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("e-retry", await probe({ retry: "platform-policy.document-doc_e" }));
        note("e-retry-none", await probe({ retry: "platform-policy.document-none" }));
        note(
          "e-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "policy-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream("platform-policy.document-doc_e", ctx),
            ),
          ),
        );
        await parity();
        console.info("e: PostgreSQL rejections quarantine the same streams; retries match");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 7 4",
        "b-incumbent=1",
        "b-native=applied 9 1",
        "c-steps=reset,completed",
        "c-current=current",
        "c-after=applied 9 0",
        // A stalled fact fails the pass; nothing past it commits.
        "d-native=page refused",
        "d-incumbent=1",
        "d-resume=applied 10 0",
        "d-actor-native=page refused",
        "d-actor-incumbent=1",
        "d-actor-resume=applied 11 0",
        "e=applied 15 4",
        'e-blocked=[["platform-policy.document-doc_e",1],["platform-policy.document-doc_f",0]]',
        "e-retry=still blocked",
        "e-retry-none=already resolved",
        expect.stringMatching(/^e-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
