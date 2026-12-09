import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { module as channelsModule } from "@chase-sets/channels";
import {
  ebaySellerSetupReconciliationPolicy as definition,
  materialFingerprint,
  parseLocationItem,
  parsePolicyItem,
} from "@chase-sets/channels/server";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPostgresPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { createPlatformWorkerJobComposition } from "../src/worker-job-composition";
import { closePlatformWorkerPools, createPlatformWorkerPools } from "../src/database-pools";
import { censusInput, censusRetention } from "./runner-census-test-support";

const append = vi.hoisted(() =>
  vi.fn<import("@chase-sets/event-core-postgres").PostgresEventStore["appendToStreamInTransaction"]>(),
);
vi.mock(import("@chase-sets/event-core-postgres"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createPostgresEventStore: (options: Parameters<typeof actual.createPostgresEventStore>[0]) => ({
      ...actual.createPostgresEventStore(options),
      appendToStreamInTransaction: append,
    }),
  };
});

const due = Date.parse("2030-01-01T00:00:00.000Z");
const target = { accountId: "acc_synthetic_seller", connectionId: "chn_synthetic" };
const job = "channels.ebay-seller-setup-reconciliation";
const policyTypes = ["fulfillment", "payment", "return"] as const;
const policyItem = (type: (typeof policyTypes)[number], changed = false) => ({
  [`${type}PolicyId`]: `${type}-1`,
  marketplaceId: "EBAY_US",
  name: changed ? "changed" : type,
});
const location = {
  merchantLocationKey: "warehouse-1",
  name: "Synthetic warehouse",
  merchantLocationStatus: "ENABLED",
  locationTypes: ["WAREHOUSE"],
  location: { locationId: "synthetic-location" },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  append.mockReset();
});

async function fixture({ attempt = 0, disconnected = false, changed = false, delay = 0 } = {}) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(due);
  vi.stubGlobal("fetch", async () => {
    throw new Error("Unconfigured synthetic transport");
  });
  // Node's native AbortSignal.timeout uses an internal timer. Virtualize only its clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Synthetic deadline", "TimeoutError")), ms);
    return controller.signal;
  });
  const input = censusInput("proof");
  // Construct real worker pool settings, but never connect any of the pools.
  const pools = createPlatformWorkerPools(input.config);
  const idle = pools.channels.idleInTransactionSessionTimeoutMillis!;
  await closePlatformWorkerPools(pools);
  expect(idle).toBe(15_000);

  const cycle = {
    schedule_generation: "1",
    policy_revision: "fallback",
    attempt,
    due_at: new Date(due),
    lease_id: null as string | null,
    lease_until: null as Date | null,
    eligibility: null as unknown,
  };
  type Document = {
    document_id: unknown;
    policy_key: unknown;
    context_name: unknown;
    schema_summary: unknown;
    status: unknown;
    value: unknown;
    effective_from: unknown;
    effective_until: unknown;
    updated_at: unknown;
    stream_version: string;
  };
  let document: Document | undefined;
  const history = new Map<unknown, { event_id: unknown }>();
  const writes: string[] = [];
  const bindings = policyTypes.map((policyType) => ({
    policyType,
    policyId: `${policyType}-1`,
    materialFingerprint: materialFingerprint(parsePolicyItem(policyType, policyItem(policyType))),
  }));
  const baseline = {
    connectionId: target.connectionId,
    setupGeneration: 1,
    policies: bindings,
    locationPairs: [
      {
        storageLocationId: "storage-synthetic",
        merchantLocationKey: location.merchantLocationKey,
        materialFingerprint: materialFingerprint(parseLocationItem(location)),
      },
    ],
  };
  const rows = (...result: unknown[]) => ({ rows: result, rowCount: result.length });
  const query = (async (sql: string, args: readonly unknown[] = []) => {
    if (sql.startsWith("INSERT INTO platform_policy_documents")) {
      const [
        document_id,
        policy_key,
        context_name,
        schema_summary,
        status,
        value,
        effective_from,
        effective_until,
        updated_at,
        version,
      ] = args;
      if (!document || Number(version) > Number(document.stream_version)) {
        document = {
          document_id,
          policy_key,
          context_name,
          schema_summary,
          status,
          value: JSON.parse(String(value)),
          effective_from,
          effective_until,
          updated_at,
          stream_version: String(version),
        };
      }
      return rows();
    }
    if (sql.startsWith("UPDATE platform_policy_documents")) {
      const [id, status, value, effective_from, effective_until, updated_at, version] = args;
      if (document && document.document_id === id && Number(version) > Number(document.stream_version)) {
        document = {
          ...document,
          status,
          value: JSON.parse(String(value)),
          effective_from,
          effective_until,
          updated_at,
          stream_version: String(version),
        };
      }
      return rows();
    }
    if (sql.includes("INSERT INTO platform_policy_document_history")) {
      history.set(args[2], { event_id: args[2] });
      return rows();
    }
    if (sql.includes("FROM platform_policy_documents")) {
      return document && [document.policy_key, document.document_id].includes(args[0]) ? rows(document) : rows();
    }
    if (sql.includes("FROM platform_policy_document_history")) return rows(...history.values());
    if (sql.includes("SELECT current_version FROM event_store_streams")) {
      return rows({ current_version: String(args[0]).startsWith("channels.connection-") ? "2" : "1" });
    }
    if (sql.includes("FROM event_store_events") && sql.includes("stream_version=1")) {
      return rows({
        event_type: "channels.connection.connected",
        payload: {
          ...target,
          providerKey: "ebay",
          environment: "sandbox",
          createdAt: new Date(due - 86_400_000).toISOString(),
        },
        tenant_id: "ten_synthetic",
        for_account_id: target.accountId,
      });
    }
    if (sql.includes("SELECT event_type FROM event_store_events")) {
      return rows({ event_type: disconnected ? "channels.connection.disconnected" : "channels.connection.activated" });
    }
    if (sql.includes("SELECT schedule_generation,")) return rows({ ...cycle });
    if (sql.includes("SELECT selection FROM channels_ebay_seller_setup")) return rows({ selection: baseline });
    if (sql.includes("SELECT 1 FROM channels_ebay_setup_cycles")) return currentClaim(args) ? rows({}) : rows();
    if (sql.includes("UPDATE channels_ebay_setup_cycles SET attempt=$6")) {
      expect(sql).toContain("COALESCE(lease_until,due_at)<=$9");
      if ((cycle.lease_until ?? cycle.due_at) > (args[8] as Date)) return rows();
      expect(args.slice(0, 5)).toEqual([
        target.connectionId,
        1,
        cycle.policy_revision,
        Number(cycle.schedule_generation),
        cycle.attempt,
      ]);
      writes.push("claim");
      Object.assign(cycle, { attempt: args[5], lease_id: args[6], lease_until: args[7] });
      return rows({});
    }
    if (sql.includes("UPDATE channels_ebay_setup_cycles SET policy_revision=")) {
      writes.push("revision");
      Object.assign(cycle, {
        policy_revision: args[2],
        schedule_generation: String(Number(cycle.schedule_generation) + 1),
        eligibility: null,
      });
      return rows();
    }
    if (sql.includes("UPDATE channels_ebay_setup_cycles SET attempt=$9")) {
      if (!currentClaim(args)) return rows();
      writes.push("settle");
      Object.assign(cycle, {
        attempt: args[8],
        schedule_generation: String(args[9]),
        due_at: args[10],
        lease_id: null,
        lease_until: null,
        eligibility: JSON.parse(String(args[11])),
      });
      return rows({});
    }
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || sql.startsWith("LOCK TABLE")) return rows();
    throw new Error(`Unexpected synthetic SQL: ${sql}`);
  }) as PgQueryable["query"];
  function currentClaim(args: readonly unknown[]) {
    expect(args.slice(0, 3)).toEqual([target.connectionId, target.accountId, 1]);
    return (
      args[3] === Number(cycle.schedule_generation) &&
      args[4] === cycle.policy_revision &&
      args[5] === cycle.attempt &&
      args[6] === cycle.lease_id &&
      cycle.lease_until! > (args[7] as Date)
    );
  }
  const db: PgTransactionalPool = {
    idleInTransactionSessionTimeoutMillis: idle,
    query,
    async connect() {
      let last = Date.now();
      let timeout = Infinity;
      return {
        query: (async (sql: string, args?: readonly unknown[]) => {
          if (Date.now() - last >= timeout)
            throw Object.assign(new Error("Synthetic idle transaction timeout"), { code: "57P05" });
          last = Date.now();
          if (sql.includes("set_config('idle_in_transaction_session_timeout'")) {
            timeout = Number(String(args?.[0]).replace(/ms$/, ""));
            expect(timeout).toBe(idle);
            return rows();
          }
          return query(sql, args);
        }) as PgQueryable["query"],
        release() {},
      };
    },
  };
  const services = channelsModule.createServices(db, {
    channelSaleRecorder: async () => {
      throw new Error("Unexpected channel sale");
    },
    ebayOAuthConfiguration: {
      environment: "sandbox",
      clientId: "synthetic",
      clientSecret: "synthetic",
      ruName: "synthetic",
    },
    ebaySellerSetupReconciliationAdmission: { ...target, environment: "sandbox" },
  });
  const barriers = { beforeCredential: async () => {}, afterCredential: async () => {} };
  vi.spyOn(services.ebayConnection, "withSellerSetupCredential").mockImplementation(async (_target, work) => {
    await barriers.beforeCredential();
    const result = await withPgTransaction(db, (tx) =>
      work(tx, {} as Parameters<typeof work>[1], {
        format: "ChannelOAuthTokenSet/v1",
        accessToken: "synthetic-token",
        accessExpiresAt: "2031-01-01T00:00:00.000Z",
        issuedAt: new Date(due).toISOString(),
        refresh: { kind: "absent" },
      }),
    );
    await barriers.afterCredential();
    return result;
  });
  append.mockResolvedValue([]);
  const healthRead = vi.spyOn(services.connectionHealth, "readConnectionHealth").mockResolvedValue({
    schemaVersion: "ChannelHealthRead/v1",
    connection: { ...target, status: "active" },
    policyAvailable: true,
    health: {
      policyRevision: "a".repeat(64),
      evaluationGeneration: 1,
      state: "healthy",
      observedAt: null,
      reasons: [],
    },
    systemPaused: false,
    outboundPublicationAllowed: true,
    pollingAllowed: true,
    verifiedInboundSaleAllowed: true,
  });
  const health = vi.spyOn(services.connectionHealth, "submitObservation").mockImplementation(async () => ({
    outcome: "accepted",
    health: await healthRead(target),
  }));
  const firstReadStarted = Promise.withResolvers<void>();
  const transport = vi.fn<typeof fetch>(async (resource, options) => {
    const url = new URL(String(resource));
    if (url.origin !== "https://api.sandbox.ebay.com" || options?.method || !options?.signal) {
      throw new Error("Unexpected synthetic read");
    }
    const signal = options.signal;
    signal.throwIfAborted();
    if (delay && transport.mock.calls.length === 1)
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, delay);
        signal.addEventListener("abort", onAbort, { once: true });
        firstReadStarted.resolve();
      });
    const type = policyTypes.find((type) => url.pathname === `/sell/account/v1/${type}_policy`);
    if (type)
      return Response.json({ total: 1, [`${type}Policies`]: [policyItem(type, changed && type === "payment")] });
    if (url.pathname === "/sell/inventory/v1/location")
      return Response.json({ total: 1, limit: 100, locations: [location] });
    throw new Error("Unexpected synthetic read path");
  });
  vi.stubGlobal("fetch", transport);

  const next = new Map<unknown, number>();
  const controlPlane = createPostgresPlatformControlPlane({
    connect: async () => {
      throw new Error("Unexpected control-plane connection");
    },
    query: (async (sql: string, args: readonly unknown[] = []) => {
      if (sql.includes("INSERT INTO platform_scheduled_runners")) {
        if (!next.has(args[0])) next.set(args[0], Date.now());
        return rows();
      }
      if (sql.includes("next_run_at = now() +") && sql.includes("AND next_run_at <= now()")) {
        if (next.get(args[0])! > Date.now()) return rows();
        next.set(args[0], Date.now() + Number(args[1]));
        return rows({});
      }
      if (sql.includes("last_completed_at = now()")) return rows({});
      throw new Error(`Unexpected synthetic control-plane SQL: ${sql}`);
    }) as PgQueryable["query"],
  });
  const runner = createPlatformWorkerJobComposition(
    {
      ...input,
      controlPlane,
      services: { ...input.services, channels: services },
    },
    censusRetention,
  ).scheduled.find(({ name }) => name === job)!;
  const projector = services.projectors.find(
    ({ projectionName }) => projectionName === "platform-policy-document-projection",
  )!;
  const publish = async (version: number, effectiveUntil: string | null = null) => {
    const type = version === 1 ? "platform-policy.document.created" : "platform-policy.document.revised";
    const handler = projector.handlers[type]!;
    type Envelope = Parameters<typeof handler>[0];
    const at = new Date().toISOString() as Envelope["timing"]["recordedAt"];
    await handler({
      id: `evt_synthetic_${version}` as Envelope["id"],
      type,
      streamId: "platform-policy.document-pol_synthetic_setup" as Envelope["streamId"],
      streamVersion: version as Envelope["streamVersion"],
      globalPosition: String(version) as Envelope["globalPosition"],
      tenantId: "ten_synthetic" as Envelope["tenantId"],
      data: {
        documentId: "pol_synthetic_setup",
        policyKey: definition.policyKey,
        contextName: definition.contextName,
        schemaSummary: definition.schemaSummary,
        status: "active",
        value: definition.defaultValue,
        effectiveFrom: new Date(due - 86_400_000 + version * 1000).toISOString(),
        effectiveUntil,
        actorUserId: "usr_synthetic_controller",
      },
      timing: { occurredAt: at, recordedAt: at },
      audit: {
        performedByUserId: "usr_synthetic_controller" as Envelope["audit"]["performedByUserId"],
        forAccountId: target.accountId as Envelope["audit"]["forAccountId"],
      },
      metadata: {},
      trace: {},
    });
  };
  return {
    runner,
    cycle,
    writes,
    transport,
    health,
    idle,
    barriers,
    publish,
    controlPlane,
    firstReadStarted: firstReadStarted.promise,
  };
}

it.each(["current", "attention-required", "disconnected"] as const)(
  "does not mask the exact due tick: %s",
  async (mode) => {
    const f = await fixture({ disconnected: mode === "disconnected", changed: mode === "attention-required" });
    const active = mode !== "disconnected";
    vi.setSystemTime(due - 1);
    // Positive control: the real control plane advances an ordinary interval and refuses at D.
    const interval = { runnerName: "synthetic-interval-control", intervalMs: 60_000 };
    expect(await f.controlPlane.claimScheduledRunner(interval)).toBe(true);
    await expect(f.runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(f.writes).toEqual([]);
    expect(f.transport).not.toHaveBeenCalled();
    vi.setSystemTime(due);
    expect(await f.controlPlane.claimScheduledRunner(interval)).toBe(false);
    await expect(f.runner.runOnce()).resolves.toMatchObject({ processed: Number(active) });
    await expect(f.runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(f.writes).toEqual(active ? ["claim", "settle"] : []);
    expect(f.transport).toHaveBeenCalledTimes(active ? 4 : 0);
    expect(f.cycle.eligibility).toEqual(active ? expect.objectContaining({ result: mode }) : null);
  },
);

it.each(["fast", "slow"] as const)("settles a %s read inside the actual worker idle limit", async (mode) => {
  const slow = mode === "slow";
  const f = await fixture({ delay: slow ? 16_000 : 1_000 });
  const pending = f.runner.runOnce();
  await Promise.race([
    f.firstReadStarted,
    pending.then(() => {
      throw new Error("Claim did not reach transport");
    }),
  ]);
  await vi.advanceTimersByTimeAsync(slow ? 16_000 : 1_000);
  await expect(pending).resolves.toMatchObject({ processed: 1 });
  expect(f.transport).toHaveBeenCalledTimes(slow ? 1 : 4);
  const signals = new Set(f.transport.mock.calls.map(([, options]) => options!.signal));
  expect(signals.size).toBe(1);
  const [signal] = signals;
  expect(signal!.aborted).toBe(slow);
  const complete = new Date(Date.parse((f.cycle.eligibility as { observedAt: string }).observedAt));
  expect(complete.getTime() - due).toBe(slow ? 10_000 : 1_000);
  expect(f.idle - (complete.getTime() - due)).toBeGreaterThanOrEqual(5_000);
  expect(f.cycle.due_at.getTime()).toBe(complete.getTime() + (slow ? 60_000 : 86_400_000));
  expect(append).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({
      events: [
        expect.objectContaining({
          payload: expect.objectContaining({ result: slow ? "unknown" : "current", eligible: !slow }),
        }),
      ],
    }),
  );
  expect(f.health).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcome: slow ? "failure" : "success" }),
    expect.anything(),
    append.mock.calls[0]![0],
  );
});

it.each([0, 2])("refreshes the mounted policy once per revision with spent attempt %i", async (attempt) => {
  const f = await fixture({ attempt });
  vi.setSystemTime(due - 1);
  for (const version of [1, 2, 2]) {
    await f.publish(version);
    await expect(f.runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(f.cycle).toMatchObject({
      attempt,
      policy_revision: JSON.stringify(["pol_synthetic_setup", String(version)]),
      schedule_generation: String(version + 1),
      due_at: new Date(due),
    });
  }
  expect(f.writes).toEqual(["revision", "revision"]);
  expect(f.transport).not.toHaveBeenCalled();
  vi.setSystemTime(due);
  await expect(f.runner.runOnce()).resolves.toMatchObject({ processed: 1 });
  const sourceWorkId = createHash("sha256")
    .update(JSON.stringify(["ebay-seller-setup", target.connectionId, 1, '["pol_synthetic_setup","2"]', 3]))
    .digest("hex");
  expect(f.health).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sourceWorkId, sourceAttempt: attempt + 1 }),
    expect.anything(),
    expect.anything(),
  );
});

it.each(["beforeCredential", "afterCredential"] as const)(
  "fences an in-flight claim at %s without a refresh sweep",
  async (boundary) => {
    const f = await fixture();
    await f.publish(1);
    const arrived = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.barriers[boundary] = async () => {
      arrived.resolve();
      await resume.promise;
    };
    const pending = f.runner.runOnce();
    await Promise.race([
      arrived.promise,
      pending.then(() => {
        throw new Error("Claim did not reach the barrier");
      }),
    ]);
    try {
      expect(f.transport).toHaveBeenCalledTimes(boundary === "beforeCredential" ? 0 : 4);
      await f.publish(2);
    } finally {
      resume.resolve();
    }
    await expect(pending).resolves.toMatchObject({ processed: 0 });
    expect(f.transport).toHaveBeenCalledTimes(boundary === "beforeCredential" ? 0 : 4);
    expect(append).not.toHaveBeenCalled();
    expect(f.health).not.toHaveBeenCalled();
    expect(f.cycle).toMatchObject({ attempt: 1, due_at: new Date(due), schedule_generation: "2", eligibility: null });
    await expect(f.runner.runOnce()).resolves.toMatchObject({ processed: 0 });
    expect(f.cycle).toMatchObject({
      attempt: 1,
      due_at: new Date(due),
      schedule_generation: "3",
      lease_until: new Date(due + 60_000),
    });
  },
);

it("does not start another read when the projected policy window ends in flight", async () => {
  const f = await fixture({ delay: 1_000 });
  await f.publish(1, new Date(due + 500).toISOString());
  const pending = f.runner.runOnce();
  await Promise.race([
    f.firstReadStarted,
    pending.then(() => {
      throw new Error("Claim did not reach transport");
    }),
  ]);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(pending).resolves.toMatchObject({ processed: 0 });
  expect(f.transport).toHaveBeenCalledTimes(1);
  expect(append).not.toHaveBeenCalled();
  expect(f.health).not.toHaveBeenCalled();
  await expect(f.runner.runOnce()).resolves.toMatchObject({ processed: 0 });
  expect(f.cycle).toMatchObject({
    policy_revision: "fallback",
    schedule_generation: "3",
    attempt: 1,
    due_at: new Date(due),
  });
});
