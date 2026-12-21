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
  syncProjectionGroup,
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
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplace } from "../../../index";

const name = "marketplace_offer_policy_runner_parity";
const identity = "marketplace-offer-policy-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:marketplace." + identity;
const eventTypes = [
  "marketplace.offer-policy.authorized",
  "marketplace.offer-policy.commitment-consumed",
  "marketplace.offer-policy.created",
  "marketplace.offer-policy.paused",
  "marketplace.offer-policy.previewed",
  "marketplace.offer-policy.stopped",
  "marketplace.offer.buyer-policy-bound",
];
const roles = ["offer_policy_source_reader", "offer_policy_target_writer", "offer_policy_lease_writer"] as const;
const schemas = [
  "offer_policy_events",
  "offer_policy_native",
  "offer_policy_control",
  "offer_policy_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_OFFER_POLICY_RUNNER_URL,
    marker = process.env.MARKETPLACE_OFFER_POLICY_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_OFFER_POLICY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_OFFER_POLICY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_offer_policy_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_offer_policy_runner_parity$/u.test(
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
    throw new Error("invalid marketplace offer policy runner fixture");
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
          [name, "marketplace-offer-policy-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplace));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO offer_policy_source_reader",
  );
  // A pass inserts and patches policies and inserts memberships; the reset truncates both.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON marketplace_buyer_offer_policy_pages,marketplace_buyer_offer_policy_memberships TO offer_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO offer_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO offer_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO offer_policy_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO offer_policy_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Marketplace's own policy subscription from its handler
// set; the runner reads its source from a separate schema here so the native
// side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplace.createServices(createProjectionAwarePool(target), {});
  const sets = marketplace.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("marketplace", target, source, {
    subscriptionName: "marketplace." + identity,
    handlerKind: "projection",
    sourceContextName: "marketplace",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["marketplace."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("marketplace", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = marketplace.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...marketplace, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 2 });
  return { runner, group: group! };
}
async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the offer policy lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// The state as jsonb renders it, so member order and number spelling are the
// stored ones.
async function rows(db: PgQueryable) {
  return {
    pages: (
      await db.query(
        "SELECT policy_id,buyer_account_id,state::text AS state,last_stream_version FROM marketplace_buyer_offer_policy_pages ORDER BY policy_id",
      )
    ).rows,
    memberships: (
      await db.query(
        "SELECT offer_id,policy_id,buyer_account_id FROM marketplace_buyer_offer_policy_memberships ORDER BY offer_id",
      )
    ).rows,
  };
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

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [identity],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "offer-policy-runner-"));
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
      const probe = async (input: ProbeInput = {}) => {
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
        if (!(await done)) throw new Error("offer policy runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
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
  "replays stored buyer offer policy facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing offer policy fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_offer_policy_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const hash = "0123456789abcdef".repeat(4);
      const at = "2026-12-01T00:00:00.000Z";
      const stream = (policyId: string) => "marketplace.offer-policy-" + policyId;
      const audit = (policyId: string, extra: Record<string, unknown> = {}) => ({
        schemaVersion: 1,
        policyId,
        buyerAccountId: policyId === "bop_b" ? "acc_other" : "acc_buyer",
        actorUserId: "usr_buyer",
        operationId: "op_" + policyId,
        requestHash: hash,
        recordedAt: at,
        ...extra,
      });
      const policy = (
        type: string,
        policyId: string,
        extra: Record<string, unknown> = {},
        streamId = stream(policyId),
      ) => appendTo(streamId, "marketplace.offer-policy." + type, audit(policyId, extra) as JsonObject);
      const selection = (offerId: string, extra: Record<string, unknown> = {}) => ({
        offerId,
        offerVersion: 2,
        catalogItemId: "cat_" + offerId,
        productId: "cat_" + offerId + "::d1:o1",
        selectedOptions: [{ dimensionId: "d1", optionId: "o1" }],
        quantity: 1,
        maximumUnitItemAmount: "12.50",
        ...extra,
      });
      const preview = (terms: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
        previewId: hash,
        policyVersion: 3,
        terms,
        ...extra,
      });
      const outcomes = [
        {
          offerId: "off_1",
          currentUnitItemAmount: "13.00",
          result: { status: "target", unitItemAmount: "12.35", evidence: { basis: [1, null, { at }] } },
        },
        { offerId: "off_2", currentUnitItemAmount: "0.00", result: { status: "held", reason: "", evidence: {} } },
      ];
      const terms = { currency: "USD", adjustmentBps: -500, offers: [selection("off_1"), selection("off_2")] };
      const bound = (offerId: string, data: Record<string, unknown>, streamId = "marketplace.offer-" + offerId) =>
        appendTo(streamId, "marketplace.offer.buyer-policy-bound", { offerId, ...data } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "offer-policy-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "offer-policy-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const state = async (policyId: string) => {
        const page = (await rows(native)).pages.find((p) => p.policy_id === policyId);
        return page && { ...page, state: JSON.parse(String(page.state)) };
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A policy through preview, authorization, pause and a retired
        // commitment; another previewed with the retired allowance and no
        // adjustment, then stopped; a third left previewed; a second creation
        // (kept), a preview naming a policy from a stream behind it (guarded),
        // one for an unknown policy, three memberships (one repeated, one
        // numeric), a fact outside the prefix and another type.
        await policy("created", "bop_a");
        await policy("previewed", "bop_a", preview(terms, { outcomes }));
        await policy("authorized", "bop_a", {
          ...preview(terms, { outcomes }),
          revision: 1,
          consentedAt: "2026-12-02T00:00:00Z",
        });
        await policy("paused", "bop_a");
        await policy("commitment-consumed", "bop_a", {
          offerId: "off_1",
          offerVersion: 2,
          revision: 1,
          currency: "USD",
          unitItemAmount: "12.35",
          quantity: 1,
          itemAmount: "12.35",
          consumedItemAmount: "12.35",
          evaluationEvidence: { rule: "target", nested: [{ a: 1.5 }] },
        });
        await policy("created", "bop_b");
        const retired = { currency: "EUR", itemCommitmentAllowance: "50.00", offers: [selection("off_3")] };
        await policy("previewed", "bop_b", preview(retired));
        await policy("stopped", "bop_b");
        await policy("created", "bop_d");
        await policy("previewed", "bop_d", preview(retired, { policyVersion: 9 }));
        await policy("created", "bop_a");
        await policy("previewed", "bop_a", preview(terms), stream("bop_b"));
        await policy("previewed", "bop_c", preview(terms));
        await bound("off_1", { policyId: "bop_a", buyerAccountId: "acc_buyer" });
        await bound("off_1", { policyId: "bop_b", buyerAccountId: "acc_other" });
        await bound("off_2", { offerId: 42, policyId: "bop_b", buyerAccountId: "acc_other" });
        await policy("created", "bop_z", {}, "marketplaces.offer-policy-bop_z");
        await appendTo(stream("bop_a"), "marketplace.offer-policy.viewed", audit("bop_a") as JsonObject);
        note("a", await probe());
        await ts();
        await parity();
        expect(await state("bop_a")).toMatchObject({
          last_stream_version: 5,
          state: { status: "paused", revision: 1, currency: "USD", preview: null, authority: terms },
        });
        expect(await state("bop_b")).toMatchObject({
          buyer_account_id: "acc_other",
          state: { status: "stopped", revision: 0, authority: null, preview: null },
        });
        // The transform's output: no allowance, the default adjustment.
        expect((await state("bop_d"))!.state.preview).toEqual({
          previewId: hash,
          policyVersion: 9,
          terms: { currency: "EUR", adjustmentBps: 0, offers: [selection("off_3")] },
        });
        expect(await state("bop_c")).toBeUndefined();
        expect((await rows(native)).memberships).toEqual([
          { offer_id: "42", policy_id: "bop_b", buyer_account_id: "acc_other" },
          { offer_id: "off_1", policy_id: "bop_a", buyer_account_id: "acc_buyer" },
        ]);
        console.info("a: every policy transition, the decoded terms, the version guard, memberships and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await policy("paused", "bop_d");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "offer-policy-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "offer-policy-incumbent" });
        await bound("off_3", { policyId: "bop_d", buyerAccountId: "acc_buyer" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "offer-policy-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 2, as the incumbent's own
        // sync does on its target. A stray row in each table shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO marketplace_buyer_offer_policy_pages (policy_id,buyer_account_id,state,last_stream_version) VALUES ('bop_stray','acc_buyer','{}',1)",
          );
          await db.query(
            "INSERT INTO marketplace_buyer_offer_policy_memberships (offer_id,policy_id,buyer_account_id) VALUES ('off_stray','bop_stray','acc_buyer')",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "offer-policy-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        const replayed = await rows(native);
        expect(replayed.pages.map((p) => p.policy_id)).not.toContain("bop_stray");
        expect(replayed.memberships.map((m) => m.offer_id)).not.toContain("off_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 2 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group (unlogged, like the
        // group's own) refuses the native truncate, and the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE UNLOGGED TABLE offer_policy_dependent (policy_id text REFERENCES marketplace_buyer_offer_policy_pages (policy_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE offer_policy_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The codec's refusals quarantine the stream on both sides: an audit
        // of another schema version, a recorded time on a day the year does not
        // have, a non-canonical amount, an unknown member and a null adjustment.
        // So does PostgreSQL's rejection of a membership with no policy. Later
        // facts on those streams are deferred while another stream moves.
        await policy("created", "bop_q1", { schemaVersion: 2 });
        await policy("paused", "bop_q1");
        await policy("previewed", "bop_a", { ...preview(terms), recordedAt: "2026-02-29T00:00:00Z" });
        await policy(
          "previewed",
          "bop_b",
          preview({ currency: "USD", offers: [selection("off_1", { maximumUnitItemAmount: "012.50" })] }),
        );
        await policy("authorized", "bop_q2", { ...preview(terms), revision: 1, consentedAt: at, note: "x" });
        await policy("previewed", "bop_q3", preview({ ...terms, adjustmentBps: null }));
        await bound("off_q", { policyId: null, buyerAccountId: "acc_buyer" });
        await bound("off_4", { policyId: "bop_d", buyerAccountId: "acc_buyer" });
        // Boundary payloads, each previewing its own policy on its own stream,
        // so the incumbent's zod decides which apply and which quarantine.
        const card = "\u{1F0CF}";
        const boundaries: Record<string, unknown>[] = [
          { recordedAt: "2400-02-29T00:00:00Z" },
          { recordedAt: "2100-02-29T00:00:00Z" },
          { recordedAt: "2026-01-31T23:59:59.123456789Z" },
          { recordedAt: "2026-04-31T00:00:00Z" },
          { recordedAt: "2026-01-01T00:00Z" },
          { recordedAt: "2026-01-01T00:00:00+00:00" },
          { terms: { currency: "USD", offers: [selection("off_1", { maximumUnitItemAmount: "9999999999.99" })] } },
          { terms: { currency: "USD", offers: [selection("off_1", { maximumUnitItemAmount: "0.01" })] } },
          { terms: { currency: "USD", offers: [selection("off_1", { maximumUnitItemAmount: "0.00" })] } },
          { terms: { currency: "USD", offers: [selection("off_1", { maximumUnitItemAmount: "1.5" })] } },
          { terms: { currency: "USD", offers: [selection("off_1", { maximumUnitItemAmount: "01.50" })] } },
          { terms: { currency: "USD", offers: [selection("off_1", { productId: card.repeat(1024) })] } },
          { terms: { currency: "USD", offers: [selection("off_1", { productId: card.repeat(1025) })] } },
          { terms: { currency: "USD", adjustmentBps: -2500, offers: [selection("off_1")] } },
          { terms: { currency: "USD", adjustmentBps: 1, offers: [selection("off_1")] } },
          { terms: { currency: "USD", offers: Array.from({ length: 100 }, (_, i) => selection("off_" + i)) } },
          { terms: { currency: "USD", offers: Array.from({ length: 101 }, (_, i) => selection("off_" + i)) } },
          {
            terms: {
              currency: "USD",
              offers: [
                selection("off_1", {
                  selectedOptions: Array.from({ length: 100 }, (_, i) => ({ dimensionId: "d" + i, optionId: "o" })),
                }),
              ],
            },
          },
          { terms: { currency: "USD", offers: [selection("off_1")], extra: true } },
          { terms: { currency: "USD", itemCommitmentAllowance: null, offers: [selection("off_1")] } },
          { terms: { currency: "USD", offers: [selection("off_1", { quantity: 9007199254740991 })] } },
          { terms: { currency: "USD", offers: [selection("off_1", { quantity: 9007199254740992 })] } },
          { terms: { currency: "USD", offers: [selection("off_1", { offerVersion: 1.5 })] } },
          { outcomes: [{ ...outcomes[1], result: { status: "held", reason: "r", evidence: {}, extra: 1 } }] },
          { outcomes: [{ ...outcomes[0], result: { ...outcomes[0]!.result, evidence: [] } }] },
          { requestHash: hash.toUpperCase() },
        ];
        for (const [i, extra] of boundaries.entries()) {
          const policyId = "bop_v" + String(i).padStart(2, "0");
          await policy("previewed", policyId, { ...preview(terms), ...extra });
        }
        // Authorized and retired commitment-consumed boundaries, each on its
        // own policy stream. The consumed fact's offerId is any non-empty
        // string and its amounts any strings.
        const authorized = { ...preview(terms), revision: 1, consentedAt: at };
        const consumed = {
          offerId: "off_1",
          offerVersion: 1,
          revision: 1,
          currency: "USD",
          unitItemAmount: "1.00",
          quantity: 1,
          itemAmount: "1.00",
          consumedItemAmount: "1.00",
          evaluationEvidence: {},
        };
        const factBoundaries: [string, Record<string, unknown>][] = [
          ["authorized", { ...authorized, revision: 0 }],
          ["authorized", { ...authorized, consentedAt: "2026-12-01T00:00:00+00:00" }],
          ["authorized", { ...authorized, consentedAt: "2026-02-29T00:00:00Z" }],
          ["commitment-consumed", { ...consumed, offerId: "off.1 with spaces/and a tail" }],
          ["commitment-consumed", { ...consumed, offerId: "x".repeat(200) }],
          ["commitment-consumed", { ...consumed, offerId: "" }],
          ["commitment-consumed", { ...consumed, unitItemAmount: "", itemAmount: "plain", consumedItemAmount: "1" }],
          ["commitment-consumed", { ...consumed, evaluationEvidence: [] }],
          ["commitment-consumed", { ...consumed, currency: "usd" }],
        ];
        for (const [i, [type, extra]] of factBoundaries.entries())
          await policy(type, "bop_w" + String(i).padStart(2, "0"), extra);
        // The longest policy id an identity allows, and one longer.
        await policy("created", "x".repeat(128), { operationId: "op_x" });
        await policy("created", "x".repeat(129), { operationId: "op_x" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("bop_b") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "offer-policy-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("bop_b"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: codec refusals and PostgreSQL rejections quarantine the same streams; retries match");

        // A membership array member (a PostgreSQL array literal) and object
        // member (its JSON.stringify text): the incumbent writes each as text;
        // the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        for (const [label, offerId, extra, stored] of [
          ["c", "off_c", { policyId: ["bop_a"], buyerAccountId: "acc_buyer" }, { policy_id: '{"bop_a"}' }],
          ["o", "off_o", { policyId: "bop_a", buyerAccountId: { en: "x" } }, { buyer_account_id: '{"en":"x"}' }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await bound(offerId, extra);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the membership unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await rows(native)).memberships.map((m) => m.offer_id)).not.toContain(offerId);
          note(label + "-incumbent", String((await ts(native, control, "offer-policy-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await rows(native)).memberships.find((m) => m.offer_id === offerId)).toMatchObject(stored);
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "offer-policy-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 2 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        const nativeRows = await rows(native);
        const incumbentRows = await rows(inc);
        expect(nativeRows.pages).toEqual(incumbentRows.pages);
        expect(nativeRows.memberships).toEqual(
          incumbentRows.memberships.filter((m) => !["off_c", "off_o"].includes(String(m.offer_id))),
        );
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  // Sixteen handled facts under the prefix; one outside it and another
  // type are passed over.
  "a=applied 18 16",
  "b-incumbent=1",
  "b-native=applied 20 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":2}',
  "f-current=current",
  "f-after=applied 20 0",
  "g-steps=reset,completed",
  "g-after=applied 20 0",
  "h-rebuild=recovery stalled",
  // Codec refusals, boundary payloads, a PostgreSQL rejection and the
  // moving streams; bop_q1's pause is deferred behind its refusal.
  "d=applied 65 45",
  'd-blocked=[["marketplace.offer-off_q",0],["marketplace.offer-policy-bop_a",0],["marketplace.offer-policy-bop_b",0],["marketplace.offer-policy-bop_q1",1],["marketplace.offer-policy-bop_q2",0],["marketplace.offer-policy-bop_q3",0],["marketplace.offer-policy-bop_v01",0],["marketplace.offer-policy-bop_v03",0],["marketplace.offer-policy-bop_v04",0],["marketplace.offer-policy-bop_v05",0],["marketplace.offer-policy-bop_v08",0],["marketplace.offer-policy-bop_v09",0],["marketplace.offer-policy-bop_v10",0],["marketplace.offer-policy-bop_v12",0],["marketplace.offer-policy-bop_v14",0],["marketplace.offer-policy-bop_v16",0],["marketplace.offer-policy-bop_v18",0],["marketplace.offer-policy-bop_v19",0],["marketplace.offer-policy-bop_v21",0],["marketplace.offer-policy-bop_v22",0],["marketplace.offer-policy-bop_v23",0],["marketplace.offer-policy-bop_v24",0],["marketplace.offer-policy-bop_v25",0],["marketplace.offer-policy-bop_w00",0],["marketplace.offer-policy-bop_w01",0],["marketplace.offer-policy-bop_w02",0],["marketplace.offer-policy-bop_w05",0],["marketplace.offer-policy-bop_w07",0],["marketplace.offer-policy-bop_w08",0],["marketplace.offer-policy-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  // Each stall is a refused page on the native side.
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 66 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 67 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'marketplace.marketplace-offer-policy-projection' cannot complete rebuild with blocked streams.",
];
