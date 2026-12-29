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
import { module as checkout } from "../../../../index";

const name = "payment_affordance_runner_parity";
const identity = "checkout.payment-affordance-projection";
const key = identity + ":payments:v1";
const leaseName = "projection-group:checkout." + identity;
const eventTypes = ["payments.checkout-affordances-published"];
const roles = [
  "payment_affordance_source_reader",
  "payment_affordance_target_writer",
  "payment_affordance_lease_writer",
] as const;
const schemas = [
  "payment_affordance_events",
  "payment_affordance_native",
  "payment_affordance_control",
  "payment_affordance_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHECKOUT_PAYMENT_AFFORDANCE_RUNNER_URL,
    marker = process.env.CHECKOUT_PAYMENT_AFFORDANCE_RUNNER_MARKER,
    binary = process.env.CHECKOUT_PAYMENT_AFFORDANCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHECKOUT_PAYMENT_AFFORDANCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payment_affordance_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payment_affordance_runner_parity$/u.test(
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
    throw new Error("invalid payment affordance runner fixture");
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
          [name, "payment-affordance-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(checkout));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO payment_affordance_source_reader",
  );
  // A pass upserts and clears an account's instruments; the reset truncates.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON checkout_payment_affordance_account_snapshots,checkout_payment_affordance_pages TO payment_affordance_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO payment_affordance_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO payment_affordance_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO payment_affordance_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO payment_affordance_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Checkout's Payments subscription from its manifest; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = checkout.createServices(createProjectionAwarePool(target), {});
  const matches = checkout.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "payments",
  );
  expect(matches).toHaveLength(1);
  expect(Object.keys(matches[0]!.handlers)).toEqual(eventTypes);
  expect(matches[0]!.eventTypes).toEqual(eventTypes);
  expect(matches[0]!.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("checkout", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 1,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = checkout.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "checkout",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...checkout,
          eventSubscriptions: checkout.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the payment affordance lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='payments' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Timestamps as the server renders them.
async function affordances(db: PgQueryable) {
  return {
    accounts: (
      await db.query(
        "SELECT account_id,published_at::text AS published_at,last_stream_version FROM checkout_payment_affordance_account_snapshots ORDER BY account_id",
      )
    ).rows,
    instruments: (
      await db.query(
        `SELECT account_id,instrument_id,payment_method_category,display_label,confirmation_experience,readiness,checkout_eligible,is_default,
        removed_at::text AS removed_at,created_at::text AS created_at,updated_at::text AS updated_at,published_at::text AS published_at,last_stream_version
        FROM checkout_payment_affordance_pages ORDER BY account_id,instrument_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "payment-affordance-runner-"));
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
        if (!(await done)) throw new Error("payment affordance runner exited without receipt");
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
  "replays stored affordance facts natively with the incumbent's snapshots, instruments, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing payment affordance fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_payment_affordance_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const stream = (id: string) => "payments.checkout-affordances-" + id;
      const card = (id: string, extra: JsonObject = {}): JsonObject => ({
        instrumentId: id,
        paymentMethodCategory: "card",
        displayLabel: "Card " + id,
        confirmationExperience: "inline",
        readiness: "ready",
        checkoutEligible: true,
        isDefault: false,
        removedAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        ...extra,
      });
      const published = (account: string, instruments: unknown, extra: JsonObject = {}, streamId = stream(account)) =>
        appendTo(streamId, "payments.checkout-affordances-published", {
          accountId: account,
          savedCheckoutInstruments: instruments,
          publishedAt: "2026-12-02T00:00:00.000Z",
          ...extra,
        } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "payment-affordance-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "payment-affordance-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await affordances(native)).toEqual(await affordances(inc));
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

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // Publications with numbers and boolean text bound through String; a
        // later publication that replaces an account's list; an empty list
        // that clears it; an older publication of the same account from
        // another stream that the snapshot guard skips, leaving the list; an
        // offset publication time; and another type on the stream.
        await published("acc_a", [card("ins_1", { isDefault: true }), card("ins_2", { checkoutEligible: "false" })]);
        await published("acc_a", [card("ins_2", { displayLabel: 42, readiness: 1.5 })], {
          publishedAt: "2026-12-03T00:00:00.123456+05:30",
        });
        await published("acc_b", [card("ins_1")]);
        await published("acc_b", []);
        await published("acc_c", [card("ins_9")]);
        await published("acc_c", [card("ins_9")]);
        await published("acc_c", [card("ins_8")], {}, "payments.checkout-affordances-other");
        await appendTo(stream("acc_a"), "payments.payment-created", { paymentId: "pay_1" });
        note("a", await probe());
        await ts();
        await parity();
        const { accounts, instruments } = await affordances(native);
        expect(instruments.filter((i) => i.account_id === "acc_a")).toMatchObject([
          { instrument_id: "ins_2", display_label: "42", readiness: "1.5", last_stream_version: 2 },
        ]);
        expect(instruments.filter((i) => i.account_id === "acc_b")).toEqual([]);
        expect(instruments.filter((i) => i.account_id === "acc_c")).toMatchObject([{ instrument_id: "ins_9" }]);
        expect(accounts.map((a) => [a.account_id, a.last_stream_version])).toEqual([
          ["acc_a", 2],
          ["acc_b", 2],
          ["acc_c", 2],
        ]);
        console.info("a: publish, replace, clear, stale publication, offset time and type filter");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await published("acc_b", [card("ins_3")]);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "payment-affordance-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "payment-affordance-incumbent" });
        await published("acc_b", [card("ins_3"), card("ins_4")]);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "payment-affordance-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO checkout_payment_affordance_account_snapshots (account_id,published_at) VALUES ('acc_stray',now())",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "payment-affordance-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await affordances(native)).accounts.map((a) => a.account_id)).not.toContain("acc_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await affordances(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await affordances(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE payment_affordance_dependent (account text REFERENCES checkout_payment_affordance_account_snapshots (account_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await affordances(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE payment_affordance_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The incumbent's loop throws on a missing list and on a null
        // element, after its snapshot and clear: both sides roll back and
        // quarantine. A string list visits its characters, whose members are
        // all undefined (NOT NULL); an absent label (NOT NULL), a non-boolean
        // eligibility and an invalid publication time fail in PostgreSQL. Each
        // quarantines its stream and defers later facts, while another stream
        // keeps moving.
        await published("acc_d", undefined);
        await published("acc_d", [card("ins_1")]);
        await published("acc_e", [card("ins_1"), null]);
        await published("acc_f", "ab");
        const unlabeled = card("ins_1");
        delete unlabeled.displayLabel;
        await published("acc_g", [unlabeled]);
        await published("acc_h", [card("ins_1", { checkoutEligible: "maybe" })]);
        await published("acc_i", [], { publishedAt: "not a date" });
        await published("acc_c", [card("ins_7")]);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        expect((await affordances(native)).accounts.map((a) => a.account_id)).not.toContain("acc_d");
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("acc_e") }));
        note("d-retry-none", await probe({ retry: stream("acc_none_blocked") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "payment-affordance-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(stream("acc_e"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal) and an object member
        // (its JSON.stringify text) bound directly: the incumbent writes each as
        // text; the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        for (const [label, account, extra, stored] of [
          ["c", "acc_c2", { readiness: ["ready"] }, { readiness: '{"ready"}' }],
          ["o", "acc_o", { displayLabel: { en: "x" } }, { display_label: '{"en":"x"}' }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await published(account, [card("ins_1", extra as JsonObject)]);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the snapshot unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await affordances(native)).accounts.map((a) => a.account_id)).not.toContain(account);
          note(label + "-incumbent", String((await ts(native, control, "payment-affordance-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await affordances(native)).instruments.find((i) => i.account_id === account)).toMatchObject(stored);
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A list too long for one event arrives as consecutive events in one
        // append, each with the kept instruments and a part of the removed
        // ones. The last event's list is what both sides keep.
        const splitAt = "2026-12-04T00:00:00.000Z";
        const removed = { readiness: "removed", checkoutEligible: false, removedAt: splitAt };
        const keptCards = [card("ins_1", { isDefault: true }), card("ins_2")];
        await store.appendToStream({
          streamId: stream("acc_p"),
          expectedVersion: "any",
          context,
          events: ["ins_3", "ins_4"].map((id) => ({
            eventType: "payments.checkout-affordances-published",
            payload: {
              accountId: "acc_p",
              savedCheckoutInstruments: [...keptCards, card(id, removed)],
              publishedAt: splitAt,
            },
          })),
        });
        note("p", await probe());
        await ts();
        await parity();
        expect((await affordances(native)).instruments.filter((i) => i.account_id === "acc_p")).toMatchObject([
          { instrument_id: "ins_1", is_default: true, readiness: "ready", last_stream_version: 2 },
          { instrument_id: "ins_2", readiness: "ready", last_stream_version: 2 },
          { instrument_id: "ins_4", readiness: "removed", last_stream_version: 2 },
        ]);
        console.info("p: a publication split over two events ends with the last event's list");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild. The
        // native replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "payment-affordance-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // The stalled replay reaches neither the array fact nor anything after it.
        const unreached = ["acc_c2", "acc_o", "acc_p"];
        const without = (a: Awaited<ReturnType<typeof affordances>>) => ({
          accounts: a.accounts.filter((r) => !unreached.includes(String(r.account_id))),
          instruments: a.instruments.filter((r) => !unreached.includes(String(r.account_id))),
        });
        expect(await affordances(native)).toEqual(without(await affordances(inc)));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 8 7",
        "b-incumbent=1",
        "b-native=applied 10 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 10 0",
        "g-steps=reset,completed",
        "g-after=applied 10 0",
        "h-rebuild=recovery stalled",
        "d=applied 18 8",
        'd-blocked=[["payments.checkout-affordances-acc_d",1],["payments.checkout-affordances-acc_e",0],["payments.checkout-affordances-acc_f",0],["payments.checkout-affordances-acc_g",0],["payments.checkout-affordances-acc_h",0],["payments.checkout-affordances-acc_i",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        'd-retry-incumbent={"projectionKey":"checkout.payment-affordance-projection:payments:v1","streamId":"payments.checkout-affordances-acc_e","state":"still-blocked","inspectedEvents":1,"appliedEvents":0,"errorMessage":"Cannot read properties of null (reading \'instrumentId\')"}',
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 19 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 20 0",
        "p=applied 22 2",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'checkout.checkout.payment-affordance-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
