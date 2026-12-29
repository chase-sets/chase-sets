import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as platformOperations } from "../../../index";
import type { SellerSaleFact } from "../../seller-compliance-sales/read-model/queries";
import { evaluateSellerComplianceCohort, type CohortEvaluationInput } from "../domain/cohort-window";
import { decodeSellerComplianceCohortPolicyValue } from "../domain/seller-compliance-cohort-policy";

const name = "platform_operations_cohort_sweep_runner_parity";
const job = "platform-operations.seller-compliance-cohort-sweep";
const intervalMs = 60_000;
const policyKey = "platform-operations.seller-compliance-cohort";
const roles = ["cohort_sweep_target_writer", "cohort_sweep_lease_writer"] as const;
/** Each role's own schema, then the incumbent's two. */
const schemas = ["cohort_sweep_native", "cohort_sweep_control", "cohort_sweep_incumbent", "incumbent_control"] as const;
const DAY = 86_400_000;
const iso = (at: number) => new Date(at).toISOString();

function configuration() {
  const url = process.env.COHORT_SWEEP_RUNNER_URL,
    marker = process.env.COHORT_SWEEP_RUNNER_MARKER,
    binary = process.env.COHORT_SWEEP_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.COHORT_SWEEP_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/platform_operations_cohort_sweep_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/platform_operations_cohort_sweep_runner_parity$/u.test(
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
    throw new Error("invalid cohort sweep runner fixture");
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
          [name, "cohort-sweep-runner-parity:" + marker, roles, major],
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
  const pool = (schema: (typeof schemas)[number]) => schemaPool(raw, schema);
  const [native, inc] = [pool("cohort_sweep_native"), pool("cohort_sweep_incumbent")];
  const [control, otherControl] = [pool("cohort_sweep_control"), pool("incumbent_control")];
  // The context's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(platformOperations, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT ON event_store_events,event_store_events_global_position_seq,platform_operations_seller_compliance_sales TO cohort_sweep_target_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_operations_seller_compliance_cohorts,platform_operations_seller_compliance_sweep_checkpoints TO cohort_sweep_target_writer;
        GRANT SELECT,INSERT ON platform_operations_seller_compliance_cohort_transitions,platform_operations_seller_compliance_evaluation_failures TO cohort_sweep_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO cohort_sweep_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO cohort_sweep_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

const servicesOf = (target: PgTransactionalPool) =>
  platformOperations.createServices(createProjectionAwarePool(target), {});

/** The worker's own scheduled runner of the job, over this target and control plane. */
function incumbent(target: PgTransactionalPool, control: PgTransactionalPool) {
  const runners = platformOperations.workerJobFactories.createPlatformOperationsSellerComplianceCohortSweepRunners({
    services: { "platform-operations": servicesOf(target) },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
/** Every row the sweep writes, whole but for the ledger's own recording time. */
const TABLES = {
  cohorts: "SELECT t.* FROM platform_operations_seller_compliance_cohorts t ORDER BY seller_account_id",
  transitions:
    "SELECT to_jsonb(t)-'recorded_at' AS row FROM platform_operations_seller_compliance_cohort_transitions t ORDER BY seller_account_id,transition_version",
  failures:
    "SELECT t.* FROM platform_operations_seller_compliance_evaluation_failures t ORDER BY seller_account_id,evaluation_at,failure_kind",
  checkpoint: "SELECT t.* FROM platform_operations_seller_compliance_sweep_checkpoints t",
};
async function written(db: PgQueryable) {
  const rows: Record<string, unknown> = {};
  for (const [table, sql] of Object.entries(TABLES)) rows[table] = await all(db, sql);
  return rows;
}
// The row count of every table: a job that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        updated_at>=last_started_at AS moved FROM platform_scheduled_runners ORDER BY 1`,
  );

/** Runs the parity example once and returns the one line it writes. */
async function run(binary: string, input: unknown, env: NodeJS.ProcessEnv, most: number) {
  const proc = spawn(binary, [], { env, stdio: ["pipe", "pipe", "ignore"], timeout: 300_000, windowsHide: true });
  const chunks: string[] = [];
  let length = 0;
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    chunks.push(chunk);
    length += chunk.length;
    if (length > most) proc.kill();
  });
  const done = new Promise<boolean>((resolve) => {
    proc.once("error", () => resolve(false));
    proc.once("close", (code) => resolve(code === 0));
  });
  proc.stdin.on("error", () => proc.kill());
  proc.stdin.end(JSON.stringify(input));
  if (!(await done)) throw new Error("cohort sweep runner exited without receipt");
  return JSON.parse(chunks.join("")) as unknown;
}

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: () => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "cohort-sweep-runner-"));
  try {
    const cert = await createCertificates(dir);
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
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const env = { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot };
      const probe = async () => {
        const fixture = { target, control, marker: config.marker, interval: intervalMs };
        const receipt = await run(config.binary, fixture, env, 64);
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

type Raw = Record<string, unknown>;
type Sale = Omit<
  SellerSaleFact,
  | "sellerAccountId"
  | "itemGrossCents"
  | "salesTaxCents"
  | "authenticityFeeCents"
  | "protectionCents"
  | "orderTotalCents"
  | "sellerPayoutCents"
  | "classificationInputsVersion"
  | "changeSequence"
  | "revision"
>;

/** One sale of a dollar in a month, three dollars disclosed. */
const basePolicy: Raw = {
  activated: true,
  currencyCode: "USD",
  qualifyingTransactionCount: 1,
  qualifyingGrossCents: "100",
  disclosureGrossCents: "300",
  windowMonths: 1,
  lookbackMonths: 1,
  comparisonIsInclusive: true,
  saleUnit: "captured-order",
  qualifyingGrossBasis: "item-gross",
  refundTreatment: "exclude-refunded",
  postCaptureCancellationTreatment: "exclude-cancelled",
  mixedLineTreatment: "exclude-mixed",
  unclassifiableTreatment: "exclude-unclassifiable",
  classificationRules: [{ source: "productId", value: "card" }],
};

/** A repeatable source of policies and sales, dense in month ends, ties and rare values. */
function generator(seed: number) {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const chance = (share: number) => random() < share;
  const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const policy = (activated: boolean): Raw => {
    const windowMonths = pick([1, 1, 1, 2, 3, 6, 12, 24]);
    const gross = pick([0, 100, 500, 1000]);
    return {
      ...basePolicy,
      activated,
      qualifyingTransactionCount: pick([1, 1, 1, 2, 3, 4]),
      qualifyingGrossCents: chance(0.5) ? String(gross) : gross,
      disclosureGrossCents: String(gross + pick([0, 200, 700, 2000])),
      windowMonths,
      lookbackMonths: windowMonths + pick([0, 0, 1, 2, 6, 11]),
      comparisonIsInclusive: chance(0.7),
      qualifyingGrossBasis: pick(["item-gross", "item-gross-plus-shipping"]),
      refundTreatment: pick(["exclude-refunded", "count-refunded"]),
      postCaptureCancellationTreatment: pick(["exclude-cancelled", "exclude-if-fully-refunded", "count-cancelled"]),
      mixedLineTreatment: pick(["exclude-mixed", "count-mixed"]),
      unclassifiableTreatment: pick(["exclude-unclassifiable", "count-unclassifiable"]),
      classificationRules: pick([
        [{ source: "productId", value: "card" }],
        [{ source: "catalogItemId", value: "item" }],
        [
          { source: "productId", value: "card" },
          { source: "selectedOptionId", value: "foil" },
        ],
        [{ source: "gradedCard", value: pick(["graded", "true", "PSA"]) }],
      ]),
    };
  };
  const line = () =>
    pick<unknown>([
      { productId: "card", catalogItemId: "item" },
      { productId: "card", catalogItemId: "item", gradedCard: { gradingCompany: "PSA" } },
      { productId: "card", gradedCard: "PSA", selectedOptions: ["foil"] },
      { productId: "other", selectedOptions: [{ optionId: "foil" }, null] },
      { productId: "other", gradedCard: false, selectedOptions: "foil" },
      { catalogItemId: "item", gradedCard: { gradingCompany: "BGS" }, selectedOptions: [{ value: "foil" }] },
      null,
    ]);
  /** An instant of a day in the range, often at its edges and in the last days of a month. */
  const instant = (from: number, to: number) => {
    let day = Math.floor((from + random() * (to - from)) / DAY) * DAY;
    if (chance(0.35)) {
      const date = new Date(day);
      day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) - pick([1, 1, 2, 3, 4]) * DAY;
    }
    return day + pick([0, 0, 1, DAY - 1, between(0, DAY - 1)]);
  };
  const sale = (id: string, from: number, to: number): Sale => {
    const cap = pick([100, 200, 500]);
    const rarely = (share: number) => (chance(share) ? ["synthetic-anomaly"] : []);
    return {
      paymentId: "pay_" + id,
      orderId: pick(["ord_", "Ord-"]) + id,
      saleState: (chance(0.97) ? "captured" : "synthetic-state") as never,
      occurredAt: iso(instant(from, to)),
      currencyCode: chance(0.97) ? "USD" : pick(["EUR", null]),
      shippingChargeCents: chance(0.95) ? String(pick([0, 50, 400])) : null,
      marketplaceSalesFeeCents: chance(0.98) ? String(pick([0, 10, 25])) : null,
      sellerItemNetCents: chance(0.98) ? String(chance(0.03) ? -300 : pick([50, 90, 100, 300, 900])) : null,
      refundedOrderTotalCents: chance(0.85) ? null : String(chance(0.6) ? cap : 1),
      orderRefundCapCents: chance(0.95) ? String(cap) : null,
      cancelledAt: chance(0.92) ? null : iso(to),
      captureAnomalies: rarely(0.02) as never,
      refundAnomalies: rarely(0.02) as never,
      reconciliationMismatches: rarely(0.02) as never,
      classificationInputs: chance(0.98) ? Array.from({ length: pick([1, 1, 1, 2, 0]) }, line) : pick([{}, "card"]),
    };
  };
  return { chance, pick, between, policy, sale };
}

const config = configuration();

type Case = Omit<CohortEvaluationInput, "policy" | "priorPolicies" | "observedAt" | "policyIdentity"> &
  Readonly<{ policy: Raw; priorPolicies: { effectiveFrom: string; policy: Raw | null }[] }>;

function evaluated(input: Case) {
  const decode = (raw: Raw) => decodeSellerComplianceCohortPolicyValue(raw as never);
  try {
    const found = evaluateSellerComplianceCohort({
      ...input,
      policy: decode(input.policy),
      priorPolicies: input.priorPolicies.map((segment) => ({
        ...segment,
        policy: segment.policy && decode(segment.policy),
      })),
      observedAt: input.evaluationAt,
      policyIdentity: null,
    });
    const { effectiveAt: _effectiveAt, observedAt: _observedAt, policyIdentity: _policyIdentity, ...rest } = found;
    return rest;
  } catch {
    return "failed" as const;
  }
}

it.skipIf(!config)(
  "evaluates generated sellers natively as the incumbent does",
  async () => {
    if (!config) throw new Error("missing cohort sweep fixture");
    const g = generator(20261224);
    const cases: Case[] = [];
    const expected: ReturnType<typeof evaluated>[] = [];
    for (let seller = 0; seller < 900; seller++) {
      const start = Date.UTC(2023, g.between(0, 23), g.between(1, 28));
      const span = g.pick([40, 90, 200, 500]) * DAY;
      const sales = Array.from({ length: g.between(0, 14) }, (_, i) => {
        // Now and then two sales of one instant, told apart by their ids.
        const id = g.chance(0.1) ? "tie" : String(i).padStart(2, "0");
        return g.sale(id, start, start + span);
      });
      for (const tied of sales.slice(1)) if (g.chance(0.1)) Object.assign(tied, { occurredAt: sales[0]!.occurredAt });
      let policy = g.policy(true);
      let revision = g.chance(0.7) ? start - 400 * DAY : start + g.between(0, 60) * DAY;
      const prior: Case["priorPolicies"] = [];
      let previous: Case["previous"];
      let at = start + g.between(1, 40) * DAY;
      for (let step = 0; step < 5; step++) {
        const input: Case = {
          sales: sales.filter((sale) => Date.parse(sale.occurredAt) <= at) as never,
          policy,
          evaluationAt: iso(at),
          revisionEffectiveAt: iso(revision),
          priorPolicies: [...prior],
          ...(previous ? { previous } : {}),
        };
        const found = evaluated(input);
        cases.push(input);
        expected.push(found);
        if (g.chance(0.06))
          // A record no evaluation left: it may hold no instants, or later ones.
          previous = {
            state: g.pick(["member", "outside"]),
            band: "none",
            entryEffectiveAt: g.chance(0.5) ? null : iso(at - g.between(-5, 90) * DAY),
            exitEffectiveAt: g.chance(0.5) ? null : iso(at - g.between(-5, 90) * DAY),
            transitionEffectiveAt: g.chance(0.5) ? null : iso(at - g.between(-5, 90) * DAY),
          };
        else if (found !== "failed") {
          const moved = [found.entryEffectiveAt, found.bandEffectiveAt, found.exitEffectiveAt];
          const transitions = [previous?.transitionEffectiveAt, ...moved].filter((instant) => instant != null);
          previous = {
            state: found.state,
            band: found.band,
            entryEffectiveAt: found.entryEffectiveAt,
            exitEffectiveAt: found.exitEffectiveAt,
            transitionEffectiveAt: transitions.sort().at(-1) ?? null,
          };
        }
        const next = at + g.between(1, 70) * DAY + g.pick([0, 0, 1, -1]);
        if (g.chance(0.3)) {
          prior.push({ effectiveFrom: iso(revision), policy: g.chance(0.1) ? null : { ...policy } });
          if (g.chance(0.3))
            prior.push({ effectiveFrom: iso(at + 1), policy: g.chance(0.5) ? null : g.policy(g.chance(0.5)) });
          revision = g.between(at + 2, next);
          policy = g.policy(true);
        }
        at = next;
      }
    }
    const found = await run(
      config.binary,
      cases.map((input) => ({ previous: null, ...input })),
      { SystemRoot: process.env.SystemRoot },
      64 << 20,
    );
    if (!Array.isArray(found)) throw new Error("invalid runner receipt");
    expect(found).toHaveLength(cases.length);
    const wrong = cases.flatMap((input, i) =>
      JSON.stringify(sorted(found[i])) === JSON.stringify(sorted(expected[i]))
        ? []
        : [{ i, native: found[i] as unknown, incumbent: expected[i], input }],
    );
    if (wrong.length > 0) console.info(wrong.length + " differ, first: " + JSON.stringify(wrong[0]));
    expect(wrong.map(({ i }) => i)).toEqual([]);
    // What the cases reached, so that a change to the generator cannot empty them.
    const reached = (test: (found: Exclude<ReturnType<typeof evaluated>, "failed">) => boolean) =>
      expected.filter((found) => found !== "failed" && test(found)).length;
    const coverage = {
      cases: cases.length,
      failed: expected.filter((found) => found === "failed").length,
      members: reached((found) => found.state === "member"),
      disclosed: reached((found) => found.band === "disclosure"),
      exits: cases.filter((input, i) => {
        const result = expected[i]!;
        return input.previous?.state === "member" && result !== "failed" && result.state === "outside";
      }).length,
      bands: reached((found) => found.bandEffectiveAt !== null),
      unclassifiable: reached((found) => found.unclassifiableCount > 0),
    };
    console.info("coverage", JSON.stringify(coverage));
    expect(coverage).toEqual(COVERAGE);
  },
  600_000,
);

function sorted(value: unknown) {
  return typeof value === "object" && value !== null
    ? Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))
    : value;
}

it.skipIf(!config)(
  "sweeps seller compliance cohorts natively with the incumbent's cohorts, ledger, failures, checkpoint and handback",
  async () => {
    if (!config) throw new Error("missing cohort sweep fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);
      const onBoth = async (sql: string, values?: readonly unknown[]) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };

      /** The last version of each policy document's stream. */
      let versions = new Map<string, number>();
      let events = 0;
      const policyEvent = async (
        document: string,
        recordedAt: string,
        value: unknown,
        { effectiveUntil = null, effectiveFrom = recordedAt, status = "active", ...rest }: Raw = {},
      ) => {
        const version = (versions.get(document) ?? 0) + 1;
        versions.set(document, version);
        const stream = "platform-policy.document-" + document;
        const payload = { documentId: document, policyKey, value, status, effectiveFrom, effectiveUntil, ...rest };
        await onBoth(
          `WITH stream AS (INSERT INTO event_store_streams (stream_id,current_version,updated_at) VALUES ($1,$2,$3)
              ON CONFLICT (stream_id) DO UPDATE SET current_version=excluded.current_version,updated_at=excluded.updated_at)
            INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
            VALUES ($4,$1,$2,'tnt_policy','platform-policy','platform-policy.document',$5,$6::jsonb,$3,$3,'usr_operator','acc_operator')`,
          [
            stream,
            version,
            recordedAt,
            "evt_policy_" + ++events,
            version === 1 ? "platform-policy.document.created" : "platform-policy.document.revised",
            JSON.stringify(payload),
          ],
        );
      };
      let sequence = 0;
      const record = async (seller: string, sale: Partial<Sale> & Pick<Sale, "paymentId" | "occurredAt">) => {
        const whole = {
          orderId: "ord_1",
          saleState: "captured",
          currencyCode: "USD",
          shippingChargeCents: "0",
          marketplaceSalesFeeCents: "0",
          sellerItemNetCents: "100",
          refundedOrderTotalCents: null,
          orderRefundCapCents: null,
          cancelledAt: null,
          captureAnomalies: [],
          refundAnomalies: [],
          reconciliationMismatches: [],
          classificationInputs: [{ productId: "card" }],
          ...sale,
        };
        await onBoth(
          `INSERT INTO platform_operations_seller_compliance_sales (payment_id,order_id,seller_account_id,sale_state,occurred_at,currency_code,
              shipping_charge_cents,marketplace_sales_fee_cents,seller_item_net_cents,refunded_order_total_cents,order_refund_cap_cents,cancelled_at,
              capture_anomalies,refund_anomalies,reconciliation_mismatches,classification_inputs,change_sequence,recorded_at,changed_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,$5,$5)
            ON CONFLICT (payment_id,order_id) DO UPDATE SET sale_state=excluded.sale_state,refunded_order_total_cents=excluded.refunded_order_total_cents,
              order_refund_cap_cents=excluded.order_refund_cap_cents,cancelled_at=excluded.cancelled_at,classification_inputs=excluded.classification_inputs,
              change_sequence=excluded.change_sequence,revision=platform_operations_seller_compliance_sales.revision+1`,
          [
            whole.paymentId,
            whole.orderId,
            seller,
            whole.saleState,
            whole.occurredAt,
            whole.currencyCode,
            whole.shippingChargeCents,
            whole.marketplaceSalesFeeCents,
            whole.sellerItemNetCents,
            whole.refundedOrderTotalCents,
            whole.orderRefundCapCents,
            whole.cancelledAt,
            JSON.stringify(whole.captureAnomalies),
            JSON.stringify(whole.refundAnomalies),
            JSON.stringify(whole.reconciliationMismatches),
            JSON.stringify(whole.classificationInputs),
            ++sequence,
          ],
        );
      };
      /** Marks a seller's sales as changed, so that the next pass sweeps it. */
      const touch = (...sellers: string[]) =>
        onBoth(
          "UPDATE platform_operations_seller_compliance_sales SET change_sequence=$2::bigint WHERE seller_account_id=ANY($1::text[])",
          [sellers, ++sequence],
        );
      const reset = async () => {
        versions = new Map();
        await onBoth(
          `TRUNCATE event_store_streams,platform_operations_seller_compliance_sales,platform_operations_seller_compliance_cohorts,
              platform_operations_seller_compliance_cohort_transitions,platform_operations_seller_compliance_evaluation_failures,
              platform_operations_seller_compliance_sweep_checkpoints CASCADE`,
        );
        seen = {};
      };
      /** Opens a pass at a fixed instant on both, as one that was cut short would be found. */
      const open = (at: string) =>
        onBoth(
          `INSERT INTO platform_operations_seller_compliance_sweep_checkpoints AS c (trigger,current_snapshot,current_policy_horizon,evaluation_at)
            VALUES ('cohort',(SELECT COALESCE(MAX(change_sequence),0) FROM platform_operations_seller_compliance_sales WHERE recorded_at IS NOT NULL),
              (SELECT COALESCE(MAX(global_position),0) FROM event_store_events),$1)
            ON CONFLICT (trigger) DO UPDATE SET current_snapshot=excluded.current_snapshot,current_policy_horizon=excluded.current_policy_horizon,
              evaluation_at=excluded.evaluation_at,raw_page_cursor=NULL,seller_cursor=NULL WHERE c.current_snapshot IS NULL`,
          [at],
        );

      const ts = async (db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, "job:" + job, "cohort-sweep-incumbent", () => incumbent(db, c).runOnce({} as never))).processed}`;
        } catch (error) {
          console.info("incumbent failed: " + (error instanceof Error ? error.message : "unknown"));
          return "failed";
        }
      };
      async function parity() {
        expect(await written(native)).toEqual(await written(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // How many transitions and failures of each kind were recorded since the last look, and who is a member.
      let seen: Record<string, number> = {};
      const news = async () => {
        const rows = await all(
          native,
          `SELECT kind,count(*)::int AS count FROM platform_operations_seller_compliance_cohort_transitions GROUP BY 1
            UNION ALL SELECT failure_kind,count(*)::int FROM platform_operations_seller_compliance_evaluation_failures GROUP BY 1 ORDER BY 1`,
        );
        const now = Object.fromEntries(rows.map(({ kind, count }) => [String(kind), Number(count)]));
        const fresh = Object.entries(now).filter(([kind, count]) => count !== (seen[kind] ?? 0));
        const said = fresh.map(([kind, count]) => `${kind} ${count - (seen[kind] ?? 0)}`);
        seen = now;
        const [held] = await all(
          native,
          "SELECT count(*)::int AS cohorts,count(*) FILTER (WHERE state='member')::int AS members FROM platform_operations_seller_compliance_cohorts",
        );
        return [...said, `${String(held!.members)} of ${String(held!.cohorts)}`].join(", ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        /** Both runtimes' passes at one instant. */
        const both = async (tag: string, at?: string) => {
          if (at) await open(at);
          await comeDue();
          note(tag, [await probe(), await ts(), await news()].join(" | "));
          await parity();
        };
        /** A pass each runtime opens itself. The incumbent's is given the native one's instant. */
        const fresh = async (tag: string) => {
          await comeDue();
          const receipt = await probe();
          const [row] = await all(
            native,
            "SELECT last_evaluation_at AS at FROM platform_operations_seller_compliance_sweep_checkpoints",
          );
          const tick = row?.at instanceof Date ? { tick: row.at.toISOString() } : {};
          const other = await servicesOf(inc)
            .sellerComplianceCohorts.runTick({ ...tick, limit: 100 })
            .then(
              ({ processed, failed }) => `processed ${processed}, failed ${failed}`,
              (error: unknown) => "failed: " + (error instanceof Error ? error.message : "unknown"),
            );
          note(tag, [receipt, other, await news()].join(" | "));
        };

        // One worker runs the job at a time, at most once in its interval. Without
        // an activated policy nobody is evaluated.
        await record("acc_a", { paymentId: "pay_1", occurredAt: iso(Date.now() - 5 * DAY) });
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await fresh("a-no-policy");
        expect(await written(native)).toEqual(await written(inc));
        note("a-again", await probe());
        await policyEvent("inert", iso(Date.now() - 3 * DAY), { activated: false });
        await fresh("a-inert");
        const active = { effectiveFrom: "2025-01-01T00:00:00.000Z" };
        await policyEvent("inert", iso(Date.now() - 2 * DAY), basePolicy, active);
        await fresh("a-activated");
        await fresh("a-same");
        expect(await written(native)).toEqual(await written(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        // An append that outlasts the head read's five seconds ends the pass with
        // nothing written, and the job runs when it is next due.
        await comeDue();
        const append = await pools.admin.connect();
        try {
          await append.query("BEGIN");
          await append.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [
            EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY,
          ]);
          const startedAt = performance.now();
          note("a-long-append", await probe());
          const ms = performance.now() - startedAt;
          expect(ms).toBeGreaterThan(5_000);
          console.info(`a: an append in progress held the pass for ${Math.round(ms)} ms`);
        } finally {
          await append.query("ROLLBACK");
          append.release();
        }
        expect(await written(native)).toEqual(await written(inc));
        await fresh("a-after-append");
        expect(await written(native)).toEqual(await written(inc));
        console.info("a: schedule and its own instants");

        // The sales are emptied for a rebuild and return. The incumbent keeps the
        // pass it could not start, and refuses every later one.
        await onBoth("CREATE TABLE kept_sales AS SELECT * FROM platform_operations_seller_compliance_sales");
        await onBoth("DELETE FROM platform_operations_seller_compliance_sales");
        await fresh("b-emptied");
        await onBoth("INSERT INTO platform_operations_seller_compliance_sales SELECT * FROM kept_sales");
        await onBoth("DROP TABLE kept_sales");
        await fresh("b-returned");
        await reset();
        console.info("b: a rebuild of the sales");

        // One seller through its first months, by hand.
        await policyEvent("pol", "2025-12-01T00:00:00.000Z", basePolicy, { effectiveFrom: "2025-06-01T00:00:00.000Z" });
        await record("acc_a", { paymentId: "pay_1", occurredAt: "2026-03-10T00:00:00.000Z" });
        await record("acc_a", {
          paymentId: "pay_2",
          occurredAt: "2026-03-12T00:00:00.000Z",
          sellerItemNetCents: "200",
        });
        await record("acc_b", { paymentId: "pay_3", occurredAt: "2026-03-11T00:00:00.000Z" });
        await both("c-entered", "2026-03-13T00:00:00.000Z");
        await both("c-nothing-due", "2026-03-13T01:00:00.000Z");
        await touch("acc_a", "acc_b");
        await both("c-unchanged", "2026-03-13T02:00:00.000Z");
        // The row is lost, and continues from its ledger.
        await onBoth("DELETE FROM platform_operations_seller_compliance_cohorts WHERE seller_account_id='acc_a'");
        await touch("acc_a");
        await both("c-from-ledger", "2026-03-13T03:00:00.000Z");
        // An instant before the one last observed records nothing.
        await touch("acc_a", "acc_b");
        await both("c-earlier", "2026-03-12T12:00:00.000Z");
        await both("c-lowered", "2026-04-11T00:00:00.000Z");
        await both("c-left", "2026-04-20T00:00:00.000Z");
        await record("acc_a", {
          paymentId: "pay_4",
          occurredAt: "2026-05-02T10:00:00.000Z",
          sellerItemNetCents: "400",
        });
        await both("c-returned", "2026-05-03T00:00:00.000Z");
        // A policy that ends covers nobody after it, and its members stay as they were.
        await policyEvent("pol", "2026-05-04T00:00:00.000Z", basePolicy, {
          effectiveUntil: "2026-05-06T00:00:00.000Z",
        });
        await both("c-ends", "2026-05-07T00:00:00.000Z");
        // The interval without one is outside, and ends the membership when the next begins.
        await policyEvent("pol", "2026-05-08T00:00:00.000Z", { ...basePolicy, qualifyingTransactionCount: 5 });
        await both("c-raised", "2026-05-09T00:00:00.000Z");
        await policyEvent("pol", "2026-05-10T00:00:00.000Z", { ...basePolicy, windowMonths: 2, lookbackMonths: 3 });
        await both("c-widened", "2026-05-11T00:00:00.000Z");
        console.info("c: a seller's months");

        // Each failure is the seller's own, and is recorded once for an instant.
        await onBoth(
          "UPDATE platform_operations_seller_compliance_cohorts SET policy_version='{\"eventId\":\"gone\"}' WHERE seller_account_id='acc_a'",
        );
        await touch("acc_a", "acc_b");
        await both("d-missing-prior", "2026-05-12T00:00:00.000Z");
        await touch("acc_a");
        await both("d-missing-again", "2026-05-12T00:00:00.000Z");
        await onBoth("DELETE FROM platform_operations_seller_compliance_cohorts WHERE seller_account_id='acc_a'");
        // Two sales whose total the column cannot hold.
        for (const paymentId of ["pay_5", "pay_6"])
          await record("acc_c", {
            paymentId,
            occurredAt: "2026-05-11T00:00:00.000Z",
            sellerItemNetCents: "9000000000000000000",
          });
        await both("d-overflow", "2026-05-13T00:00:00.000Z");
        // A write that fails leaves neither the cohort nor its transitions.
        await record("acc_d", { paymentId: "pay_7", occurredAt: "2026-05-13T00:00:00.000Z" });
        await record("acc_e", { paymentId: "pay_8", occurredAt: "2026-05-13T00:00:00.000Z" });
        await onBoth(`CREATE FUNCTION refuse_transition() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
          CREATE TRIGGER refuse_transition BEFORE INSERT ON platform_operations_seller_compliance_cohort_transitions
            FOR EACH ROW WHEN (NEW.seller_account_id='acc_d') EXECUTE FUNCTION refuse_transition()`);
        await both("d-refused-write", "2026-05-14T00:00:00.000Z");
        await onBoth(
          "DROP TRIGGER refuse_transition ON platform_operations_seller_compliance_cohort_transitions; DROP FUNCTION refuse_transition()",
        );
        await touch("acc_d", "acc_e");
        await both("d-written", "2026-05-15T00:00:00.000Z");
        // A table that cannot be read fails each seller, before its policy is known.
        await touch("acc_a", "acc_d");
        await open("2026-05-16T00:00:00.000Z");
        await comeDue();
        await onBoth("ALTER TABLE platform_operations_seller_compliance_cohort_transitions RENAME TO gone");
        const unread = [await probe(), await ts()];
        await onBoth("ALTER TABLE gone RENAME TO platform_operations_seller_compliance_cohort_transitions");
        note("d-no-ledger", [...unread, await news()].join(" | "));
        await parity();
        // A policy that does not decode fails everyone, and so does having had one.
        await policyEvent("pol", "2026-05-17T00:00:00.000Z", { activated: true });
        await both("d-undecodable", "2026-05-18T00:00:00.000Z");
        await policyEvent("pol", "2026-05-19T00:00:00.000Z", basePolicy);
        await both("d-undecodable-prior", "2026-05-20T00:00:00.000Z");
        // A history that is not whole starts no pass, whichever policy broke it.
        await policyEvent("other", "2026-05-20T00:00:00.000Z", {}, { policyKey: "Not a key" });
        await touch("acc_a");
        await both("d-malformed", "2026-05-21T00:00:00.000Z");
        await reset();
        console.info("d: failures");

        // Documents tied on both times go to the larger id, and a page serves a
        // hundred sellers. The incumbent takes over in the middle of a sweep and hands back.
        for (const [document, count] of [
          ["b-second", 9],
          ["C-third", 1],
          ["a-first", 9],
        ] as const)
          await policyEvent(document, "2026-01-01T00:00:00.000Z", { ...basePolicy, qualifyingTransactionCount: count });
        for (let i = 0; i < 200; i++)
          await record("acc_" + String(i).padStart(3, "0"), {
            paymentId: "pay_" + i,
            occurredAt: "2026-02-10T00:00:00.000Z",
          });
        await both("e-hundred", "2026-02-11T00:00:00.000Z");
        await comeDue();
        note("e-incumbent", [await ts(native, control), await ts()].join(" | "));
        note("e-native-waits", await probe());
        await parity();
        await both("e-closed");
        note("e-incumbent-waits", await ts(native, control));
        await reset();
        console.info("e: pages, handover and handback");

        // Sellers' generated years.
        const g = generator(9224);
        const sellers = ["acc_1", "acc_2", "acc_3", "acc_4", "acc_5", "ACC_6", "acc-7", "acc_8"];
        let now = Date.UTC(2025, 0, 5);
        await policyEvent("gen", iso(now), g.policy(false));
        const recorded: [string, Sale][] = [];
        for (let step = 0; step < 60; step++) {
          const from = now;
          now += g.between(1, 14) * DAY + g.pick([0, 1, 3_600_000]);
          for (let i = g.between(1, 7); i > 0; i--) {
            // A few are recorded late, and a few occur after the pass.
            const sale = g.sale(
              String(recorded.length).padStart(4, "0"),
              from - (g.chance(0.1) ? 60 * DAY : 0),
              now + DAY / 2,
            );
            recorded.push([g.pick(sellers), sale]);
            await record(...recorded.at(-1)!);
          }
          if (g.chance(0.5)) {
            const [seller, sale] = g.pick(recorded);
            const { refundedOrderTotalCents, orderRefundCapCents, cancelledAt, classificationInputs } = g.sale(
              "x",
              from,
              now,
            );
            await record(seller, {
              ...sale,
              refundedOrderTotalCents,
              orderRefundCapCents,
              cancelledAt,
              classificationInputs,
            });
          }
          if (step === 2 || g.chance(0.2)) {
            const at = g.between(from + 1, now);
            const until = g.chance(0.15) ? { effectiveUntil: iso(at + g.between(5, 60) * DAY) } : {};
            const start = g.chance(0.2) ? { effectiveFrom: iso(at + g.between(1, 20) * DAY) } : {};
            const start2 = until.effectiveUntil ? {} : start;
            await policyEvent("gen", iso(at), g.policy(step === 2 || g.chance(0.9)), { ...start2, ...until });
          }
          await both("f-" + step, iso(now));
        }
        console.info("f: generated years");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the generated sellers reached, so that a change to the generator cannot quietly leave a branch out.
const COVERAGE = {
  bands: 372,
  cases: 4500,
  disclosed: 685,
  exits: 228,
  failed: 62,
  members: 1145,
  unclassifiable: 2463,
};

// What the native job read as due, ran and changed; what the incumbent counted; the transitions and failures
// the native one recorded, and how many of its cohorts are members.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-no-policy=ran 2 2 0 | processed 1, failed 0 | 0 of 0",
  "a-again=not due",
  "a-inert=ran 2 2 0 | processed 1, failed 0 | 0 of 0",
  "a-activated=ran 2 2 1 | processed 1, failed 0 | entered 1, 1 of 1",
  "a-same=ran 1 1 0 | processed 0, failed 0 | 1 of 1",
  "a-long-append=database refused",
  "a-after-append=ran 1 1 0 | processed 0, failed 0 | 1 of 1",
  "b-emptied=item refused | failed: Cohort seller snapshot range is invalid. | 1 of 1",
  "b-returned=ran 1 1 0 | failed: Cohort seller snapshot range is invalid. | 1 of 1",
  "c-entered=ran 3 3 2 | processed 2 | disclosure-band-changed 1, entered 2, 2 of 2",
  "c-nothing-due=ran 1 1 0 | processed 0 | 2 of 2",
  "c-unchanged=ran 3 3 2 | processed 2 | 2 of 2",
  "c-from-ledger=ran 2 2 1 | processed 1 | 2 of 2",
  "c-earlier=ran 3 3 0 | processed 2 | 2 of 2",
  "c-lowered=ran 3 3 2 | processed 2 | disclosure-band-changed 1, 2 of 2",
  "c-left=ran 3 3 2 | processed 2 | exited 2, 0 of 2",
  "c-returned=ran 2 2 1 | processed 1 | disclosure-band-changed 1, entered 1, 1 of 2",
  "c-ends=ran 3 3 0 | processed 2 | 1 of 2",
  "c-raised=ran 3 3 1 | processed 2 | exited 1, 0 of 2",
  "c-widened=ran 3 3 2 | processed 2 | disclosure-band-changed 1, entered 2, 2 of 2",
  "d-missing-prior=ran 3 3 2 | processed 2 | missing-prior-policy 1, 2 of 2",
  "d-missing-again=ran 2 2 0 | processed 1 | 2 of 2",
  "d-overflow=ran 2 2 1 | processed 1 | evaluation 1, 1 of 1",
  "d-refused-write=ran 3 3 2 | processed 2 | entered 1, evaluation 1, 2 of 2",
  "d-written=ran 3 3 1 | processed 2 | entered 1, 3 of 3",
  "d-no-ledger=ran 3 3 2 | processed 2 | evaluation 2, 3 of 3",
  "d-undecodable=ran 6 6 5 | processed 5 | policy-decode 5, 3 of 3",
  "d-undecodable-prior=ran 6 6 5 | processed 5 | policy-decode 5, 3 of 3",
  "d-malformed=item refused | failed | 3 of 3",
  "e-hundred=ran 100 100 100 | processed 100 | entered 100, 100 of 100",
  "e-incumbent=processed 100 | processed 100",
  "e-native-waits=not due",
  "e-closed=ran 1 1 0 | processed 0 | entered 100, 200 of 200",
  "e-incumbent-waits=processed 0",
  "f-0=ran 4 4 0 | processed 3 | 0 of 0",
  "f-1=ran 4 4 0 | processed 3 | 0 of 0",
  "f-2=ran 7 7 6 | processed 6 | disclosure-band-changed 1, entered 6, 6 of 6",
  "f-3=ran 3 3 1 | processed 2 | 6 of 6",
  "f-4=ran 2 2 0 | processed 1 | 6 of 6",
  "f-5=ran 3 3 2 | processed 2 | 6 of 6",
  "f-6=ran 6 6 2 | processed 5 | 6 of 7",
  "f-7=ran 5 5 2 | processed 4 | 6 of 7",
  "f-8=ran 3 3 2 | processed 2 | entered 1, 7 of 7",
  "f-9=ran 8 8 7 | processed 7 | exited 6, 1 of 7",
  "f-10=ran 4 4 0 | processed 3 | 1 of 7",
  "f-11=ran 4 4 3 | processed 3 | 1 of 7",
  "f-12=ran 6 6 4 | processed 5 | 1 of 8",
  "f-13=ran 9 9 7 | processed 8 | exited 1, 0 of 8",
  "f-14=ran 5 5 1 | processed 4 | 0 of 8",
  "f-15=ran 7 7 3 | processed 6 | 0 of 8",
  "f-16=ran 5 5 3 | processed 4 | 0 of 8",
  "f-17=ran 4 4 1 | processed 3 | 0 of 8",
  "f-18=ran 4 4 1 | processed 3 | 0 of 8",
  "f-19=ran 3 3 2 | processed 2 | 0 of 8",
  "f-20=ran 6 6 4 | processed 5 | disclosure-band-changed 1, entered 1, 1 of 8",
  "f-21=ran 9 9 8 | processed 8 | disclosure-band-changed 1, entered 4, 5 of 8",
  "f-22=ran 7 7 5 | processed 6 | 5 of 8",
  "f-23=ran 6 6 5 | processed 5 | 5 of 8",
  "f-24=ran 5 5 4 | processed 4 | entered 1, 6 of 8",
  "f-25=ran 7 7 5 | processed 6 | exited 2, 4 of 8",
  "f-26=ran 4 4 3 | processed 3 | 4 of 8",
  "f-27=ran 5 5 3 | processed 4 | exited 1, 3 of 8",
  "f-28=ran 6 6 5 | processed 5 | entered 1, 4 of 8",
  "f-29=ran 6 6 5 | processed 5 | 4 of 8",
  "f-30=ran 4 4 2 | processed 3 | 4 of 8",
  "f-31=ran 5 5 3 | processed 4 | exited 2, 2 of 8",
  "f-32=ran 9 9 7 | processed 8 | disclosure-band-changed 2, entered 2, exited 2, 2 of 8",
  "f-33=ran 3 3 1 | processed 2 | 2 of 8",
  "f-34=ran 4 4 2 | processed 3 | disclosure-band-changed 1, entered 1, 3 of 8",
  "f-35=ran 4 4 2 | processed 3 | 3 of 8",
  "f-36=ran 5 5 4 | processed 4 | exited 2, 1 of 8",
  "f-37=ran 3 3 2 | processed 2 | disclosure-band-changed 1, entered 1, 2 of 8",
  "f-38=ran 4 4 2 | processed 3 | 2 of 8",
  "f-39=ran 5 5 3 | processed 4 | exited 1, 1 of 8",
  "f-40=ran 3 3 0 | processed 2 | 1 of 8",
  "f-41=ran 9 9 8 | processed 8 | disclosure-band-changed 2, entered 5, 6 of 8",
  "f-42=ran 6 6 5 | processed 5 | 6 of 8",
  "f-43=ran 4 4 3 | processed 3 | 6 of 8",
  "f-44=ran 6 6 4 | processed 5 | entered 1, 7 of 8",
  "f-45=ran 5 5 4 | processed 4 | exited 1, 6 of 8",
  "f-46=ran 6 6 5 | processed 5 | disclosure-band-changed 1, 6 of 8",
  "f-47=ran 9 9 8 | processed 8 | disclosure-band-changed 6, entered 2, 8 of 8",
  "f-48=ran 5 5 3 | processed 4 | 8 of 8",
  "f-49=ran 6 6 4 | processed 5 | 8 of 8",
  "f-50=ran 9 9 8 | processed 8 | 8 of 8",
  "f-51=ran 6 6 5 | processed 5 | 8 of 8",
  "f-52=ran 8 8 7 | processed 7 | 8 of 8",
  "f-53=ran 6 6 5 | processed 5 | 8 of 8",
  "f-54=ran 4 4 3 | processed 3 | 8 of 8",
  "f-55=ran 8 8 7 | processed 7 | 8 of 8",
  "f-56=ran 9 9 8 | processed 8 | disclosure-band-changed 4, 8 of 8",
  "f-57=ran 5 5 4 | processed 4 | 8 of 8",
  "f-58=ran 9 9 8 | processed 8 | exited 1, 7 of 8",
  "f-59=ran 9 9 7 | processed 8 | exited 7, 0 of 8",
];
