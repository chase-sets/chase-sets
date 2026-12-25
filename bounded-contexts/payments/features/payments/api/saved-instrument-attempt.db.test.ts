import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventRecordToStore, EventStoreContext } from "@chase-sets/event-core/storage";
import type { PaymentProcessorGateway } from "@chase-sets/payment-processing";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { module as paymentsModule } from "../../../index";
import { createPaymentsServices } from "../../../support/runtime-support/services";
import {
  completeSavedCheckoutSetupSession,
  recordSavedCheckoutInstrumentAudit,
  recordSavedCheckoutSetupSession,
  upsertSavedCheckoutInstrument,
} from "../read-model/queries";
import {
  SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
  SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED,
  savedCheckoutInstrumentAttemptFingerprint,
} from "./runtime";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for the saved-instrument-attempt DB proof.");

const accountId = "acc_SYNTHETIC_ATTEMPT" as AccountId;
const context: EventStoreContext = {
  tenantId: "tnt_SYNTHETIC_ATTEMPT" as never,
  audit: { performedByUserId: "usr_SYNTHETIC_ATTEMPT" as never, forAccountId: accountId },
};
const base = "https://example.com";
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
// Independently recomputed from the brief, so a drifted stream identity fails here.
const streamIdFor = (attemptId: string, account: string = accountId) =>
  `payments.saved-checkout-instrument-attempt-${sha256(JSON.stringify([account, attemptId]))}`;
let ids = 0;
const freshAttemptId = () => {
  ids += 1;
  return `00000000-0000-4000-8000-${String(ids).padStart(12, "0")}`;
};

type Runtime = "primary" | "replica";
type Statement = Readonly<{ runtime: Runtime; client: number; sql: string; params: readonly unknown[] }>;
const passThrough = (_statement: Statement, run: () => Promise<unknown>) => run();

describe("saved-instrument-attempt (synthetic DB proof)", () => {
  let pools: Readonly<Record<"payments", PgTransactionalPool>>;
  // A second pool on the same database stands in for another replica's runtime.
  let replicaPools: Readonly<Record<"payments", PgTransactionalPool>>;
  let writes: string[] = [];
  let intercept: (statement: Statement, run: () => Promise<unknown>) => Promise<unknown> = passThrough;
  let clients = 0;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl, ["payments"], "saved_instrument_attempt");
    await ensureMultiContextTestDatabases(databaseUrl, urls);
    pools = createMultiContextTestPools(urls);
    replicaPools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    writes = [];
    intercept = passThrough;
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
    if (replicaPools) await closeMultiContextTestPools(replicaPools);
  });

  /**
   * The pool a runtime sees. Every statement, pooled or on a transaction client, passes through
   * `intercept` (which may hold it at a barrier or fail it before or after it runs) and is counted
   * in `writes` when it writes a saved-instrument table.
   */
  function observedPool(pool: PgTransactionalPool, runtime: Runtime): PgTransactionalPool {
    const observe =
      (client: number, query: PgQueryable["query"]) =>
      (sql: string, params: readonly unknown[] = []) =>
        intercept({ runtime, client, sql, params }, async () => {
          const result = await query(sql, params);
          if (/^\s*(INSERT|UPDATE|DELETE|WITH)\b/i.test(sql) && /payments_saved_checkout/.test(sql)) writes.push(sql);
          return result;
        });
    return {
      query: observe(0, pool.query.bind(pool)) as PgQueryable["query"],
      async connect() {
        const client = await pool.connect();
        clients += 1;
        // Names the backend after its runtime, so a pg_stat_activity capture tells the two apart.
        await client.query("SELECT set_config('application_name', $1, false)", [
          `payments-saved-instrument-attempt-${runtime}`,
        ]);
        return {
          query: observe(clients, client.query.bind(client)) as PgQueryable["query"],
          release: (error?: unknown) => client.release(error),
        };
      },
      idleInTransactionSessionTimeoutMillis: pool.idleInTransactionSessionTimeoutMillis,
    };
  }

  function harness(overrides: Partial<PaymentProcessorGateway> = {}, runtime: Runtime = "primary") {
    const calls = { createCustomer: 0, createSetupSession: 0, detach: 0 };
    const eventStore = createPostgresEventStore({ pool: pools.payments });
    const startedExists = async (setupReferenceId: string) =>
      (await eventStore.readAll({ streamPrefixes: ["payments.saved-checkout-instrument-attempt-"], limit: 500 })).some(
        (event) =>
          event.eventType === SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED &&
          (event.payload as { setupReferenceId?: string }).setupReferenceId === setupReferenceId,
      );
    const fake = createFakePaymentProcessorGateway();
    const processorGateway: PaymentProcessorGateway = {
      ...fake,
      async createCustomer(input) {
        calls.createCustomer += 1;
        return fake.createCustomer(input);
      },
      async createSetupSession(input) {
        calls.createSetupSession += 1;
        const setupReferenceId = new URL(input.returnUrl!).searchParams.get("setupReferenceId")!;
        // Send-before-started guard: the attempt's `started` fact must already be durable.
        if (!(await startedExists(setupReferenceId))) throw new Error("SYNTHETIC_SENT_BEFORE_STARTED");
        return {
          processorName: "stripe",
          processorSetupKind: "checkout-setup-session",
          processorSetupReference: `cs_SYNTHETIC_${calls.createSetupSession}`,
          processorClientSecret: null,
          processorRedirectUrl: `https://checkout.stripe.test/SYNTHETIC_${calls.createSetupSession}`,
          processorStatus: "open",
        } as Awaited<ReturnType<PaymentProcessorGateway["createSetupSession"]>>;
      },
      async detachSavedPaymentMethod(providerReference) {
        calls.detach += 1;
        return fake.detachSavedPaymentMethod(providerReference);
      },
      ...overrides,
    };
    const pool = runtime === "primary" ? pools.payments : replicaPools.payments;
    const services = createPaymentsServices(observedPool(pool, runtime), { processorGateway }).payments;
    return {
      calls,
      services,
      eventStore,
      get writes() {
        return writes;
      },
    };
  }

  async function seedInstrument(instrumentId: string, readiness: "ready" | "removed" = "ready", isDefault = false) {
    await upsertSavedCheckoutInstrument(pools.payments, {
      instrumentId,
      accountId,
      paymentMethodCategory: "card",
      provider: "stripe",
      providerCustomerReference: "cus_SYNTHETIC",
      providerReference: `pm_SYNTHETIC_${instrumentId}`,
      displayLabel: "Visa ending in 4242",
      confirmationExperience: "off-session-token",
      readiness,
      isDefault,
      ...(readiness === "removed" ? { removedAt: "2026-10-01T00:00:00.000Z" } : {}),
    });
  }

  async function auditRows(instrumentId: string) {
    return (
      await pools.payments.query<{ action: string }>(
        "SELECT action FROM payments_saved_checkout_instrument_audit WHERE instrument_id = $1",
        [instrumentId],
      )
    ).rows;
  }

  async function streamEvents(eventStore: ReturnType<typeof createPostgresEventStore>, attemptId: string) {
    return eventStore.readStream({ streamId: streamIdFor(attemptId), limit: 500 });
  }

  async function eventTypes(eventStore: ReturnType<typeof createPostgresEventStore>, attemptId: string) {
    return (await streamEvents(eventStore, attemptId)).map((event) => event.eventType);
  }

  async function defaults() {
    return (
      await pools.payments.query<{ instrument_id: string }>(
        "SELECT instrument_id FROM payments_saved_checkout_instruments WHERE account_id = $1 AND is_default",
        [accountId],
      )
    ).rows.map((row) => row.instrument_id);
  }

  async function publications() {
    const eventStore = createPostgresEventStore({ pool: pools.payments });
    return (await eventStore.readStream({ streamId: `payments.checkout-affordances-${accountId}`, limit: 500 })).length;
  }

  /**
   * Both runtimes' backends while a party is parked, read until `settled()` or until one backend
   * waits on another (polling no longer than `bounded`), so the capture shows any wait it causes.
   */
  async function parkedActivity(settled: () => boolean) {
    for (let polls = 1; ; polls += 1) {
      const { rows } = await pools.payments.query<{
        pid: number;
        application_name: string;
        state: string | null;
        wait_event_type: string | null;
        wait_event: string | null;
        backend_xid: string | null;
        blocked_by: number[];
      }>(
        `SELECT pid, application_name, state, wait_event_type, wait_event, backend_xid::text AS backend_xid,
                pg_blocking_pids(pid) AS blocked_by
         FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND application_name IN ('payments-saved-instrument-attempt-primary', 'payments-saved-instrument-attempt-replica')`,
      );
      if (settled() || rows.some((row) => row.blocked_by.length > 0) || polls === 400) return rows;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  const isDefaultWrite = (sql: string) => /SET is_default = instrument_id/.test(sql);
  // The event store's first statement of every append, so it marks which stream a client appends to.
  const streamUpsert = (statement: Statement, streamId: string) =>
    /INSERT INTO event_store_streams/.test(statement.sql) && statement.params[0] === streamId;
  // The runtime's attempt lock only: the event store's shared append lock is taken mid-append, while
  // that append's stream row is still uncommitted, so holding a runtime there blocks the other's append.
  const isAttemptLock = (statement: Statement, attemptId?: string) =>
    /pg_advisory_xact_lock\(hashtextextended/.test(statement.sql) &&
    (attemptId === undefined || statement.params[0] === `payments:${streamIdFor(attemptId)}`);
  const deferred = () => {
    let resolve!: () => void;
    let settled = false;
    const promise = new Promise<void>((done) => {
      resolve = () => {
        settled = true;
        done();
      };
    });
    return {
      promise,
      resolve,
      get settled() {
        return settled;
      },
    };
  };
  // A barrier opens after a bound instead of hanging, so a red head fails on its assertions.
  const bounded = async (promise: Promise<void>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const opened = await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((done) => {
        timer = setTimeout(() => done(false), 20_000);
      }),
    ]);
    clearTimeout(timer);
    return opened;
  };

  async function appendHistory(attemptId: string, events: readonly EventRecordToStore[]) {
    const eventStore = createPostgresEventStore({ pool: pools.payments });
    await eventStore.appendToStream({
      streamId: streamIdFor(attemptId),
      expectedVersion: "no_stream",
      context,
      events,
    });
  }

  const fingerprint = (kind: "setup" | "default" | "remove", instrumentId: string | null) =>
    savedCheckoutInstrumentAttemptFingerprint({
      kind,
      accountId,
      instrumentId,
      uiMode: kind === "setup" ? "hosted" : null,
      returnUrl: kind === "setup" ? `${base}/account/payment-methods` : null,
    });
  const started = (kind: "setup" | "default" | "remove", target: string, payload: Record<string, unknown> = {}) => ({
    eventType: SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED,
    payload: {
      version: 1,
      kind,
      accountId,
      ...(kind === "setup" ? { setupReferenceId: target } : { instrumentId: target }),
      fingerprint: fingerprint(kind, kind === "setup" ? null : target),
      ...payload,
    },
  });
  const setup = (services: ReturnType<typeof harness>["services"], attemptId: string, input: object = {}) =>
    services.createSavedCheckoutSetupSession(
      { accountId, attemptId, returnUrlBase: base, returnUrlPath: "/account/payment-methods", ...input },
      context,
    );

  describe("AC2 setup", () => {
    it("sends zero further setups after the first, also for concurrent exact submits", async () => {
      const { calls, services, eventStore } = harness();
      const attemptId = freshAttemptId();
      const first = await setup(services, attemptId);
      const replay = await setup(services, attemptId);
      expect(replay).toEqual(first);
      expect(calls.createSetupSession).toBe(1);
      expect((await streamEvents(eventStore, attemptId)).map((event) => event.eventType)).toEqual([
        SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED,
        SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
      ]);

      const concurrentId = freshAttemptId();
      const results = await Promise.allSettled([setup(services, concurrentId), setup(services, concurrentId)]);
      expect(calls.createSetupSession).toBe(2);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "attempt_unconfirmed" });
      }
      await expect(setup(services, concurrentId)).resolves.toEqual(
        (fulfilled[0] as PromiseFulfilledResult<unknown>).value,
      );
      expect(calls.createSetupSession).toBe(2);
    });

    it("shares one stream for equivalent return URLs and conflicts before any write on every changed field", async () => {
      const { calls, services, writes } = harness();
      const attemptId = freshAttemptId();
      const input = { returnUrlBase: "HTTPS://Example.COM:443", returnUrlPath: "/a/./b?x=1&y=2#f" };
      const first = await setup(services, attemptId, input);
      await expect(
        setup(services, attemptId, { returnUrlBase: "https://example.com", returnUrlPath: "/a/b?x=1&y=2" }),
      ).resolves.toEqual(first);
      expect(calls.createSetupSession).toBe(1);
      const writesAfterFirst = writes.length;

      for (const changed of [
        { returnUrlPath: "/A/b?x=1&y=2" },
        { returnUrlPath: "/a/b/?x=1&y=2" },
        { returnUrlPath: "/a/b?y=2&x=1" },
        { agentGrantId: "lpa_SYNTHETIC_OTHER" },
        { uiMode: "embedded" as const },
      ]) {
        await expect(setup(services, attemptId, { ...input, ...changed })).rejects.toMatchObject({
          code: "attempt_conflict",
        });
      }
      expect(calls).toMatchObject({ createCustomer: 1, createSetupSession: 1 });
      expect(writes.length).toBe(writesAfterFirst);
    });

    it("refuses an unparseable or origin-leaving return URL and a non-canonical id before started", async () => {
      const { calls, services, eventStore } = harness();
      const attemptId = freshAttemptId();
      for (const input of [
        { returnUrlBase: "" },
        { returnUrlPath: "@evil.test/x" },
        { returnUrlPath: "//evil.test/x" },
      ]) {
        await expect(setup(services, attemptId, input)).rejects.toMatchObject({ code: "validation_failed" });
      }
      for (const nonCanonical of [
        "SYNTHETIC-NOT-A-UUID",
        "00000000-0000-1000-8000-000000000000",
        attemptId.replace("4000", "4ABC"),
      ]) {
        await expect(setup(services, nonCanonical)).rejects.toMatchObject({ code: "validation_failed" });
      }
      expect(await streamEvents(eventStore, attemptId)).toEqual([]);
      expect(calls).toMatchObject({ createCustomer: 0, createSetupSession: 0 });
    });
  });

  describe("AC3 Decision 2 cells", () => {
    it("setup: completed replays the first receipt; started-only returns a stored session or stays unconfirmed", async () => {
      const { calls, services, eventStore, writes } = harness();
      const attemptId = freshAttemptId();
      const first = await setup(services, attemptId);
      const writesAfterFirst = writes.length;
      await expect(setup(services, attemptId)).resolves.toEqual(first);
      expect(writes.length).toBe(writesAfterFirst);

      const orphan = freshAttemptId();
      await appendHistory(orphan, [started("setup", "scs_SYNTHETIC_ORPHAN")]);
      await expect(setup(services, orphan)).rejects.toMatchObject({ code: "attempt_unconfirmed" });
      await expect(setup(services, orphan)).rejects.toMatchObject({ code: "attempt_unconfirmed" });
      expect(await streamEvents(eventStore, orphan)).toHaveLength(1);

      const crashed = freshAttemptId();
      await appendHistory(crashed, [started("setup", first.setup_reference_id)]);
      await expect(setup(services, crashed)).resolves.toMatchObject({ setup_reference_id: first.setup_reference_id });
      expect((await streamEvents(eventStore, crashed)).map((event) => event.eventType)).toEqual([
        SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED,
        SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
      ]);
      expect(calls).toMatchObject({ createCustomer: 1, createSetupSession: 1 });
    });

    it("default: completed is zero writes and audit; started-only applies one write and one audit row", async () => {
      const { services, eventStore, writes } = harness();
      await seedInstrument("sci_SYNTHETIC_A", "ready", true);
      await seedInstrument("sci_SYNTHETIC_B");
      const attemptId = freshAttemptId();
      const command = { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId };
      await expect(services.setSavedCheckoutInstrumentDefault(command, context)).resolves.toMatchObject({
        is_default: true,
      });
      const writesAfterFirst = writes.length;
      await services.setSavedCheckoutInstrumentDefault(command, context);
      expect(writes.length).toBe(writesAfterFirst);
      expect(await auditRows("sci_SYNTHETIC_B")).toEqual([{ action: "set-default" }]);

      const resumed = freshAttemptId();
      await appendHistory(resumed, [started("default", "sci_SYNTHETIC_A")]);
      const before = writes.length;
      await expect(
        services.setSavedCheckoutInstrumentDefault(
          { accountId, instrumentId: "sci_SYNTHETIC_A", attemptId: resumed },
          context,
        ),
      ).resolves.toMatchObject({ is_default: true });
      expect(writes.slice(before).filter((sql) => /SET is_default = instrument_id/.test(sql))).toHaveLength(1);
      expect(await auditRows("sci_SYNTHETIC_A")).toEqual([{ action: "set-default" }]);
      expect(await streamEvents(eventStore, resumed)).toHaveLength(2);
    });

    it("remove: a locally removed instrument, fresh or replayed, completes with zero detach and zero audit", async () => {
      const { calls, services, eventStore, writes } = harness();
      await seedInstrument("sci_SYNTHETIC_GONE", "removed");
      const fresh = freshAttemptId();
      const before = writes.length;
      await expect(
        services.removeSavedCheckoutInstrument(
          { accountId, instrumentId: "sci_SYNTHETIC_GONE", attemptId: fresh },
          context,
        ),
      ).resolves.toMatchObject({ readiness: "removed" });
      await services.removeSavedCheckoutInstrument(
        { accountId, instrumentId: "sci_SYNTHETIC_GONE", attemptId: fresh },
        context,
      );
      const resumed = freshAttemptId();
      await appendHistory(resumed, [started("remove", "sci_SYNTHETIC_GONE")]);
      await services.removeSavedCheckoutInstrument(
        { accountId, instrumentId: "sci_SYNTHETIC_GONE", attemptId: resumed },
        context,
      );
      expect(calls.detach).toBe(0);
      expect(writes.length).toBe(before);
      expect(await auditRows("sci_SYNTHETIC_GONE")).toEqual([]);
      expect(await streamEvents(eventStore, fresh)).toHaveLength(2);
      expect(await streamEvents(eventStore, resumed)).toHaveLength(2);
    });

    it("remove: a lost detach replays with zero detach and stays unconfirmed; a first remove detaches once", async () => {
      let lose = true;
      const { calls, services, eventStore } = harness({
        async detachSavedPaymentMethod() {
          calls.detach += 1;
          if (lose) throw new Error("SYNTHETIC_PRIVATE_TRANSPORT_ERROR");
          return createFakePaymentProcessorGateway().detachSavedPaymentMethod("pm_SYNTHETIC");
        },
      });
      await seedInstrument("sci_SYNTHETIC_LOST");
      const attemptId = freshAttemptId();
      const command = { accountId, instrumentId: "sci_SYNTHETIC_LOST", attemptId };
      const failure = await services.removeSavedCheckoutInstrument(command, context).catch((error: Error) => error);
      expect(failure).toMatchObject({ code: "attempt_unconfirmed" });
      expect(String((failure as Error).message)).not.toContain("SYNTHETIC_PRIVATE_TRANSPORT_ERROR");
      lose = false;
      await expect(services.removeSavedCheckoutInstrument(command, context)).rejects.toMatchObject({
        code: "attempt_unconfirmed",
      });
      expect(calls.detach).toBe(1);
      expect(await streamEvents(eventStore, attemptId)).toHaveLength(1);
      expect(await auditRows("sci_SYNTHETIC_LOST")).toEqual([]);

      await seedInstrument("sci_SYNTHETIC_ONCE");
      const once = { accountId, instrumentId: "sci_SYNTHETIC_ONCE", attemptId: freshAttemptId() };
      await expect(services.removeSavedCheckoutInstrument(once, context)).resolves.toMatchObject({
        readiness: "removed",
      });
      await expect(services.removeSavedCheckoutInstrument(once, context)).resolves.toMatchObject({
        readiness: "removed",
      });
      expect(calls.detach).toBe(2);
      expect(await auditRows("sci_SYNTHETIC_ONCE")).toEqual([{ action: "removed" }]);
    });

    it("conflicts a reused id on another target, kind or actor before any write, with no receipt", async () => {
      const { calls, services, writes } = harness();
      await seedInstrument("sci_SYNTHETIC_A", "ready", true);
      await seedInstrument("sci_SYNTHETIC_B");
      const attemptId = freshAttemptId();
      await services.setSavedCheckoutInstrumentDefault(
        { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId },
        context,
      );
      const before = writes.length;
      for (const attempt of [
        () =>
          services.setSavedCheckoutInstrumentDefault(
            { accountId, instrumentId: "sci_SYNTHETIC_A", attemptId },
            context,
          ),
        () =>
          services.removeSavedCheckoutInstrument({ accountId, instrumentId: "sci_SYNTHETIC_B", attemptId }, context),
        () =>
          services.setSavedCheckoutInstrumentDefault(
            { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId, agentGrantId: "lpa_SYNTHETIC" },
            context,
          ),
        () => setup(services, attemptId),
      ]) {
        await expect(attempt()).rejects.toMatchObject({ code: "attempt_conflict" });
      }
      expect(writes.length).toBe(before);
      expect(calls).toMatchObject({ createCustomer: 0, createSetupSession: 0, detach: 0 });
    });
  });

  describe("AC5 history matrix", () => {
    type Kind = "setup" | "default" | "remove";
    // A receipt that is valid for its kind, so each poisoned history below has exactly one defect.
    const receipt = (kind: Kind, target: string, attemptId: string): EventRecordToStore => ({
      eventType: SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
      payload:
        kind === "setup"
          ? { version: 1, kind, setupReferenceId: target }
          : {
              version: 1,
              kind,
              instrumentId: target,
              auditId:
                kind === "remove"
                  ? null
                  : `audit_${kind}_${sha256(JSON.stringify([streamIdFor(attemptId), fingerprint(kind, target)]))}`,
            },
    });
    const poisoned: readonly (readonly [
      string,
      (target: string, kind: Kind, attemptId: string) => EventRecordToStore[],
    ])[] = [
      ["poisoned extra field", (target, kind) => [started(kind, target, { extra: "SYNTHETIC" })]],
      ["foreign account", (target, kind) => [started(kind, target, { accountId: "acc_SYNTHETIC_FOREIGN" })]],
      [
        "wrong kind",
        (target, kind) => [
          started(kind === "setup" ? "default" : "setup", target, {
            fingerprint: fingerprint(kind, kind === "setup" ? null : target),
          }),
        ],
      ],
      [
        "unknown event type",
        (target, kind) => [
          { ...started(kind, target), eventType: "payments.saved-checkout-instrument-attempt.unknown.v1" },
        ],
      ],
      ["out of order", (target, kind, attemptId) => [receipt(kind, target, attemptId), started(kind, target)]],
      [
        "over 10 events",
        (target, kind, attemptId) => [
          started(kind, target),
          ...Array.from({ length: 10 }, () => receipt(kind, target, attemptId)),
        ],
      ],
      [
        "duplicate completion",
        (target, kind, attemptId) => [
          started(kind, target),
          receipt(kind, target, attemptId),
          receipt(kind, target, attemptId),
        ],
      ],
    ];

    async function seedTargets() {
      await seedInstrument("sci_SYNTHETIC_TARGET");
      await recordSavedCheckoutSetupSession(pools.payments, {
        setupReferenceId: "scs_SYNTHETIC_TARGET",
        accountId,
        provider: "stripe",
        providerCustomerReference: "cus_SYNTHETIC",
        processorSetupReference: "cs_SYNTHETIC_TARGET",
        processorStatus: "open",
        consentId: "consent_SYNTHETIC",
        consentText: "Synthetic consent",
      });
      writes.length = 0;
    }
    const replayFor = (services: ReturnType<typeof harness>["services"], kind: Kind, attemptId: string) => {
      const target = kind === "setup" ? "scs_SYNTHETIC_TARGET" : "sci_SYNTHETIC_TARGET";
      return () =>
        kind === "setup"
          ? setup(services, attemptId)
          : kind === "default"
            ? services.setSavedCheckoutInstrumentDefault({ accountId, instrumentId: target, attemptId }, context)
            : services.removeSavedCheckoutInstrument({ accountId, instrumentId: target, attemptId }, context);
    };

    it.each(["setup", "default", "remove"] as const)(
      "control: the unpoisoned started+completed history for %s replays its receipt",
      async (kind) => {
        const { calls, services, writes } = harness();
        await seedTargets();
        const attemptId = freshAttemptId();
        const target = kind === "setup" ? "scs_SYNTHETIC_TARGET" : "sci_SYNTHETIC_TARGET";
        await appendHistory(attemptId, [started(kind, target), receipt(kind, target, attemptId)]);
        await expect(replayFor(services, kind, attemptId)()).resolves.toBeTruthy();
        expect(calls).toMatchObject({ createCustomer: 0, createSetupSession: 0, detach: 0 });
        expect(writes).toEqual([]);
      },
    );

    it.each(
      poisoned.flatMap(([label, history]) =>
        (["setup", "default", "remove"] as const).map((kind) => [label, kind, history] as const),
      ),
    )(
      "%s history for %s fails closed as attempt_unconfirmed with zero processor calls and writes",
      async (_label, kind, history) => {
        const { calls, services, eventStore, writes } = harness();
        await seedTargets();
        const attemptId = freshAttemptId();
        const target = kind === "setup" ? "scs_SYNTHETIC_TARGET" : "sci_SYNTHETIC_TARGET";
        await appendHistory(attemptId, history(target, kind, attemptId));
        const retained = await streamEvents(eventStore, attemptId);
        const replay = replayFor(services, kind, attemptId);
        await expect(replay()).rejects.toMatchObject({ code: "attempt_unconfirmed" });
        await expect(replay()).rejects.toMatchObject({ code: "attempt_unconfirmed" });
        expect(calls).toMatchObject({ createCustomer: 0, createSetupSession: 0, detach: 0 });
        expect(writes).toEqual([]);
        expect(await streamEvents(eventStore, attemptId)).toEqual(retained);
      },
    );

    it.each(
      (["default", "remove"] as const).flatMap((kind) =>
        (["started-only", "started+completed"] as const).map((shape) => [kind, shape] as const),
      ),
    )(
      "a %s history (%s) whose retained target is not the request's fails closed, first and day after",
      async (kind, shape) => {
        const { calls, services, eventStore } = harness();
        await seedTargets();
        await seedInstrument("sci_SYNTHETIC_FOREIGN");
        const attemptId = freshAttemptId();
        // The request's own fingerprint over another retained instrument; the receipt matches its
        // `started`, so only the target binding can refuse it.
        const requestFingerprint = fingerprint(kind, "sci_SYNTHETIC_TARGET");
        const history: EventRecordToStore[] = [
          started(kind, "sci_SYNTHETIC_FOREIGN", { fingerprint: requestFingerprint }),
          {
            eventType: SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
            payload: {
              version: 1,
              kind,
              instrumentId: "sci_SYNTHETIC_FOREIGN",
              auditId: `audit_${kind}_${sha256(JSON.stringify([streamIdFor(attemptId), requestFingerprint]))}`,
            },
          },
        ];
        await appendHistory(attemptId, shape === "started-only" ? history.slice(0, 1) : history);
        const retained = await streamEvents(eventStore, attemptId);
        const replay = replayFor(services, kind, attemptId);
        for (let day = 0; day < 2; day += 1) {
          await expect(replay()).rejects.toMatchObject({ code: "attempt_unconfirmed" });
        }
        expect(calls).toMatchObject({ createCustomer: 0, createSetupSession: 0, detach: 0 });
        expect(writes).toEqual([]);
        expect(await defaults()).toEqual([]);
        expect(await streamEvents(eventStore, attemptId)).toEqual(retained);
      },
    );

    it("day-after replay from every retained state appends nothing and calls nothing", async () => {
      const { calls, services, eventStore, writes } = harness({
        async detachSavedPaymentMethod() {
          calls.detach += 1;
          throw new Error("SYNTHETIC_LOST");
        },
      });
      await seedInstrument("sci_SYNTHETIC_A", "ready", true);
      await seedInstrument("sci_SYNTHETIC_B");
      await seedInstrument("sci_SYNTHETIC_GONE", "removed");
      const setupId = freshAttemptId();
      const defaultId = freshAttemptId();
      const removedId = freshAttemptId();
      const lostId = freshAttemptId();
      const orphanId = freshAttemptId();
      const commands = [
        () => setup(services, setupId),
        () =>
          services.setSavedCheckoutInstrumentDefault(
            { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId: defaultId },
            context,
          ),
        () =>
          services.removeSavedCheckoutInstrument(
            { accountId, instrumentId: "sci_SYNTHETIC_GONE", attemptId: removedId },
            context,
          ),
        () =>
          services.removeSavedCheckoutInstrument(
            { accountId, instrumentId: "sci_SYNTHETIC_A", attemptId: lostId },
            context,
          ),
        () => setup(services, orphanId),
      ];
      await appendHistory(orphanId, [started("setup", "scs_SYNTHETIC_ORPHAN")]);
      for (const command of commands) await command().catch(() => undefined);
      const retained = await Promise.all(
        [setupId, defaultId, removedId, lostId, orphanId].map((attemptId) => streamEvents(eventStore, attemptId)),
      );
      expect(retained.map((events) => events.length)).toEqual([2, 2, 2, 1, 1]);
      const callsBefore = { ...calls };
      const writesBefore = writes.length;
      for (let day = 0; day < 2; day += 1) {
        for (const command of commands) await command().catch(() => undefined);
      }
      expect(calls).toEqual(callsBefore);
      expect(writes.length).toBe(writesBefore);
      expect(
        await Promise.all(
          [setupId, defaultId, removedId, lostId, orphanId].map((attemptId) => streamEvents(eventStore, attemptId)),
        ),
      ).toEqual(retained);
    });
  });

  describe("F1 default effect under the attempt lock", () => {
    beforeEach(async () => {
      await seedInstrument("sci_SYNTHETIC_A", "ready", true);
      await seedInstrument("sci_SYNTHETIC_B");
    });

    it("applies an exact default racing on two runtimes once: one update, audit row and publication", async () => {
      const primary = harness();
      const replica = harness({}, "replica");
      const command = { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId: freshAttemptId() };
      // The first runtime to reach its default update holds there until the other is admitted (it
      // asks for the attempt lock, or reaches its own update), so both copies are in flight at once.
      const admitted = { primary: deferred(), replica: deferred() };
      const opened: boolean[] = [];
      intercept = async (statement, run) => {
        if (isAttemptLock(statement) || isDefaultWrite(statement.sql)) admitted[statement.runtime].resolve();
        if (isDefaultWrite(statement.sql)) {
          opened.push(await bounded(admitted[statement.runtime === "primary" ? "replica" : "primary"].promise));
        }
        return run();
      };

      const results = await Promise.all([
        primary.services.setSavedCheckoutInstrumentDefault(command, context),
        replica.services.setSavedCheckoutInstrumentDefault(command, context),
      ]);

      expect(results).toEqual([
        expect.objectContaining({ instrument_id: "sci_SYNTHETIC_B", is_default: true }),
        expect.objectContaining({ instrument_id: "sci_SYNTHETIC_B", is_default: true }),
      ]);
      expect(opened).toEqual([true]);
      expect(writes.filter(isDefaultWrite)).toHaveLength(1);
      expect(await auditRows("sci_SYNTHETIC_B")).toEqual([{ action: "set-default" }]);
      expect(await publications()).toBe(1);
      expect(await defaults()).toEqual(["sci_SYNTHETIC_B"]);
      expect(await eventTypes(primary.eventStore, command.attemptId)).toEqual([
        SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED,
        SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
      ]);
    });

    it("detects a forced late second read without accepting the old race outcome", async () => {
      const primary = harness();
      const replica = harness({}, "replica");
      const command = { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId: freshAttemptId() };
      const streamId = streamIdFor(command.attemptId);
      const firstStartedCommit = deferred();
      const replicaLockObserved = deferred();
      const releaseReplicaLock = deferred();
      const appended: Runtime[] = [];
      const trace: Array<{ event: string; runtime?: Runtime; detail?: unknown }> = [];
      const readAbsent: Record<Runtime, boolean> = { primary: false, replica: false };
      let lateSecondRead = false;
      let firstStarted: Runtime | undefined;
      let readReleased = false;
      let primaryEffectClient: number | undefined;
      let primaryAttemptLockAcquired = false;
      let primaryEffectFinished = false;
      let replicaLockHeld = false;
      const opened: Partial<Record<"read" | "default" | "replicaLock" | "copies" | "cleanup", boolean>> = {};

      intercept = async (statement, run) => {
        const readsAttemptStream =
          /^\s*SELECT\b/i.test(statement.sql) &&
          /\bFROM\s+event_store_events\b/i.test(statement.sql) &&
          statement.params[0] === streamId;
        if (readsAttemptStream) {
          if (statement.runtime === "replica" && !readReleased) {
            readReleased = true;
            opened.read = await bounded(firstStartedCommit.promise);
            trace.push({ event: "replicaReadReleased", runtime: "replica" });
          }
          const result = await run();
          const rows = (result as { rows?: readonly unknown[] }).rows;
          if (!readAbsent[statement.runtime] && rows?.length === 0) {
            readAbsent[statement.runtime] = true;
            trace.push({ event: "readAbsent", runtime: statement.runtime });
          }
          return result;
        }
        if (statement.sql === "COMMIT" && firstStarted === undefined) {
          const result = await run();
          firstStarted = statement.runtime;
          const other: Runtime = statement.runtime === "primary" ? "replica" : "primary";
          lateSecondRead = !readAbsent[other];
          trace.push({ event: "firstStartedCommit", runtime: statement.runtime });
          firstStartedCommit.resolve();
          return result;
        }
        if (isAttemptLock(statement, command.attemptId)) {
          if (statement.runtime === "primary") {
            primaryEffectClient = statement.client;
            trace.push({ event: "primaryAttemptLockObserved", runtime: "primary" });
            const result = await run();
            primaryAttemptLockAcquired = true;
            trace.push({ event: "primaryAttemptLockAcquired", runtime: "primary" });
            return result;
          }
          replicaLockHeld = true;
          trace.push({ event: "replicaAttemptLockObserved", runtime: "replica" });
          replicaLockObserved.resolve();
          opened.replicaLock = await bounded(releaseReplicaLock.promise);
          trace.push({ event: "replicaAttemptLockRun", runtime: "replica" });
        }
        if (streamUpsert(statement, streamId) && !appended.includes(statement.runtime)) {
          appended.push(statement.runtime);
          trace.push({ event: "appended", runtime: statement.runtime });
        }
        if (statement.runtime === "primary" && isDefaultWrite(statement.sql)) {
          opened.default = await bounded(replicaLockObserved.promise);
          trace.push({ event: "primaryDefaultWriteRun", runtime: "primary" });
        }
        if (statement.runtime === "primary" && statement.client === primaryEffectClient && statement.sql === "COMMIT") {
          const result = await run();
          primaryEffectFinished = true;
          trace.push({ event: "primaryEffectFinished", runtime: "primary" });
          releaseReplicaLock.resolve();
          return result;
        }
        return run();
      };

      const first = primary.services.setSavedCheckoutInstrumentDefault(command, context);
      const duplicate = replica.services.setSavedCheckoutInstrumentDefault(command, context);
      const copiesSettled = Promise.allSettled([first, duplicate]);
      onTestFinished(async () => {
        firstStartedCommit.resolve();
        replicaLockObserved.resolve();
        releaseReplicaLock.resolve();
        opened.cleanup = await bounded(copiesSettled.then(() => {}));
        trace.push({ event: "cleanup", detail: opened.cleanup });
        console.info(
          "saved-instrument-race-control",
          JSON.stringify({
            trace,
            opened,
            appended,
            assertions: {
              readAbsent,
              firstStarted,
              lateSecondRead,
              primaryAttemptLockAcquired,
              primaryEffectFinished,
              replicaLockHeld,
            },
            bounds: opened,
          }),
        );
        expect(opened.cleanup).toBe(true);
      });

      opened.copies = await bounded(copiesSettled.then(() => {}));
      expect(opened).toEqual({ read: true, default: true, replicaLock: true, copies: true });
      expect(firstStarted).toBeDefined();
      expect(lateSecondRead).toBe(true);
      const other: Runtime = firstStarted === "primary" ? "replica" : "primary";
      expect(readAbsent[other]).toBe(false);
      expect(primaryAttemptLockAcquired).toBe(true);
      expect(primaryEffectFinished).toBe(true);
      expect(replicaLockHeld).toBe(true);
      const events = trace.map(({ event }) => event);
      expect(events.indexOf("replicaAttemptLockObserved")).toBeLessThan(events.indexOf("primaryDefaultWriteRun"));
      expect(events.indexOf("primaryEffectFinished")).toBeLessThan(events.indexOf("replicaAttemptLockRun"));
      expect(appended).toHaveLength(1);
      await expect(first).resolves.toMatchObject({ instrument_id: "sci_SYNTHETIC_B", is_default: true });
      await expect(duplicate).resolves.toMatchObject({ instrument_id: "sci_SYNTHETIC_B", is_default: true });
      expect(writes.filter(isDefaultWrite)).toHaveLength(1);
      expect(await auditRows("sci_SYNTHETIC_B")).toEqual([{ action: "set-default" }]);
      expect(await publications()).toBe(1);
      expect(await defaults()).toEqual(["sci_SYNTHETIC_B"]);
      const attemptEventTypes = await eventTypes(primary.eventStore, command.attemptId);
      expect(attemptEventTypes).toEqual([
        SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED,
        SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
      ]);
      trace.push({
        event: "assertions",
        detail: { attemptEventTypes, defaultWrites: 1, auditRows: 1, publications: 1 },
      });
    });

    it.each<Runtime>(["replica", "primary"])(
      "never lets a delayed exact duplicate overwrite a later completed distinct default when the %s appends started first",
      async (firstAppender) => {
        const primary = harness();
        const replica = harness({}, "replica");
        const command = { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId: freshAttemptId() };
        const streamId = streamIdFor(command.attemptId);
        const firstAppended = deferred();
        const secondAppended = deferred();
        const reachedUpsert = { primary: deferred(), replica: deferred() };
        const duplicateAdmitted = deferred();
        const releaseDuplicate = deferred();
        const appended: Runtime[] = [];
        const trace: Array<{ event: string; runtime?: Runtime; detail?: unknown }> = [];
        const readAbsent: Record<Runtime, boolean> = { primary: false, replica: false };
        const startedAppendClients = new Set<string>();
        const startedCommitRuntimes = new Set<Runtime>();
        let firstStartedCommit: Runtime | undefined;
        let lateSecondRead = false;
        const opened: Partial<Record<"order" | "rendezvous" | "admitted" | "first" | "duplicate", boolean>> = {};
        let firstHeld = false;
        let duplicateHeld = false;
        // The copies' `started` appends reach `event_store_streams` in the forced order: the second
        // waits before its upsert, holding nothing, until the first's upsert has run. The first
        // appender waits for that second upsert to be reached before either append can commit, so
        // both attempt-history reads observe absence. The duplicate (replica) is then held at its
        // attempt lock until its first copy and a later distinct default have both completed.
        intercept = async (statement, run) => {
          const clientKey = `${statement.runtime}:${statement.client}`;
          const readsAttemptStream =
            /^\s*SELECT\b/i.test(statement.sql) &&
            /\bFROM\s+event_store_events\b/i.test(statement.sql) &&
            statement.params[0] === streamId;
          if (readsAttemptStream) {
            const result = await run();
            const rows = (result as { rows?: readonly unknown[] }).rows;
            if (!readAbsent[statement.runtime] && rows?.length === 0) {
              readAbsent[statement.runtime] = true;
              trace.push({ event: "readAbsent", runtime: statement.runtime });
            }
            return result;
          }
          if (
            statement.sql === "COMMIT" &&
            startedAppendClients.has(clientKey) &&
            !startedCommitRuntimes.has(statement.runtime)
          ) {
            const result = await run();
            startedCommitRuntimes.add(statement.runtime);
            if (firstStartedCommit === undefined) {
              firstStartedCommit = statement.runtime;
              const other: Runtime = statement.runtime === "primary" ? "replica" : "primary";
              if (!readAbsent[other]) lateSecondRead = true;
              trace.push({ event: "firstStartedCommit", runtime: statement.runtime });
            } else {
              trace.push({ event: "startedCommit", runtime: statement.runtime });
            }
            return result;
          }
          if (streamUpsert(statement, streamId) && !appended.includes(statement.runtime)) {
            startedAppendClients.add(clientKey);
            trace.push({ event: "reachedUpsert", runtime: statement.runtime });
            reachedUpsert[statement.runtime].resolve();
            if (statement.runtime === firstAppender) {
              const other: Runtime = firstAppender === "primary" ? "replica" : "primary";
              opened.rendezvous = await bounded(reachedUpsert[other].promise);
            } else {
              opened.order = await bounded(firstAppended.promise);
            }
            appended.push(statement.runtime);
            const result = await run();
            (statement.runtime === firstAppender ? firstAppended : secondAppended).resolve();
            return result;
          }
          if (
            statement.runtime === "replica" &&
            (isAttemptLock(statement) || isDefaultWrite(statement.sql)) &&
            !duplicateHeld
          ) {
            duplicateHeld = true;
            duplicateAdmitted.resolve();
            opened.duplicate = await bounded(releaseDuplicate.promise);
            return run();
          }
          if (statement.runtime === "primary" && isDefaultWrite(statement.sql) && !firstHeld) {
            firstHeld = true;
            opened.first = await bounded(duplicateAdmitted.promise);
          }
          return run();
        };

        const first = primary.services.setSavedCheckoutInstrumentDefault(command, context);
        const duplicate = replica.services.setSavedCheckoutInstrumentDefault(command, context);
        // Every barrier opens even when the test fails or times out, so both copies settle before the
        // next test resets the schema or the pools close.
        const copiesSettled = Promise.allSettled([first, duplicate]);
        onTestFinished(async () => {
          for (const barrier of [
            reachedUpsert.primary,
            reachedUpsert.replica,
            firstAppended,
            duplicateAdmitted,
            releaseDuplicate,
          ]) {
            barrier.resolve();
          }
          await copiesSettled;
        });
        onTestFinished(async () => {
          await copiesSettled;
          console.info(
            "saved-instrument-race-finished",
            JSON.stringify({
              firstAppender,
              trace,
              opened,
              appended,
              assertions: { readAbsent, firstStartedCommit, lateSecondRead },
              bounds: { rendezvous: opened.rendezvous === true, cleanup: true },
            }),
          );
        });
        let parked: Awaited<ReturnType<typeof parkedActivity>>;
        try {
          opened.admitted = await bounded(duplicateAdmitted.promise);
          // The parked duplicate holds no transaction ID, so neither copy waits on it.
          parked = await parkedActivity(() => secondAppended.settled);
          expect(parked).toContainEqual(
            expect.objectContaining({
              application_name: "payments-saved-instrument-attempt-replica",
              state: "idle in transaction",
              backend_xid: null,
            }),
          );
          expect(parked.filter((backend) => backend.blocked_by.length > 0)).toEqual([]);
          await expect(first).resolves.toMatchObject({ instrument_id: "sci_SYNTHETIC_B", is_default: true });
          await primary.services.setSavedCheckoutInstrumentDefault(
            { accountId, instrumentId: "sci_SYNTHETIC_A", attemptId: freshAttemptId() },
            context,
          );
          expect(await defaults()).toEqual(["sci_SYNTHETIC_A"]);
        } finally {
          releaseDuplicate.resolve();
        }

        await copiesSettled;
        expect(await eventTypes(primary.eventStore, command.attemptId)).toEqual([
          SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED,
          SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
        ]);
        if (appended.length !== 2) lateSecondRead = true;
        expect(readAbsent).toEqual({ primary: true, replica: true });
        expect(firstStartedCommit).toBeDefined();
        expect(lateSecondRead).toBe(false);
        await expect(duplicate).resolves.toMatchObject({ instrument_id: "sci_SYNTHETIC_B", is_default: false });
        expect(await defaults()).toEqual(["sci_SYNTHETIC_A"]);
        expect(writes.filter(isDefaultWrite)).toHaveLength(2);
        expect(await auditRows("sci_SYNTHETIC_B")).toEqual([{ action: "set-default" }]);
        expect(await auditRows("sci_SYNTHETIC_A")).toEqual([{ action: "set-default" }]);
        expect(await publications()).toBe(2);
        expect(appended).toEqual(firstAppender === "replica" ? ["replica", "primary"] : ["primary", "replica"]);
        expect(opened).toEqual({ order: true, rendezvous: true, admitted: true, first: true, duplicate: true });
        const parkedReplica = parked.find(
          (backend) => backend.application_name === "payments-saved-instrument-attempt-replica",
        );
        expect(parkedReplica).toBeDefined();
        for (const field of ["state", "wait_event_type", "wait_event", "backend_xid", "blocked_by"] as const) {
          expect(parkedReplica).toHaveProperty(field);
        }
        trace.push({ event: "assertions", detail: { readAbsent, firstStartedCommit, lateSecondRead } });
        console.info(
          "saved-instrument-race",
          JSON.stringify({
            firstAppender,
            trace,
            opened,
            appended,
            captures: { parkedReplica },
            assertions: { readAbsent, firstStartedCommit, lateSecondRead },
            bounds: { rendezvous: opened.rendezvous === true, cleanup: true },
          }),
        );
      },
    );

    type Interruption = (statement: Statement, attemptId: string, locked: ReadonlySet<number>) => boolean;
    it.each<readonly [string, Interruption, "before" | "after"]>([
      [
        "the default update",
        (statement) => /INSERT INTO payments_saved_checkout_instrument_audit/.test(statement.sql),
        "before",
      ],
      ["the audit row", (statement) => streamUpsert(statement, `payments.checkout-affordances-${accountId}`), "before"],
      [
        "the publication",
        (statement, attemptId, locked) =>
          locked.has(statement.client) && streamUpsert(statement, streamIdFor(attemptId)),
        "before",
      ],
      [
        "the completion, before COMMIT",
        (statement, _id, locked) => locked.has(statement.client) && statement.sql === "COMMIT",
        "before",
      ],
      [
        "COMMIT, once it committed",
        (statement, _id, locked) => locked.has(statement.client) && statement.sql === "COMMIT",
        "after",
      ],
    ])(
      "an interruption after %s leaves started-only with no effect, or completed with one; replay converges once",
      async (_label, interrupts, timing) => {
        const { services, eventStore } = harness();
        const attemptId = freshAttemptId();
        const locked = new Set<number>();
        let interrupted = false;
        intercept = async (statement, run) => {
          if (isAttemptLock(statement, attemptId)) locked.add(statement.client);
          if (interrupted || !interrupts(statement, attemptId, locked)) return run();
          interrupted = true;
          if (timing === "after") await run();
          throw new Error("SYNTHETIC_PRIVATE_INTERRUPTION");
        };
        const command = { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId };

        const failure = await services
          .setSavedCheckoutInstrumentDefault(command, context)
          .catch((error: Error) => error);
        expect(failure).toMatchObject({ code: "attempt_unconfirmed" });
        expect(String((failure as Error).message)).not.toContain("SYNTHETIC_PRIVATE");
        const committed = timing === "after";
        expect(await eventTypes(eventStore, attemptId)).toEqual(
          committed
            ? [SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED, SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED]
            : [SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED],
        );
        expect(await defaults()).toEqual([committed ? "sci_SYNTHETIC_B" : "sci_SYNTHETIC_A"]);
        expect(await auditRows("sci_SYNTHETIC_B")).toHaveLength(committed ? 1 : 0);
        expect(await publications()).toBe(committed ? 1 : 0);

        intercept = passThrough;
        const before = writes.length;
        await expect(services.setSavedCheckoutInstrumentDefault(command, context)).resolves.toMatchObject({
          is_default: true,
        });
        expect(writes.slice(before).filter(isDefaultWrite)).toHaveLength(committed ? 0 : 1);
        expect(await defaults()).toEqual(["sci_SYNTHETIC_B"]);
        expect(await auditRows("sci_SYNTHETIC_B")).toEqual([{ action: "set-default" }]);
        expect(await publications()).toBe(1);
        expect(await eventTypes(eventStore, attemptId)).toEqual([
          SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED,
          SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED,
        ]);
      },
    );
  });

  describe("F3 a failed started append is attempt_unconfirmed, never private text", () => {
    it.each([
      ["default", "before"],
      ["default", "after"],
      ["remove", "before"],
      ["remove", "after"],
    ] as const)(
      "%s: an append failing %s its commit replays without a second processor write",
      async (kind, timing) => {
        const { calls, services, eventStore } = harness();
        await seedInstrument("sci_SYNTHETIC_A", "ready", true);
        await seedInstrument("sci_SYNTHETIC_B");
        const attemptId = freshAttemptId();
        const appending = new Set<number>();
        let failed = false;
        intercept = async (statement, run) => {
          if (!failed && streamUpsert(statement, streamIdFor(attemptId))) {
            if (timing === "before") {
              failed = true;
              throw new Error("SYNTHETIC_PRIVATE_STORAGE_DETAIL");
            }
            appending.add(statement.client);
          }
          if (!failed && appending.has(statement.client) && statement.sql === "COMMIT") {
            failed = true;
            await run();
            throw new Error("SYNTHETIC_PRIVATE_STORAGE_DETAIL");
          }
          return run();
        };
        const command = () =>
          kind === "default"
            ? services.setSavedCheckoutInstrumentDefault(
                { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId },
                context,
              )
            : services.removeSavedCheckoutInstrument(
                { accountId, instrumentId: "sci_SYNTHETIC_B", attemptId },
                context,
              );

        const failure = await command().catch((error: Error) => error);
        expect(failure).toMatchObject({ code: "attempt_unconfirmed" });
        expect(JSON.stringify({ message: (failure as Error).message, failure })).not.toContain("SYNTHETIC_PRIVATE");
        expect(await streamEvents(eventStore, attemptId)).toHaveLength(timing === "after" ? 1 : 0);
        expect(calls.detach).toBe(0);

        intercept = passThrough;
        const replay = await command().catch((error: Error) => error);
        if (kind === "remove" && timing === "after") {
          // A started remove never re-sends its detach; it stays unconfirmed for provider convergence.
          expect(replay).toMatchObject({ code: "attempt_unconfirmed" });
        } else {
          expect(replay).toMatchObject(kind === "default" ? { is_default: true } : { readiness: "removed" });
        }
        expect(calls.detach).toBe(kind === "remove" && timing === "before" ? 1 : 0);
      },
    );
  });

  describe("saved method changes run one after another on the account's lock", () => {
    const A = "sci_SYNTHETIC_A";
    const B = "sci_SYNTHETIC_B";
    const grant = "grant_SYNTHETIC";
    const revokedAt = "2026-11-01T00:00:00.000Z";
    beforeEach(async () => {
      await seedInstrument(A, "ready", true);
      await seedInstrument(B);
      await pools.payments.query(
        "UPDATE payments_saved_checkout_instruments SET agent_grant_id = $1 WHERE instrument_id = $2",
        [grant, B],
      );
    });

    /** A runtime whose processor still knows every method, as it does until a detach is processed. */
    const refresher = () =>
      harness({
        async retrieveSavedPaymentMethod(providerReference) {
          return {
            processorName: "stripe",
            providerCustomerReference: "cus_SYNTHETIC",
            providerReference,
            paymentMethodCategory: "card",
            displayLabel: "Visa ending in 4242",
            readiness: "ready",
            allowRedisplay: "always",
            removed: false,
          } as Awaited<ReturnType<PaymentProcessorGateway["retrieveSavedPaymentMethod"]>>;
        },
      }).services;
    const refresh = (services: ReturnType<typeof refresher>) =>
      services.reconcileSavedCheckoutInstruments({ accountId }, context);
    const isRefreshWrite = (statement: Statement, instrumentId: string) =>
      /INSERT INTO payments_saved_checkout_instruments\b/.test(statement.sql) && statement.params[0] === instrumentId;

    async function saved(instrumentId: string) {
      const { rows } = await pools.payments.query<{ readiness: string; removed: boolean }>(
        `SELECT readiness, removed_at IS NOT NULL AS removed
         FROM payments_saved_checkout_instruments WHERE instrument_id = $1`,
        [instrumentId],
      );
      return rows[0];
    }
    async function lastPublished() {
      const events = await createPostgresEventStore({ pool: pools.payments }).readStream({
        streamId: `payments.checkout-affordances-${accountId}`,
        limit: 500,
      });
      return (
        events.at(-1)!.payload as unknown as {
          savedCheckoutInstruments: readonly { instrumentId: string; readiness: string; isDefault: boolean }[];
        }
      ).savedCheckoutInstruments;
    }
    const publishedB = async () => (await lastPublished()).find((entry) => entry.instrumentId === B);

    /**
     * Starts `first` and holds it at the statement `at` picks, then starts `second` and goes on once
     * `second` has finished or waits on another backend.
     */
    async function overlap(
      at: Readonly<{ runtime: Runtime; when: "before" | "after"; matches: (statement: Statement) => boolean }>,
      first: () => Promise<unknown>,
      second: () => Promise<unknown>,
    ) {
      const reached = deferred();
      const release = deferred();
      let held = false;
      intercept = async (statement, run) => {
        if (held || statement.runtime !== at.runtime || !at.matches(statement)) return run();
        held = true;
        const result = at.when === "after" ? await run() : undefined;
        reached.resolve();
        await bounded(release.promise);
        return at.when === "after" ? result : run();
      };
      const running = first();
      expect(await bounded(reached.promise)).toBe(true);
      let settled = false;
      const following = second().finally(() => {
        settled = true;
      });
      try {
        await parkedActivity(() => settled);
      } finally {
        release.resolve();
        await Promise.allSettled([running, following]);
      }
      await running;
      await following;
    }

    const changes = {
      "a person's removal": {
        run: (services: ReturnType<typeof harness>["services"]) =>
          services.removeSavedCheckoutInstrument({ accountId, instrumentId: B, attemptId: freshAttemptId() }, context),
        write: /SET readiness = 'removed'/,
      },
      "a grant revocation": {
        run: (services: ReturnType<typeof harness>["services"]) =>
          services.revokeSavedCheckoutInstrumentsForAgentGrant(
            {
              accountId,
              agentGrantId: grant,
              revokedAt,
              operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce32",
            },
            context,
          ),
        write: /WITH removed AS/,
      },
      "an earlier release's grant revocation": {
        run: (services: ReturnType<typeof harness>["services"]) =>
          services.revokeSavedCheckoutInstrumentsForAgentGrant({ accountId, agentGrantId: grant, revokedAt }, context),
        write: /SET readiness = 'removed'/,
      },
    };
    const names = Object.keys(changes) as (keyof typeof changes)[];

    it.each(names)("keeps a method removed when %s starts after a refresh has read it", async (name) => {
      const refreshing = refresher();
      const changing = harness({}, "replica").services;
      await overlap(
        { runtime: "primary", when: "before", matches: (statement) => isRefreshWrite(statement, B) },
        () => refresh(refreshing),
        () => changes[name].run(changing),
      );
      expect(await saved(B)).toEqual({ readiness: "removed", removed: true });
      expect(await publishedB()).toMatchObject({ readiness: "removed" });
      expect(await saved(A)).toMatchObject({ readiness: "ready" });
    });

    it.each(names)("keeps a method removed when a refresh starts during %s", async (name) => {
      const refreshing = refresher();
      const changing = harness({}, "replica").services;
      await overlap(
        { runtime: "replica", when: "after", matches: (statement) => changes[name].write.test(statement.sql) },
        () => changes[name].run(changing),
        () => refresh(refreshing),
      );
      expect(await saved(B)).toEqual({ readiness: "removed", removed: true });
      expect(await publishedB()).toMatchObject({ readiness: "removed" });
    });

    it.each(["a grant revocation", "an earlier release's grant revocation"] as const)(
      "keeps a method removed when a refresh reads it after %s is recorded and before the method is removed",
      async (name) => {
        const refreshing = refresher();
        const changing = harness({}, "replica").services;
        const recorded = deferred();
        const removalMayStart = deferred();
        const refreshRead = deferred();
        const refreshMayWrite = deferred();
        let recordingClient: number | undefined;
        let writeHeld = false;
        intercept = async (statement, run) => {
          if (statement.runtime === "replica") {
            if (/INSERT INTO payments_revoked_agent_grants/.test(statement.sql)) recordingClient = statement.client;
            if (statement.client !== recordingClient || statement.sql !== "COMMIT") return run();
            recordingClient = undefined;
            const result = await run();
            recorded.resolve();
            await bounded(removalMayStart.promise);
            return result;
          }
          if (!writeHeld && isRefreshWrite(statement, B)) {
            writeHeld = true;
            refreshRead.resolve();
            await bounded(refreshMayWrite.promise);
          }
          return run();
        };

        let revoked = false;
        const revoking = changes[name].run(changing).finally(() => {
          revoked = true;
        });
        const running: Promise<unknown>[] = [revoking];
        try {
          expect(await bounded(recorded.promise)).toBe(true);
          expect(await saved(B)).toEqual({ readiness: "ready", removed: false });
          running.push(refresh(refreshing));
          expect(await bounded(refreshRead.promise)).toBe(true);
          removalMayStart.resolve();
          await parkedActivity(() => revoked);
        } finally {
          removalMayStart.resolve();
          refreshMayWrite.resolve();
          await Promise.allSettled(running);
        }
        await Promise.all(running);

        expect(await saved(B)).toEqual({ readiness: "removed", removed: true });
        expect(await publishedB()).toMatchObject({ readiness: "removed" });
        expect(await saved(A)).toMatchObject({ readiness: "ready" });
      },
    );

    /** Fails the first publication of the account's methods, after the change it publishes has committed. */
    function failFirstPublication() {
      let failed = false;
      intercept = async (statement, run) => {
        if (failed || !streamUpsert(statement, `payments.checkout-affordances-${accountId}`)) return run();
        failed = true;
        throw new Error("SYNTHETIC_INTERRUPTION");
      };
    }

    it.each(["the same attempt", "a new attempt"])(
      "publishes a person's removal when its publication failed and %s repeats it",
      async (repeat) => {
        const { calls, services } = harness();
        const command = { accountId, instrumentId: B, attemptId: freshAttemptId() };
        failFirstPublication();
        await expect(services.removeSavedCheckoutInstrument(command, context)).rejects.toMatchObject({
          code: "attempt_unconfirmed",
        });
        expect(await saved(B)).toEqual({ readiness: "removed", removed: true });
        expect(await publications()).toBe(0);

        const retry = repeat === "the same attempt" ? command : { ...command, attemptId: freshAttemptId() };
        await expect(services.removeSavedCheckoutInstrument(retry, context)).resolves.toMatchObject({
          readiness: "removed",
        });
        expect(await publishedB()).toMatchObject({ readiness: "removed" });
        expect(calls.detach).toBe(1);
        expect(await auditRows(B)).toEqual([{ action: "removed" }]);

        // A finished attempt repeats nothing.
        await services.removeSavedCheckoutInstrument(retry, context);
        expect(await publications()).toBe(1);
      },
    );

    it("publishes an earlier release's grant revocation when its publication failed and it runs again", async () => {
      const { calls, services } = harness();
      const revoke = () => changes["an earlier release's grant revocation"].run(services);
      failFirstPublication();
      await expect(revoke()).rejects.toThrow();
      expect(await saved(B)).toEqual({ readiness: "removed", removed: true });
      expect(await publications()).toBe(0);

      await revoke();
      expect(await publishedB()).toMatchObject({ readiness: "removed" });
      expect(calls.detach).toBe(1);
    });

    describe("a method whose row no longer names the agent that saved it", () => {
      const otherGrant = "grant_SYNTHETIC_OTHER";
      const revocations = ["a grant revocation", "an earlier release's grant revocation"] as const;

      /** What a finished setup leaves behind: its session and the audit row of the method it saved. */
      async function finishedSetup(consentId: string, agentGrantId: string | null, completedAt: string) {
        await recordSavedCheckoutSetupSession(pools.payments, {
          setupReferenceId: `scs_${consentId}`,
          accountId,
          agentGrantId,
          provider: "stripe",
          providerCustomerReference: "cus_SYNTHETIC",
          processorSetupReference: `cs_${consentId}`,
          processorStatus: "complete",
          consentId,
          consentText: "Synthetic consent.",
          timestamp: completedAt,
        });
        await completeSavedCheckoutSetupSession(pools.payments, {
          processorSetupReference: `cs_${consentId}`,
          processorStatus: "complete",
          completedAt,
        });
        await recordSavedCheckoutInstrumentAudit(pools.payments, {
          auditId: `audit_${consentId}`,
          instrumentId: B,
          accountId,
          action: "setup-completed",
          reason: consentId,
          createdAt: completedAt,
        });
      }
      const setRow = (consentId: string | null) =>
        pools.payments.query(
          "UPDATE payments_saved_checkout_instruments SET agent_grant_id = NULL, consent_id = $1 WHERE instrument_id = $2",
          [consentId, B],
        );

      it.each(
        revocations.flatMap((name) => [
          { name, link: "the setup's audit row", consentId: "consent_LATER_PAYMENT", audited: true },
          { name, link: "its consent", consentId: "consent_AGENT", audited: false },
        ]),
      )("is removed by $name through $link", async ({ name, consentId, audited }) => {
        await finishedSetup("consent_AGENT", grant, "2026-10-01T00:00:00.000Z");
        // The person saved the same method again later, which leaves it with the agent that saved it.
        await finishedSetup("consent_PERSON", null, "2026-10-02T00:00:00.000Z");
        if (!audited) await pools.payments.query("DELETE FROM payments_saved_checkout_instrument_audit");
        await setRow(consentId);
        await changes[name].run(harness().services);
        expect(await saved(B)).toEqual({ readiness: "removed", removed: true });
        expect(await publishedB()).toMatchObject({ readiness: "removed" });
        expect(await saved(A)).toMatchObject({ readiness: "ready" });
      });

      it.each(revocations)("stays when another agent saved it later, or no agent did, after %s", async (name) => {
        await setRow(null);
        const { services } = harness();
        await changes[name].run(services);
        expect(await saved(B)).toMatchObject({ readiness: "ready" });

        await finishedSetup("consent_AGENT", "grant_SYNTHETIC_FIRST", "2026-10-01T00:00:00.000Z");
        await finishedSetup("consent_OTHER", otherGrant, "2026-10-02T00:00:00.000Z");
        const command = { accountId, revokedAt, operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce33" };
        await services.revokeSavedCheckoutInstrumentsForAgentGrant(
          { ...command, agentGrantId: "grant_SYNTHETIC_FIRST" },
          context,
        );
        expect(await saved(B)).toMatchObject({ readiness: "ready" });
        await services.revokeSavedCheckoutInstrumentsForAgentGrant({ ...command, agentGrantId: otherGrant }, context);
        expect(await saved(B)).toEqual({ readiness: "removed", removed: true });
      });
    });

    it.each(["refresh", "default"] as const)("keeps one default when a %s started first", async (started) => {
      const refreshing = refresher();
      const changing = harness({}, "replica").services;
      const setDefault = () =>
        changing.setSavedCheckoutInstrumentDefault(
          { accountId, instrumentId: B, attemptId: freshAttemptId() },
          context,
        );
      if (started === "refresh") {
        await overlap(
          { runtime: "primary", when: "before", matches: (statement) => isRefreshWrite(statement, A) },
          () => refresh(refreshing),
          setDefault,
        );
      } else {
        await overlap(
          { runtime: "replica", when: "after", matches: (statement) => isDefaultWrite(statement.sql) },
          setDefault,
          () => refresh(refreshing),
        );
      }
      expect(await defaults()).toEqual([B]);
      expect((await lastPublished()).filter((entry) => entry.isDefault).map((entry) => entry.instrumentId)).toEqual([
        B,
      ]);
    });

    it("never publishes an older list after a newer one", async () => {
      const refreshing = refresher();
      const changing = harness({}, "replica").services;
      // The refresh has read its list and is about to publish it when the person removes a method.
      await overlap(
        {
          runtime: "primary",
          when: "before",
          matches: (statement) => streamUpsert(statement, `payments.checkout-affordances-${accountId}`),
        },
        () => refresh(refreshing),
        () => changes["a person's removal"].run(changing),
      );
      expect(await saved(B)).toEqual({ readiness: "removed", removed: true });
      expect(await publishedB()).toMatchObject({ readiness: "removed" });
      expect(await publications()).toBe(2);
    });
  });

  describe("an account whose saved methods do not fit in one event", () => {
    const grant = "grant_SYNTHETIC";
    const affordances = `payments.checkout-affordances-${accountId}`;
    type Published = Readonly<{
      savedCheckoutInstruments: readonly Readonly<{ instrumentId: string; readiness: string; isDefault: boolean }>[];
      publishedAt: string;
    }>;

    /** `count` methods named `sci_SYNTHETIC_<kind>_0001` and on, the first one the default if asked. */
    async function seedMany(kind: string, count: number, options: { removed?: boolean; default?: boolean } = {}) {
      await pools.payments.query(
        `INSERT INTO payments_saved_checkout_instruments (
           instrument_id, account_id, agent_grant_id, payment_method_category, provider, provider_customer_reference,
           provider_reference, display_label, confirmation_experience, readiness, allow_redisplay, is_default,
           removed_at, created_at, updated_at
         )
         SELECT 'sci_SYNTHETIC_' || $2::text || '_' || lpad(n::text, 4, '0'), $1, CASE WHEN $2 = 'GRANT' THEN $3 END,
                'card', 'stripe', 'cus_SYNTHETIC', 'pm_SYNTHETIC_' || $2 || '_' || n, 'Visa ending in 4242',
                'off-session-token', CASE WHEN $5 THEN 'removed' ELSE 'ready' END, 'always', $6 AND n = 1,
                CASE WHEN $5 THEN '2026-10-01T00:00:00Z'::timestamptz END, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'
         FROM generate_series(1, $4::int) AS n`,
        [accountId, kind, grant, count, options.removed ?? false, options.default ?? false],
      );
    }
    const published = async () =>
      (await createPostgresEventStore({ pool: pools.payments }).readStream({ streamId: affordances, limit: 500 })).map(
        (event) => event.payload as unknown as Published,
      );
    const removedIds = async () =>
      (
        await pools.payments.query<{ instrument_id: string }>(
          "SELECT instrument_id FROM payments_saved_checkout_instruments WHERE account_id = $1 AND readiness = 'removed'",
          [accountId],
        )
      ).rows.map((row) => row.instrument_id);

    /** One publication: every event is within the limit, has every active method, and shares the time. */
    async function expectPublication(events: readonly Published[], active: number) {
      expect(events.length).toBeGreaterThan(1);
      expect(new Set(events.map((event) => event.publishedAt)).size).toBe(1);
      const removed: string[] = [];
      for (const event of events) {
        expect(Buffer.byteLength(JSON.stringify(event), "utf8")).toBeLessThanOrEqual(EVENT_STORE_MAX_PAYLOAD_BYTES);
        const kept = event.savedCheckoutInstruments.slice(0, active);
        expect(kept).toEqual(events[0].savedCheckoutInstruments.slice(0, active));
        expect(kept.every((entry) => entry.readiness === "ready")).toBe(true);
        expect(kept.map((entry) => entry.isDefault)).toEqual(kept.map((_entry, index) => index === 0));
        const others = event.savedCheckoutInstruments.slice(active);
        expect(others.every((entry) => entry.readiness === "removed")).toBe(true);
        removed.push(...others.map((entry) => entry.instrumentId));
      }
      // Each removed method is published once.
      expect(removed.sort()).toEqual((await removedIds()).sort());
    }

    it("completes a grant revocation that was interrupted twice, and repeats nothing", async () => {
      await seedMany("KEPT", 12, { default: true });
      await seedMany("GRANT", 620);
      const { services, eventStore } = harness();
      const revoke = () =>
        services.revokeSavedCheckoutInstrumentsForAgentGrant(
          {
            accountId,
            agentGrantId: grant,
            revokedAt: "2026-11-01T00:00:00.000Z",
            operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce32",
          },
          context,
        );
      const completions = async () =>
        (
          await eventStore.readStream({
            streamId: `payments.agent-grant-cleanup-${sha256(JSON.stringify([accountId, grant]))}`,
            limit: 500,
          })
        ).length;
      let interruptions = 0;
      const interruptAt = (matches: (statement: Statement) => boolean) => {
        intercept = async (statement, run) => {
          if (!matches(statement)) return run();
          interruptions += 1;
          throw new Error("SYNTHETIC_INTERRUPTION");
        };
      };

      // The first page of 500 has committed when the second one is read.
      interruptAt(({ sql, params }) => /agent_grant_id = \$2[\s\S]*LIMIT 500/.test(sql) && params[3] !== "");
      await expect(revoke()).rejects.toThrow("SYNTHETIC_INTERRUPTION");
      expect(await removedIds()).toHaveLength(500);
      // Every method is removed and part of the publication is written, but not committed.
      interruptAt(
        (statement) => /INSERT INTO event_store_streams/.test(statement.sql) && statement.params[0] !== affordances,
      );
      // The event store reports its own error for a statement that failed.
      await expect(revoke()).rejects.toThrow("Failed to append events");
      expect(interruptions).toBe(2);
      expect(await removedIds()).toHaveLength(620);
      expect(await published()).toEqual([]);
      expect(await completions()).toBe(0);

      intercept = passThrough;
      const result = await revoke();
      expect(new Set(result.instrumentIds).size).toBe(620);
      expect(result).toMatchObject({ detached: 0, alreadyRemoved: 620 });
      const events = await published();
      await expectPublication(events, 12);
      expect(await completions()).toBe(1);
      const { rows: audits } = await pools.payments.query<{ instrument_id: string }>(
        "SELECT instrument_id FROM payments_saved_checkout_instrument_audit WHERE action = 'agent-grant-revoked'",
      );
      expect(audits.map((row) => row.instrument_id).sort()).toEqual([...result.instrumentIds].sort());

      await expect(revoke()).resolves.toEqual({ detached: 0, alreadyRemoved: 0, instrumentIds: [] });
      expect(await published()).toEqual(events);
    });

    it.each(["default", "remove", "refresh"] as const)("publishes after a %s", async (change) => {
      await seedMany("GONE", 200, { removed: true });
      await seedMany("KEPT", 12, { default: true });
      const { services } = harness({
        async retrieveSavedPaymentMethod(providerReference) {
          return {
            processorName: "stripe",
            providerCustomerReference: "cus_SYNTHETIC",
            providerReference,
            paymentMethodCategory: "card",
            displayLabel: "Visa ending in 4242",
            readiness: "ready",
            allowRedisplay: "always",
            removed: false,
          } as Awaited<ReturnType<PaymentProcessorGateway["retrieveSavedPaymentMethod"]>>;
        },
      });
      const command = { accountId, instrumentId: "sci_SYNTHETIC_KEPT_0007", attemptId: freshAttemptId() };
      if (change === "default") await services.setSavedCheckoutInstrumentDefault(command, context);
      else if (change === "remove") await services.removeSavedCheckoutInstrument(command, context);
      else await services.reconcileSavedCheckoutInstruments({ accountId }, context);

      const events = await published();
      await expectPublication(events, change === "remove" ? 11 : 12);
      expect(events[0].savedCheckoutInstruments[0].instrumentId).toBe(
        change === "default" ? "sci_SYNTHETIC_KEPT_0007" : "sci_SYNTHETIC_KEPT_0001",
      );
    });
  });
});
