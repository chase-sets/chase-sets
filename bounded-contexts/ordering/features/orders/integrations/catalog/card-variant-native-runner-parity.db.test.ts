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
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import { module as ordering } from "../../../../index";

const name = "ordering_variant_runner_parity";
const identity = "ordering-catalog-card-variant-projection";
const key = identity + ":catalog:v1";
const { cardVariant } = catalogSeedIds.fields;
const leaseName = "projection-group:ordering." + identity;
const eventTypes = [
  "catalog.catalog-item.blueprint-assigned",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.field-value-cleared",
];
const roles = [
  "ordering_variant_source_reader",
  "ordering_variant_target_writer",
  "ordering_variant_lease_writer",
] as const;
const schemas = [
  "ordering_variant_events",
  "ordering_variant_native",
  "ordering_variant_control",
  "ordering_variant_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.ORDERING_CARD_VARIANT_RUNNER_URL,
    marker = process.env.ORDERING_CARD_VARIANT_RUNNER_MARKER,
    binary = process.env.ORDERING_CARD_VARIANT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_CARD_VARIANT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_variant_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_variant_runner_parity$/u.test(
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
    throw new Error("invalid ordering card variant runner fixture");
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
          [name, "ordering-variant-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(ordering));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ordering_variant_source_reader",
  );
  // A pass upserts rows. The reset keeps them and clears the ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ordering_catalog_card_variants TO ordering_variant_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO ordering_variant_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO ordering_variant_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO ordering_variant_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ordering_variant_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Ordering's Catalog subscription from its manifest; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = ordering.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const matches = ordering.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "catalog",
  );
  expect(matches).toHaveLength(1);
  expect(Object.keys(matches[0]!.handlers)).toEqual(eventTypes);
  expect(matches[0]!.eventTypes).toEqual(eventTypes);
  expect(matches[0]!.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("ordering", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 1,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 500,
  });
  const groups = ordering.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "ordering",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...ordering,
          eventSubscriptions: ordering.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the card variant lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Where the checkpoint and its recovery marker stand, and the group's generation.
async function reached(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return { checkpoints: rows, generation: await generation(db) };
}
async function variants(db: PgQueryable) {
  return (
    await db.query<{ catalog_item_id: string; blueprint_id: string | null; card_variant: string | null }>(
      "SELECT * FROM ordering_catalog_card_variants ORDER BY catalog_item_id",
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
  const dir = await mkdtemp(join(tmpdir(), "ordering-variant-runner-"));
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
        if (!(await done)) throw new Error("card variant runner exited without receipt");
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
  "replays stored Catalog facts natively with the incumbent's card variants, ledger, quarantine and handback",
  async () => {
    if (!config) throw new Error("missing ordering card variant fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const context = {
        tenantId: "tnt_ordering_variant_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, type: string, payload: object) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: "catalog.catalog-item." + type, payload: payload as JsonObject }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const item = (id: string) => "catalog.item-" + id;
      const blueprint = (id: string, blueprintId: unknown) => appendTo(item(id), "blueprint-assigned", { blueprintId });
      const variant = (id: string, value: unknown, fieldId: unknown = cardVariant) =>
        appendTo(item(id), "field-value-set", { fieldId, value });
      const cleared = (id: string, fieldId: unknown = cardVariant) =>
        appendTo(item(id), "field-value-cleared", { fieldId });
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "ordering-variant-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "ordering-variant-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "ordering-variant-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      async function parity() {
        expect(await variants(native)).toEqual(await variants(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await reached(native)).toEqual(await reached(inc));
      }
      /** What an item's row keeps: its Blueprint and its Card Variant. */
      const row = async (id: string) => {
        const found = (await variants(native)).find((candidate) => candidate.catalog_item_id === id);
        return found && [found.blueprint_id, found.card_variant];
      };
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
      const loseMarkers = async () => {
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
      };
      const retryIncumbent = (label: string, streamId: string) =>
        recorded.ran(label, () =>
          leased(otherControl, "ordering-variant-incumbent", async (ctx) =>
            String((await incumbent(inc, source).runner.retryBlockedStream(streamId, ctx)).state),
          ),
        );
      /** The streams still blocked. A retried one keeps its row, as resolved. */
      const blocked = async () =>
        JSON.stringify(
          (await quarantineDetail(native)).blocked.flatMap((row) => {
            const { stream_id, deferred_event_count, state } = row as Record<string, unknown>;
            return state === "resolved" ? [] : [[stream_id, deferred_event_count]];
          }),
        );

      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // Each fact keeps its own column, in whichever order they come.
        await blueprint("whole", "bpr_card");
        await variant("whole", "Reverse Holo");
        await variant("first", " Holo\u00a0");
        await blueprint("first", "bpr_card");
        await blueprint("sealed", "bpr_box");
        await variant("changed", "Holo");
        await variant("changed", "Cracked Ice Holo");
        await blueprint("cleared", "bpr_card");
        await variant("cleared", "Holo");
        await cleared("cleared");
        await cleared("bare");
        // Another field writes nothing, on any item.
        await variant("whole", "Rare", catalogSeedIds.fields.rarity);
        await cleared("whole", catalogSeedIds.fields.rarity);
        await variant("rare", "Rare", catalogSeedIds.fields.rarity);
        await appendTo(item("whole"), "published", {});
        note("a", await probe());
        await ts("a");
        await parity();
        expect(await row("whole")).toEqual(["bpr_card", "Reverse Holo"]);
        expect(await row("first")).toEqual(["bpr_card", " Holo\u00a0"]);
        expect(await row("sealed")).toEqual(["bpr_box", null]);
        expect(await row("changed")).toEqual([null, "Cracked Ice Holo"]);
        expect(await row("cleared")).toEqual(["bpr_card", null]);
        expect(await row("bare")).toEqual([null, null]);
        expect(await row("rare")).toBeUndefined();
        console.info("a: each fact's own column, and other fields");

        // Values Catalog does not write. A blank text and a value that is no text keep nothing.
        for (const [index, value] of ["", "\ufeff\u00a0 ", null, 1, true, ["Holo"], { value: "Holo" }].entries()) {
          await blueprint(`odd-${index}`, "bpr_card");
          await variant(`odd-${index}`, "Holo");
          await blueprint(`odd-${index}`, value);
          await variant(`odd-${index}`, value);
        }
        await appendTo(item("whole"), "field-value-set", {});
        await appendTo(item("whole"), "field-value-set", { fieldId: [cardVariant], value: "Holo" });
        await appendTo(item("missing"), "blueprint-assigned", {});
        await appendTo(item("missing"), "field-value-set", { fieldId: cardVariant });
        note("o", await probe());
        await ts("o");
        await parity();
        for (let index = 0; index < 7; index++) expect(await row(`odd-${index}`)).toEqual([null, null]);
        expect(await row("missing")).toEqual([null, null]);
        expect(await row("whole")).toEqual(["bpr_card", "Reverse Holo"]);
        console.info("o: blank texts, other values and missing members");

        // More facts than one page holds.
        for (let index = 0; index < 1_100; index++) await variant(`many-${index % 40}`, `Variant ${index}`);
        for (let step = 1; (await checkpoint(native))?.pos !== String(head) && step < 20; step++)
          note(`m-${step}`, await probe());
        for (let step = 1; (await checkpoint(inc))?.pos !== String(head) && step < 20; step++) await ts(`m-${step}`);
        await parity();
        expect(await row("many-39")).toEqual([null, "Variant 1079"]);
        console.info("m: more facts than a page holds");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await variant("whole", "incumbent");
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "ordering-variant-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await variant("whole", "native");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "ordering-variant-native" });
        await ts("b");
        await parity();
        expect(await row("whole")).toEqual(["bpr_card", "native"]);
        // A worker that holds the lease keeps the runner out.
        note("b-contended", await leased(control, "another-worker", () => probe()));
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers facts again, here fewer than a page holds. The ledger has them, so
        // nothing changes.
        const delivered = await variants(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=$1::bigint`, [head - 30]);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await variants(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A server crash empties the unlogged table and its marker. Both sides replay
        // to the same rows and settle revision 1. A stray row stays: the reset only replays.
        const kept = await variants(native);
        for (const db of [native, inc]) {
          await db.query("TRUNCATE ordering_catalog_card_variants");
          await db.query("INSERT INTO ordering_catalog_card_variants (catalog_item_id) VALUES ('stray')");
        }
        await loseMarkers();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await row("stray")).toEqual([null, null]);
        for (const db of [native, inc])
          await db.query("DELETE FROM ordering_catalog_card_variants WHERE catalog_item_id='stray'");
        expect(await variants(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: a replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await variants(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL refuses one item's row for now, which holds both groups
        // before it, and another's for good, which quarantines that item and
        // defers its later facts while others keep moving.
        const refuse = async (id: string, code: string) => {
          for (const db of [native, inc])
            await db.query(`CREATE OR REPLACE FUNCTION refuse_variant() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
              IF NEW.catalog_item_id='${id}' THEN RAISE EXCEPTION '${id}' USING ERRCODE='${code}'; END IF;
              RETURN NEW; END $$`);
        };
        await refuse("busy", "40001");
        for (const db of [native, inc])
          await db.query(`CREATE TRIGGER refuse_variant BEFORE INSERT OR UPDATE ON ordering_catalog_card_variants
            FOR EACH ROW EXECUTE FUNCTION refuse_variant()`);
        const good = head;
        const busy = await variant("busy", "Holo");
        note("t-native", await probe());
        await expect(ts("t")).rejects.toThrow();
        for (const db of [native, inc]) {
          expect(await checkpoint(db)).toMatchObject({ pos: String(good) });
          expect((await ledger(db)).at(-1)).toMatchObject({ global_position: String(busy), status: "transient" });
          expect((await quarantineDetail(db)).blocked).toEqual([]);
        }
        await refuse("refused", "23514");
        note("t-again", await probe());
        await ts("t-again");
        await parity();
        await variant("refused", "Holo");
        await blueprint("refused", "bpr_card");
        await variant("first", "moved");
        note("d", await probe());
        await ts("d");
        await parity();
        note("d-blocked", await blocked());
        expect(await row("refused")).toBeUndefined();
        expect(await row("first")).toEqual(["bpr_card", "moved"]);
        note("d-retry", await probe({ retry: item("refused") }));
        note("d-retry-incumbent", await retryIncumbent("d-retry", item("refused")));
        await parity();
        console.info("t, d: a refusal for now holds the group; one for good quarantines the item");

        // A replay with a blocked stream completes no rebuild on either side.
        // Once the refusal is gone an operator's retry applies the item's facts
        // in order, and both rebuilds complete.
        await loseMarkers();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        await parity();
        for (const db of [native, inc])
          await db.query(
            "DROP TRIGGER refuse_variant ON ordering_catalog_card_variants; DROP FUNCTION refuse_variant()",
          );
        note("e-retry", await probe({ retry: item("refused") }));
        note("e-retry-incumbent", await retryIncumbent("e-retry", item("refused")));
        note("e-again", await recoverUntilSettled(probe));
        note("e-again-incumbent", await synced("e-again"));
        await parity();
        expect(await row("refused")).toEqual(["bpr_card", "Holo"]);
        console.info("e: a blocked stream holds the rebuild open until it is retried");

        // A payload that is no object stalls both groups before the fact until
        // the source is mended.
        const odd = await variant("whole", "mended");
        const payload = (value: string) =>
          source.query("UPDATE event_store_events SET payload=$2::text::jsonb WHERE global_position=$1::text::bigint", [
            String(odd),
            value,
          ]);
        await payload("[]");
        note("s-data", await probe());
        let refused = "applied";
        await ts("s-data").catch(() => {
          refused = "stalled";
        });
        note("s-data-incumbent", refused);
        await payload(JSON.stringify({ fieldId: cardVariant, value: "mended" }));
        note("s-mended", await probe());
        await ts("s-mended");
        await parity();
        expect(await row("whole")).toEqual(["bpr_card", "mended"]);
        console.info("s: a payload that is no object stalls");

        // On a stream that is not an item's, another field's fact is passed over and
        // one that would write a row quarantines the stream on both sides.
        const stray = "catalog.brand-b1";
        await appendTo(stray, "field-value-set", { fieldId: catalogSeedIds.fields.rarity, value: "Rare" });
        note("q-passed", await probe());
        note("q-passed-blocked", await blocked());
        await appendTo(stray, "field-value-cleared", { fieldId: cardVariant });
        await appendTo(stray, "blueprint-assigned", { blueprintId: "bpr_card" });
        await variant("first", "last");
        note("q", await probe());
        await ts("q");
        await parity();
        note("q-blocked", await blocked());
        note("q-retry", await probe({ retry: stray }));
        note("q-retry-incumbent", await retryIncumbent("q-retry", stray));
        note("q-retry-none", await probe({ retry: item("none-blocked") }));
        await parity();
        console.info("q: a stream that is not an item's is quarantined");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 15 14",
        "o=applied 47 32",
        "m-1=applied 147 100",
        "m-2=applied 247 100",
        "m-3=applied 347 100",
        "m-4=applied 447 100",
        "m-5=applied 547 100",
        "m-6=applied 647 100",
        "m-7=applied 747 100",
        "m-8=applied 847 100",
        "m-9=applied 947 100",
        "m-10=applied 1047 100",
        "m-11=applied 1147 100",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 1149 1",
        "b-contended=contended",
        "r=applied 1149 30",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 1149 0",
        "g-steps=reset,completed",
        "g-after=applied 1149 0",
        "t-native=page refused",
        "t-again=applied 1150 1",
        "d=applied 1153 3",
        'd-blocked=[["catalog.item-refused",1]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'ordering.ordering-catalog-card-variant-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        "e-retry=resolved",
        "e-retry-incumbent=resolved",
        "e-again=completed",
        "e-again-incumbent=completed",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-mended=applied 1154 1",
        "q-passed=applied 1155 1",
        "q-passed-blocked=[]",
        "q=applied 1158 3",
        'q-blocked=[["catalog.brand-b1",1]]',
        "q-retry=still blocked",
        "q-retry-incumbent=still-blocked",
        "q-retry-none=already resolved",
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
