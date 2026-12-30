import { describe, expect, it, vi } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  drainContextRuntime,
  drainLocalProjectionHandlerSets,
  SCHEMA_MIGRATIONS_TABLE,
  seedProfilesOverlap,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import { nativeHostReferenceProjectionGroup } from "@chase-sets/discovery/test-support";
import { withoutNativeHostProjections } from "@chase-sets/platform-runtime/native-host-projections";
import { module as catalogModule } from "@chase-sets/catalog";
import { catalogSeedIds, representativeProductContentsScenario } from "@chase-sets/catalog-seed";
import { module as identityModule } from "@chase-sets/identity";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import {
  productionLikeDataProfiles,
  nonProductionDataProfiles,
  representativeCommerceStateDataProfiles,
  seedApiHostIfEmpty,
  createApiHost,
  createProjectionGroupLeasePort,
  type ApiHostRuntime,
} from "@chase-sets/platform-runtime/api";
import { bootstrapPlatformControlPlane, type PlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { publicPolicyValueKeys } from "@chase-sets/public-presence/server";
import {
  settlementPayoutFeePolicy,
  walletAdjustmentLimitsPolicy,
  type SettlementServices,
} from "@chase-sets/settlement/server";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createPostgresEventStore, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { AppendToStreamInput } from "@chase-sets/event-core/storage";
import {
  assembleProductMeasurePublication,
  parseProductMeasurePublicationPart,
  productMeasurePublicationCompleted,
  productMeasurePublicationPartRecorded,
  type ProductMeasureSnapshot,
} from "@chase-sets/product-measures";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import type { PlatformApiContextName } from "../src/config";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";
import { apiContextRegistry } from "../src/context-registry";
import {
  runRepresentativeCommerceState,
  syncRepresentativeProjection,
  drainRepresentativeProjections,
} from "../src/representative-commerce-state";
import { syncBootstrapProjectionGroups } from "../src/bootstrap";
import {
  appendTargetItem,
  createRecordingControlPlane,
  createTargetRegistry,
  deferred,
  holdTargetLease,
  readProjectedItems,
  readTargetCheckpoint,
  readTargetLeases,
  TARGET_GROUP,
  TARGET_LEASE_NAME,
  type TargetProjectionHooks,
} from "@chase-sets/platform-runtime/inline-seed-db-test-support";
import {
  createPlatformApiBootstrapTestHarness,
  hasSettledWithin,
  holdSchemaBootstrapAdvisoryLock,
  listingPhotoStorage,
} from "./bootstrap-db-test-support";

const testProjectionGroupLeasePort = {
  runWithLease: async <T>(_group: unknown, _signal: AbortSignal | undefined, work: (context: never) => Promise<T>) =>
    work(undefined as never),
};
import type { PlatformApiTestPools } from "./bootstrap-db-test-support";

// No native Discovery host runs here; drain every other group, as the seed drain leaves the host's to it.
function drainWithoutNativeHost<
  T extends Parameters<typeof withoutNativeHostProjections>[0] & Parameters<typeof drainContextRuntime>[0],
>(runtime: T) {
  return drainContextRuntime(withoutNativeHostProjections(runtime));
}

type DirectCaller = "admin" | "representative" | "all-groups";

async function directLeaseFixture() {
  const targetPools = { platform: pools.control, target: pools.identity };
  await bootstrapPlatformControlPlane(targetPools.platform);
  await bootstrapContextDatabase(createTargetRegistry({})[0]!.module, targetPools.target);
  const plane = createRecordingControlPlane(targetPools.platform);
  const runtime = (hooks: TargetProjectionHooks = {}, revision = 1) =>
    createApiHost(createTargetRegistry(hooks, revision), "platform-api", { pools: targetPools });
  const port = createProjectionGroupLeasePort(plane.recording, "platform-api");
  await appendTargetItem(targetPools, "item-1");
  await syncBootstrapProjectionGroups(runtime(), "target", port);
  const checkpoint = await readTargetCheckpoint(targetPools);
  await appendTargetItem(targetPools, "item-2");
  plane.trace.length = 0;
  return { targetPools, plane, runtime, port, checkpoint };
}

function runDirectCaller(
  caller: DirectCaller,
  runtime: ApiHostRuntime,
  controlPlane: PlatformControlPlane,
  timeoutMs = 600_000,
): Promise<void> {
  const port = createProjectionGroupLeasePort(controlPlane, "platform-api");
  if (caller === "admin") return syncBootstrapProjectionGroups(runtime, "target", port, timeoutMs);
  if (caller === "representative") return syncRepresentativeProjection(runtime, port, "target", "items", { timeoutMs });
  return drainRepresentativeProjections(runtime, port);
}

async function expectDirectContention(caller: DirectCaller, holderOwner?: string) {
  const fixture = await directLeaseFixture();
  const { targetPools, plane, runtime, port, checkpoint } = fixture;
  const held = deferred();
  const yieldGate = deferred();
  const holder = holderOwner ? await holdTargetLease(plane.controlPlane, holderOwner) : undefined;
  const sameHost = holder
    ? undefined
    : port.runWithLease(TARGET_GROUP, undefined, async () => {
        held.resolve();
        await yieldGate.promise;
      });
  if (sameHost) await held.promise;
  const resets = vi.fn(async (db: PgQueryable) => {
    await db.query("DELETE FROM projected_items");
  });
  const run = runDirectCaller(caller, runtime({ onReset: resets }, 2), plane.recording);
  // Attach a handler before inspecting the blocked work, including when a mutant rejects early.
  const outcome = run.then(
    () => null,
    (error: unknown) => error,
  );
  try {
    await vi.waitFor(() => expect(plane.seedAttempts()).toBeGreaterThanOrEqual(sameHost ? 3 : 2), { timeout: 20_000 });
    expect(resets).not.toHaveBeenCalled();
    expect(await readProjectedItems(targetPools)).toEqual(["item-1"]);
    expect(await readTargetCheckpoint(targetPools)).toEqual(checkpoint);
    const acquired = plane.trace.filter((entry) => entry.operation === "acquired");
    expect(acquired).toHaveLength(sameHost ? 1 : 0);
    if (sameHost) {
      const missed = plane.trace.find((entry) => entry.operation === "missed")!;
      expect(missed.ownerId).not.toBe(acquired[0]!.ownerId);
    }
  } finally {
    yieldGate.resolve();
    await sameHost;
    await holder?.release();
    await outcome;
  }
  await expect(run).resolves.toBeUndefined();
  expect(await readProjectedItems(targetPools)).toEqual(["item-1", "item-2"]);
  expect(await readTargetLeases(plane.controlPlane)).toEqual([]);
}

const measureAppendTrace = vi.hoisted(() => ({ inputs: null as AppendToStreamInput[] | null }));
vi.mock("@chase-sets/event-core-postgres", async (importOriginal) => {
  const original = await importOriginal<typeof import("@chase-sets/event-core-postgres")>();
  return {
    ...original,
    createPostgresEventStore: (...args: Parameters<typeof original.createPostgresEventStore>) => {
      const store = original.createPostgresEventStore(...args);
      return {
        ...store,
        appendToStream: async (input: AppendToStreamInput) => {
          measureAppendTrace.inputs?.push(input);
          return store.appendToStream(input);
        },
      };
    },
  };
});

const identityApiContextRegistry = apiContextRegistry.filter((context) => context.contextName === "identity");
const retainedRepresentativeAccount = {
  accountId: "acc_repr_staging_collector_account" as AccountId,
  userId: "usr_repr_staging_collector_user",
  contactMethodId: "ctm_repr_staging_collector_email",
  shippingAddressId: "adr_repr_staging_collector_home",
  name: "Staging Collector",
  accountType: "personal",
  displayName: "Staging Collector",
  primaryEmail: "staging-collector@chasesets.test",
  givenName: "Staging",
  familyName: "Collector",
} as const;
type RepresentativeAccountProfile = Readonly<{
  accountId: AccountId;
  name: string;
  accountType: "personal" | "business" | "enterprise";
  displayName: string;
}>;

let databaseUrls: Readonly<Record<PlatformApiContextName, string>>;
let pools: PlatformApiTestPools;
createPlatformApiBootstrapTestHarness("platform_api_bootstrap_production_reconciliation", (state) => {
  databaseUrls = state.databaseUrls;
  pools = state.pools;
});

function createIdentitySeedHost(pools: PlatformApiTestPools) {
  const runtime = createPlatformApiHost({
    runtimeProfile: "public",
    pools,
    hostPorts: {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
      listingPhotoStorage,
    },
  });

  return {
    ...runtime,
    mountedContexts: runtime.mountedContexts.filter((context) => context.contextName === "identity"),
  };
}

async function countRepresentativeAccountCreatedEvents(
  pool: PlatformApiTestPools["identity"],
  accountId?: string,
): Promise<number> {
  const result = await pool.query<Readonly<{ count: string }>>(
    `SELECT COUNT(*) AS count
     FROM event_store_events
     WHERE event_type = 'identity.account.created'
       AND ($1::text IS NULL OR stream_id = 'identity.account-' || $1)`,
    [accountId ?? null],
  );

  return Number(result.rows[0]?.count ?? 0);
}

async function countRepresentativeIdentityCreationEvents(
  pool: PlatformApiTestPools["identity"],
): Promise<Readonly<Record<string, number>>> {
  const eventTypes = [
    "identity.account.created",
    "identity.user.created",
    "identity.membership.granted",
    "identity.consent.recorded",
    "identity.shipping-address.added",
  ] as const;
  const result = await pool.query<Readonly<{ event_type: string; count: string }>>(
    `SELECT event_type, COUNT(*) AS count
     FROM event_store_events
     WHERE event_type = ANY($1::text[])
     GROUP BY event_type`,
    [eventTypes],
  );
  const counts = Object.fromEntries(eventTypes.map((eventType) => [eventType, 0]));
  for (const row of result.rows) {
    counts[row.event_type] = Number(row.count);
  }
  return counts;
}

async function countCreationEvents(
  pool: PlatformApiTestPools[PlatformApiContextName],
  eventType: string,
): Promise<Readonly<{ eventCount: number; streamCount: number }>> {
  const result = await pool.query<Readonly<{ event_count: string; stream_count: string }>>(
    `SELECT COUNT(*) AS event_count, COUNT(DISTINCT stream_id) AS stream_count
     FROM event_store_events
     WHERE event_type = $1`,
    [eventType],
  );
  return {
    eventCount: Number(result.rows[0]?.event_count ?? 0),
    streamCount: Number(result.rows[0]?.stream_count ?? 0),
  };
}

async function representativeParticipantIdentities(
  pools: PlatformApiTestPools,
): Promise<Readonly<{ sellerAccountIds: readonly string[]; buyerAccountIds: readonly string[] }>> {
  const [listings, offers] = await Promise.all([
    pools.marketplace.query<Readonly<{ account_id: string }>>(
      `SELECT DISTINCT account_id
       FROM marketplace_listing_pages
       WHERE listing_id LIKE 'lst$_repr$_%' ESCAPE '$'
       ORDER BY account_id`,
    ),
    pools.marketplace.query<Readonly<{ buyer_account_id: string }>>(
      `SELECT DISTINCT buyer_account_id
       FROM marketplace_offer_pages
       WHERE offer_id LIKE 'off$_repr$_%' ESCAPE '$'
       ORDER BY buyer_account_id`,
    ),
  ]);
  return {
    sellerAccountIds: listings.rows.map((row) => row.account_id),
    buyerAccountIds: offers.rows.map((row) => row.buyer_account_id),
  };
}

async function ensureRepresentativeProductContentsTestMeasureProfile(
  runtime: ReturnType<typeof createPlatformApiHost>,
): Promise<void> {
  const catalogServices = runtime.services.catalog as ReturnType<typeof catalogModule.createServices>;
  await catalogServices.productMeasureProfiles.seedProfiles(
    [
      {
        profileId: "pmp_representative_commerce_resume_test_card",
        // The key is written into every Product's measureVersion. The 85-Product publication case needs that length to
        // stay larger than one event.
        key: "representative-commerce-resume-test-card-profile",
        name: "Representative commerce resume test card",
        matchBlueprintId: catalogSeedIds.blueprints.pokemonCardSingle,
        precedence: 5,
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.012,
        unitWeightOunces: 0.064,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        confidence: "conservative-estimate",
      },
    ],
    {
      tenantId: "tnt_catalog",
      audit: { performedByUserId: "usr_catalog_bootstrap", forAccountId: "acc_catalog_bootstrap" },
      trace: {},
    } as never,
  );
}

async function appendRepresentativeAccountCreatedEvent(
  runtime: ReturnType<typeof createIdentitySeedHost>,
  profile: RepresentativeAccountProfile,
): Promise<void> {
  const identityServices = runtime.services.identity as ReturnType<typeof identityModule.createServices>;
  await identityServices.accounts.commandHandler({
    streamId: `identity.account-${profile.accountId}`,
    command: {
      type: "CreateAccount",
      ...profile,
    },
    context: {
      tenantId: "tnt_identity",
      audit: {
        performedByUserId: "usr_identity_bootstrap",
        forAccountId: "acc_identity_bootstrap",
      },
      trace: {},
    } as never,
  });
}

async function runRepresentativeIdentitySeed(runtime: ReturnType<typeof createIdentitySeedHost>): Promise<void> {
  await seedApiHostIfEmpty(identityApiContextRegistry, "platform-api", runtime, {
    enabledDataProfiles: representativeCommerceStateDataProfiles,
    environmentName: "test",
    runtimeProfile: "public",
    projectionGroupLeasePort: testProjectionGroupLeasePort,
  });
}

describe("inline-seed-direct-lease", () => {
  it("inline-seed-direct-lease: admin waits for a worker before resetting or advancing", async () => {
    await expectDirectContention("admin", "platform-worker-1");
  });

  it("inline-seed-direct-lease: representative sync waits for a projection operation before resetting", async () => {
    await expectDirectContention("representative", "platform-worker-1:projection-operations");
  });

  it("inline-seed-direct-lease: all-group drain refuses live same-host reentry until release", async () => {
    await expectDirectContention("all-groups");
  });

  it("inline-seed-direct-lease: no-groups admin and all-group paths refuse ungrouped runners without writes", async () => {
    const { targetPools, plane, runtime, checkpoint } = await directLeaseFixture();
    const ungrouped = { ...runtime(), projectionGroups: [] };
    await expect(runDirectCaller("admin", ungrouped, plane.recording)).rejects.toThrow(/ungrouped subscriptions/);
    await expect(runDirectCaller("all-groups", ungrouped, plane.recording)).rejects.toThrow(/ungrouped subscriptions/);
    expect(plane.trace).toEqual([]);
    expect(await readProjectedItems(targetPools)).toEqual(["item-1"]);
    expect(await readTargetCheckpoint(targetPools)).toEqual(checkpoint);
  });

  it("inline-seed-direct-lease: admin miss times out and never acquires after the holder later expires", async () => {
    const { targetPools, plane, runtime, checkpoint } = await directLeaseFixture();
    const holder = await holdTargetLease(plane.controlPlane, "platform-worker-1", { ttlMs: 3_000 });
    await expect(runDirectCaller("admin", runtime({}, 2), plane.recording, 1_000)).rejects.toMatchObject({
      name: "SeedApiHostSubstepTimeoutError",
      code: "BOOTSTRAP_SEED_SUBSTEP_TIMEOUT",
    });
    const attempts = plane.seedAttempts();
    expect(attempts).toBeGreaterThanOrEqual(2);
    await vi.waitFor(
      async () => {
        const expired = await targetPools.platform.query(
          "SELECT 1 FROM platform_control_leases WHERE lease_name = $1 AND expires_at <= now()",
          [TARGET_LEASE_NAME],
        );
        expect(expired.rowCount).toBe(1);
      },
      { timeout: 5_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(plane.seedAttempts()).toBe(attempts);
    expect(await readProjectedItems(targetPools)).toEqual(["item-1"]);
    expect(await readTargetCheckpoint(targetPools)).toEqual(checkpoint);
    expect(await readTargetLeases(plane.controlPlane)).toEqual([
      { ownerId: holder.lease.ownerId, fencingToken: holder.lease.fencingToken },
    ]);
    await holder.release();
  });

  it("inline-seed-direct-lease: representative timeout awaits late acquisition and exact-token cleanup", async () => {
    const { targetPools, plane, runtime, checkpoint } = await directLeaseFixture();
    const acquiredGate = deferred();
    const returnGate = deferred();
    const delayed: PlatformControlPlane = {
      ...plane.recording,
      acquireLease: async (input) => {
        const lease = await plane.recording.acquireLease(input);
        acquiredGate.resolve();
        await returnGate.promise;
        return lease;
      },
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let rejected = false;
      const run = runDirectCaller("representative", runtime({}, 2), delayed, 1_000).catch((error: unknown) => {
        rejected = true;
        throw error;
      });
      const assertion = expect(run).rejects.toThrow(
        "Representative commerce state step 'sync target.items' exceeded 1000ms",
      );
      await acquiredGate.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(rejected).toBe(false);
      returnGate.resolve();
      await assertion;
      const acquired = plane.trace.filter((entry) => entry.operation === "acquired");
      expect(acquired).toHaveLength(1);
      expect(plane.trace.filter((entry) => entry.operation === "released")).toEqual(
        acquired.map((entry) => ({ ...entry, operation: "released" })),
      );
      await vi.advanceTimersByTimeAsync(1_200);
      expect(plane.seedAttempts()).toBe(1);
      expect(await readTargetLeases(plane.controlPlane)).toEqual([]);
      expect(await readProjectedItems(targetPools)).toEqual(["item-1"]);
      expect(await readTargetCheckpoint(targetPools)).toEqual(checkpoint);
    } finally {
      returnGate.resolve();
      vi.useRealTimers();
    }
  });

  async function expectDirectRenewalLoss(caller: "admin" | "all-groups") {
    const { targetPools, plane, runtime, checkpoint } = await directLeaseFixture();
    let thief: Awaited<ReturnType<typeof holdTargetLease>> | undefined;
    const steal = async () => {
      await targetPools.platform.query(
        "UPDATE platform_control_leases SET expires_at = now() - interval '1 second' WHERE lease_name = $1",
        [TARGET_LEASE_NAME],
      );
      thief = await holdTargetLease(plane.controlPlane, "platform-worker-2");
      vi.advanceTimersByTime(30_000);
      await Promise.all(plane.renewals);
      await new Promise((resolve) => setImmediate(resolve));
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const hooks: TargetProjectionHooks =
        caller === "admin"
          ? {
              onReset: async (db) => {
                await db.query("DELETE FROM projected_items");
                await steal();
              },
            }
          : {
              beforeProject: async (itemId) => {
                if (itemId === "item-2") await steal();
              },
            };
      await expect(
        runDirectCaller(caller, runtime(hooks, caller === "admin" ? 2 : 1), plane.recording),
      ).rejects.toThrow(`Lost lease '${TARGET_LEASE_NAME}'.`);
      expect(plane.trace).toContainEqual(expect.objectContaining({ operation: "renewal-refused" }));
      const acquired = plane.trace.filter((entry) => entry.operation === "acquired");
      expect(acquired).toHaveLength(1);
      expect(plane.trace.filter((entry) => entry.operation === "released")).toEqual(
        acquired.map((entry) => ({ ...entry, operation: "released" })),
      );
      expect(await readProjectedItems(targetPools)).toEqual(["item-1"]);
      expect(await readTargetCheckpoint(targetPools)).toEqual(checkpoint);
      expect(await readTargetLeases(plane.controlPlane)).toEqual([
        { ownerId: "platform-worker-2", fencingToken: thief!.lease.fencingToken },
      ]);
    } finally {
      vi.useRealTimers();
      await thief?.release();
    }
  }

  it("inline-seed-direct-lease: admin renewal loss rolls back reset and releases only its exact token", async () => {
    await expectDirectRenewalLoss("admin");
  });

  it("inline-seed-direct-lease: all-group renewal loss rolls back drain and preserves the successor lease", async () => {
    await expectDirectRenewalLoss("all-groups");
  });
});

describe("platform api bootstrap production reconciliation", () => {
  it("payout-fee-console-and-resolve bootstraps every whitelisted value in the production landing profile", async () => {
    const landingPools = createPlatformApiPools({
      runtimeProfile: "landing",
      sharedDatabaseUrl: null,
      contextDatabaseUrls: databaseUrls,
      port: 6184,
    });

    try {
      const runtime = createPlatformApiHost({
        runtimeProfile: "landing",
        pools: landingPools,
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: createFakePaymentProcessorGateway(),
          listingPhotoStorage,
        },
      });
      const bootstrapOptions = {
        enabledDataProfiles: productionLikeDataProfiles,
        environmentName: "production",
        runtimeProfile: "landing",
        projectionGroupLeasePort: testProjectionGroupLeasePort,
      } as const;
      const settlementContext = runtime.mountedContexts.find((context) => context.contextName === "settlement");
      if (!settlementContext) throw new Error("Expected Settlement to be mounted in the landing profile.");
      await bootstrapContextDatabase(settlementContext.module, settlementContext.pool);

      const platformAdmin: ResolvedActor = {
        sessionId: "ses_payout_fee_policy_admin",
        tenantId: "tnt_platform",
        userId: "usr_payout_fee_policy_admin",
        accountId: "acc_payout_fee_policy_admin",
        membershipId: "mem_payout_fee_policy_admin",
        roleKey: "platform-admin",
        permissions: ["platform-policy.view", "platform-policy.manage"],
      };
      const app = buildPlatformApiApp(runtime, {
        runtimeProfile: "landing",
        resolveActor: async () => platformAdmin,
      });
      const settlementServices = runtime.services.settlement as SettlementServices;

      await expect(
        settlementServices.policies.resolvePolicy(settlementPayoutFeePolicy, { at: "2026-09-10T12:00:00.000Z" }),
      ).resolves.toMatchObject({
        source: "fallback",
        documentId: null,
        value: settlementPayoutFeePolicy.defaultValue,
      });

      const fallbackDetailResponse = await app.request("/api/platform/policy-console/settlement.payout-fee");
      expect(fallbackDetailResponse.status).toBe(200);
      await expect(fallbackDetailResponse.json()).resolves.toMatchObject({
        policyKey: "settlement.payout-fee",
        current: { source: "fallback", documentId: null, value: settlementPayoutFeePolicy.defaultValue },
      });

      const invalidRevision = await app.request("/api/platform/policy-console/settlement.payout-fee/revisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          value: {
            label: "Invalid payout fee",
            percentageBps: 1001,
            fixedAmount: "0.30",
            firstPayoutOfMonthFixedAmount: "0.50",
          },
          status: "active",
          effectiveFrom: "2026-01-01T00:00:00.000Z",
        }),
      });
      expect(invalidRevision.status).toBe(400);

      expect(runtime.mountedContexts.map(({ contextName, mountRole }) => [contextName, mountRole])).toEqual(
        expect.arrayContaining([
          ["commercial-terms", "source-only"],
          ["settlement", "source-only"],
        ]),
      );

      await seedApiHostIfEmpty(apiContextRegistry, "platform-api", runtime, bootstrapOptions);
      await seedApiHostIfEmpty(apiContextRegistry, "platform-api", runtime, {
        ...bootstrapOptions,
        enabledDataProfiles: ["critical-bootstrap"],
      });

      const response = await app.request("/api/public-presence/policy-values");
      const body = (await response.json()) as { values: Readonly<Record<string, unknown>> };

      expect(response.status).toBe(200);
      expect(Object.keys(body.values).sort()).toEqual([...publicPolicyValueKeys].sort());
      expect(body.values).toMatchObject({
        "settlement.payout-fee.bps": { value: 25 },
        "settlement.payout-fee.fixed": { value: "0.25", currency: "USD" },
        "settlement.payout-fee.monthly": { value: "0.00", currency: "USD" },
      });

      for (const [contextName, policyKeys] of [
        [
          "commercial-terms",
          ["commercial-terms.marketplace-sales-fee-schedule", "commercial-terms.checkout-processing-fee"],
        ],
        ["settlement", ["settlement.clearance-window", "settlement.payout-bounds", "settlement.payout-fee"]],
      ] as const) {
        const result = await landingPools[contextName].query<Readonly<{ policy_key: string; count: string }>>(
          `SELECT policy_key, COUNT(*) AS count
             FROM platform_policy_documents
            WHERE policy_key = ANY($1::text[])
              AND status = 'active'
            GROUP BY policy_key
            ORDER BY policy_key`,
          [policyKeys],
        );
        expect(result.rows.map(({ policy_key, count }) => [policy_key, Number(count)])).toEqual(
          [...policyKeys].sort().map((policyKey) => [policyKey, 1]),
        );
      }

      const seededPayoutFee = await landingPools.settlement.query<Readonly<{ value: unknown }>>(
        `SELECT value
           FROM platform_policy_documents
          WHERE policy_key = 'settlement.payout-fee'
            AND status = 'active'`,
      );
      expect(seededPayoutFee.rows).toEqual([{ value: settlementPayoutFeePolicy.defaultValue }]);

      const listResponse = await app.request("/api/platform/policy-console");
      expect(listResponse.status).toBe(200);
      const listBody = (await listResponse.json()) as {
        items: readonly { policyKey: string; status: string; value: unknown }[];
      };
      expect(listBody.items).toContainEqual(
        expect.objectContaining({
          policyKey: "settlement.payout-fee",
          status: "active",
          value: settlementPayoutFeePolicy.defaultValue,
        }),
      );

      const revisedValue = {
        label: "Revised payout fee",
        percentageBps: 30,
        fixedAmount: "0.30",
        firstPayoutOfMonthFixedAmount: "0.50",
      };
      const revisionResponse = await app.request("/api/platform/policy-console/settlement.payout-fee/revisions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          value: revisedValue,
          status: "active",
          effectiveFrom: "2026-01-01T00:00:00.000Z",
        }),
      });
      expect(revisionResponse.status).toBe(201);
      await expect(revisionResponse.json()).resolves.toMatchObject({ version: 2, scheduled: false });

      await drainLocalProjectionHandlerSets(
        "settlement",
        landingPools.settlement,
        settlementServices.policies.projectors,
      );
      await expect(
        settlementServices.policies.resolvePolicy(settlementPayoutFeePolicy, { at: "2026-09-10T12:00:00.000Z" }),
      ).resolves.toMatchObject({
        source: "policy",
        documentId: expect.stringMatching(/^pol_/),
        value: revisedValue,
      });

      const detailResponse = await app.request("/api/platform/policy-console/settlement.payout-fee");
      expect(detailResponse.status).toBe(200);
      await expect(detailResponse.json()).resolves.toMatchObject({
        policyKey: "settlement.payout-fee",
        current: { source: "policy", value: revisedValue },
      });

      const revisedPublicResponse = await app.request("/api/public-presence/policy-values");
      expect(revisedPublicResponse.status).toBe(200);
      await expect(revisedPublicResponse.json()).resolves.toMatchObject({
        values: {
          "settlement.payout-fee.bps": { value: 30 },
          "settlement.payout-fee.fixed": { value: "0.30", currency: "USD" },
          "settlement.payout-fee.monthly": { value: "0.50", currency: "USD" },
        },
      });

      // The Wallet Adjustment limits policy has no route of its own: the console is its only authoring path.
      const limitsPolicyKey = walletAdjustmentLimitsPolicy.policyKey;
      const listPolicyConsoleItems = async () => {
        const consoleResponse = await app.request("/api/platform/policy-console");
        expect(consoleResponse.status).toBe(200);
        return ((await consoleResponse.json()) as typeof listBody).items;
      };
      await expect(settlementServices.walletAdjustments.resolveLimits()).resolves.toEqual(
        walletAdjustmentLimitsPolicy.defaultValue,
      );
      expect(await listPolicyConsoleItems()).toContainEqual(
        expect.objectContaining({
          policyKey: limitsPolicyKey,
          status: "fallback",
          value: walletAdjustmentLimitsPolicy.defaultValue,
        }),
      );

      const haltedLimits = { ...walletAdjustmentLimitsPolicy.defaultValue, haltNewActions: true };
      const limitsRevisionResponse = await app.request(`/api/platform/policy-console/${limitsPolicyKey}/revisions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          value: haltedLimits,
          status: "active",
          effectiveFrom: "2026-01-01T00:00:00.000Z",
        }),
      });
      expect(limitsRevisionResponse.status).toBe(201);
      await expect(limitsRevisionResponse.json()).resolves.toMatchObject({ version: 1, scheduled: false });

      await drainLocalProjectionHandlerSets(
        "settlement",
        landingPools.settlement,
        settlementServices.policies.projectors,
      );
      expect(await listPolicyConsoleItems()).toContainEqual(
        expect.objectContaining({ policyKey: limitsPolicyKey, status: "active", value: haltedLimits }),
      );
      await expect(settlementServices.walletAdjustments.resolveLimits()).resolves.toEqual(haltedLimits);
    } finally {
      await closePlatformApiPools(landingPools);
    }
  }, 120_000);

  it("reconciles a queued active public bootstrap after its predecessor fails with partial Commercial Terms history", async () => {
    const queuedPools = createPlatformApiPools({
      runtimeProfile: "public",
      sharedDatabaseUrl: null,
      contextDatabaseUrls: databaseUrls,
      port: 6185,
    });
    const predecessorRuntime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const queuedRuntime = createPlatformApiHost({
      runtimeProfile: "public",
      pools: queuedPools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const commercialTermsContext = predecessorRuntime.mountedContexts.find(
      (context) => context.contextName === "commercial-terms",
    );
    if (!commercialTermsContext?.module.seed) {
      throw new Error("Expected a seeded active Commercial Terms context in the public runtime.");
    }
    expect(commercialTermsContext.mountRole).toBe("active");

    await bootstrapContextDatabase(commercialTermsContext.module, commercialTermsContext.pool);
    await commercialTermsContext.module.seed(commercialTermsContext.pool, commercialTermsContext.services, {
      enabledDataProfiles: ["scenario-seed"],
      environmentName: "test",
    });

    const legacyEventsBeforeBootstrap = await pools["commercial-terms"].query<Readonly<{ count: string }>>(
      `SELECT COUNT(*) AS count
       FROM event_store_events
       WHERE stream_id LIKE 'commercial-terms.%'`,
    );
    const criticalPoliciesBeforeBootstrap = await pools["commercial-terms"].query<Readonly<{ count: string }>>(
      `SELECT COUNT(*) AS count
       FROM platform_policy_documents
       WHERE policy_key = ANY($1::text[])
         AND status = 'active'`,
      [["commercial-terms.marketplace-sales-fee-schedule", "commercial-terms.checkout-processing-fee"]],
    );
    expect(Number(legacyEventsBeforeBootstrap.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(criticalPoliciesBeforeBootstrap.rows[0]?.count ?? 0)).toBe(0);

    let signalPredecessorSeedReached: () => void = () => undefined;
    const predecessorSeedReached = new Promise<void>((resolve) => {
      signalPredecessorSeedReached = resolve;
    });
    let failPredecessorSeed: () => void = () => undefined;
    const predecessorMayFail = new Promise<void>((resolve) => {
      failPredecessorSeed = resolve;
    });
    const failingPredecessorRuntime = {
      ...predecessorRuntime,
      mountedContexts: predecessorRuntime.mountedContexts.map((context) => {
        if (context.contextName !== "commercial-terms") return context;
        return {
          ...context,
          module: {
            ...context.module,
            seed: async () => {
              signalPredecessorSeedReached();
              await predecessorMayFail;
              throw new Error("test-only predecessor failed before critical policy convergence");
            },
          },
        };
      }),
    } satisfies typeof predecessorRuntime;
    const bootstrapOptions = {
      enabledDataProfiles: productionLikeDataProfiles,
      environmentName: "production",
      runtimeProfile: "public",
      projectionGroupLeasePort: testProjectionGroupLeasePort,
      schemaBootstrap: {
        lockAcquisitionTimeoutMs: 120_000,
        lockTimeoutMs: 50,
        lockTimeoutRetryBudgetMs: 1_000,
        lockTimeoutRetryBaseDelayMs: 25,
        lockTimeoutRetryMaxDelayMs: 50,
        lockTimeoutRetryJitterMs: 0,
      },
    } as const;
    const predecessorBootstrap = seedApiHostIfEmpty(
      apiContextRegistry,
      "platform-api",
      failingPredecessorRuntime,
      bootstrapOptions,
    );
    await predecessorSeedReached;
    const queuedBootstrap = seedApiHostIfEmpty(apiContextRegistry, "platform-api", queuedRuntime, bootstrapOptions);

    try {
      await expect(hasSettledWithin(queuedBootstrap, 100)).resolves.toBe(false);
      failPredecessorSeed();
      await expect(predecessorBootstrap).rejects.toThrow(
        "test-only predecessor failed before critical policy convergence",
      );
      await expect(queuedBootstrap).resolves.toBeUndefined();

      for (const [contextName, policyKeys] of [
        [
          "commercial-terms",
          ["commercial-terms.marketplace-sales-fee-schedule", "commercial-terms.checkout-processing-fee"],
        ],
        ["settlement", ["settlement.clearance-window", "settlement.payout-bounds", "settlement.payout-fee"]],
      ] as const) {
        const result = await queuedPools[contextName].query<Readonly<{ policy_key: string; count: string }>>(
          `SELECT policy_key, COUNT(*) AS count
           FROM platform_policy_documents
           WHERE policy_key = ANY($1::text[])
             AND status = 'active'
           GROUP BY policy_key
           ORDER BY policy_key`,
          [policyKeys],
        );
        expect(result.rows.map(({ policy_key, count }) => [policy_key, Number(count)])).toEqual(
          [...policyKeys].sort().map((policyKey) => [policyKey, 1]),
        );
      }

      const app = buildPlatformApiApp(queuedRuntime, { runtimeProfile: "public" });
      const response = await app.request("/api/public-presence/policy-values");
      const body = (await response.json()) as { values: Readonly<Record<string, unknown>> };
      expect(response.status).toBe(200);
      expect(Object.keys(body.values).sort()).toEqual([...publicPolicyValueKeys].sort());

      await expect(
        seedApiHostIfEmpty(apiContextRegistry, "platform-api", queuedRuntime, bootstrapOptions),
      ).resolves.toBeUndefined();
      const dayAfterPolicies = await queuedPools["commercial-terms"].query<
        Readonly<{ policy_key: string; count: string }>
      >(
        `SELECT policy_key, COUNT(*) AS count
         FROM platform_policy_documents
         WHERE policy_key = ANY($1::text[])
           AND status = 'active'
         GROUP BY policy_key
         ORDER BY policy_key`,
        [["commercial-terms.marketplace-sales-fee-schedule", "commercial-terms.checkout-processing-fee"]],
      );
      expect(dayAfterPolicies.rows.map(({ policy_key, count }) => [policy_key, Number(count)])).toEqual([
        ["commercial-terms.checkout-processing-fee", 1],
        ["commercial-terms.marketplace-sales-fee-schedule", 1],
      ]);
    } finally {
      failPredecessorSeed();
      await Promise.allSettled([predecessorBootstrap, queuedBootstrap]);
      await closePlatformApiPools(queuedPools);
    }
  }, 240_000);

  it("serializes two concurrent full production-like API host bootstraps with a database advisory lock", async () => {
    const secondPools = createPlatformApiPools({
      runtimeProfile: "public",
      sharedDatabaseUrl: null,
      contextDatabaseUrls: databaseUrls,
      port: 6183,
    });
    const firstRuntime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const secondRuntime = createPlatformApiHost({
      runtimeProfile: "public",
      pools: secondPools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const unlockBootstrap = await holdSchemaBootstrapAdvisoryLock(firstRuntime.mountedContexts[0]!.pool as never);
    const schemaBootstrap = {
      lockAcquisitionTimeoutMs: 120_000,
      lockTimeoutMs: 50,
      lockTimeoutRetryBudgetMs: 1_000,
      lockTimeoutRetryBaseDelayMs: 25,
      lockTimeoutRetryMaxDelayMs: 50,
      lockTimeoutRetryJitterMs: 0,
    } as const;
    const firstBootstrap = seedApiHostIfEmpty(apiContextRegistry, "platform-api", firstRuntime, {
      enabledDataProfiles: productionLikeDataProfiles,
      environmentName: "staging",
      projectionGroupLeasePort: testProjectionGroupLeasePort,
      runtimeProfile: "public",
      schemaBootstrap,
    });
    const secondBootstrap = seedApiHostIfEmpty(apiContextRegistry, "platform-api", secondRuntime, {
      enabledDataProfiles: productionLikeDataProfiles,
      environmentName: "staging",
      projectionGroupLeasePort: testProjectionGroupLeasePort,
      runtimeProfile: "public",
      schemaBootstrap,
    });

    try {
      await expect(hasSettledWithin(Promise.allSettled([firstBootstrap, secondBootstrap]), 100)).resolves.toBe(false);
      await unlockBootstrap();

      await expect(Promise.all([firstBootstrap, secondBootstrap])).resolves.toEqual([undefined, undefined]);
    } finally {
      await unlockBootstrap();
      await Promise.allSettled([firstBootstrap, secondBootstrap]);
      await closePlatformApiPools(secondPools);
    }

    const migrations = await pools.catalog.query<Readonly<{ migration_count: string }>>(
      `SELECT COUNT(*) AS migration_count FROM ${SCHEMA_MIGRATIONS_TABLE}`,
    );
    expect(Number(migrations.rows[0]?.migration_count ?? 0)).toBeGreaterThan(0);

    // Neither production-like bootstrap published Product Measures or ran the Catalog reaction's catch-up.
    await expectCatalogReactionPublishesProductMeasures(firstRuntime);
  }, 240_000);

  it("limits and reconciles every production-like seed context against current-code state", async () => {
    const runtime = createPlatformApiHost({
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const bootstrapOptions = {
      enabledDataProfiles: productionLikeDataProfiles,
      environmentName: "staging",
      projectionGroupLeasePort: testProjectionGroupLeasePort,
    } as const;
    const reconciliationAttempts = new Map<string, number[]>();
    const productionSeedContextNames = runtime.mountedContexts
      .filter((context) => context.module.seed && seedProfilesOverlap(context.module.seedProfiles, bootstrapOptions))
      .map((context) => context.contextName);
    const probedRuntime = {
      ...runtime,
      mountedContexts: runtime.mountedContexts.map((context) => {
        const seed = context.module.seed;
        if (!seed || !productionSeedContextNames.includes(context.contextName)) {
          return context;
        }

        return {
          ...context,
          module: {
            ...context.module,
            seed: async (...args: Parameters<typeof seed>) => {
              const existingEvents = await context.pool.query<Readonly<{ count: string }>>(
                "SELECT COUNT(*) AS count FROM event_store_events",
              );
              const existingEventCount = Number(existingEvents.rows[0]?.count ?? 0);
              const attempts = reconciliationAttempts.get(context.contextName) ?? [];
              attempts.push(existingEventCount);
              reconciliationAttempts.set(context.contextName, attempts);
              await seed(...args);
            },
          },
        };
      }),
    } satisfies typeof runtime;

    expect(productionSeedContextNames.length).toBeGreaterThan(0);

    await expect(
      seedApiHostIfEmpty(apiContextRegistry, "platform-api", probedRuntime, bootstrapOptions),
    ).resolves.toBeUndefined();

    const identityAccounts = await pools.identity.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM identity_accounts",
    );
    const catalogItems = await pools.catalog.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM catalog_items",
    );
    const catalogBlueprintEvents = await pools.catalog.query<Readonly<{ count: string }>>(
      `SELECT COUNT(*) AS count
       FROM event_store_events
       WHERE event_type = 'catalog.blueprint.created'`,
    );
    const activeCatalogDisplayTemplates = await pools.catalog.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM catalog_display_templates WHERE status = 'active'",
    );
    const publishedMarketplaceSalesFeeScheduleEvents = await pools["commercial-terms"].query<
      Readonly<{ count: string }>
    >(
      `SELECT COUNT(*) AS count
       FROM event_store_events
       WHERE event_type = 'platform-policy.document.created'
         AND payload->>'policyKey' = 'commercial-terms.marketplace-sales-fee-schedule'`,
    );
    const commercialTermsAgreementEvents = await pools["commercial-terms"].query<Readonly<{ count: string }>>(
      `SELECT COUNT(*) AS count
       FROM event_store_events
       WHERE event_type IN ('commercial-terms.agreement.created', 'platform-policy.document.created')
         AND stream_id LIKE 'commercial-terms.agreement-%'`,
    );
    const marketplaceListings = await pools.marketplace.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM marketplace_listing_pages",
    );
    const reputationReviews = await pools.marketplace.query<Readonly<{ count: string }>>(
      "SELECT COUNT(*) AS count FROM marketplace_review_pages",
    );

    expect(Number(identityAccounts.rows[0]?.count ?? 0)).toBe(0);
    expect(Number(catalogItems.rows[0]?.count ?? 0)).toBe(0);
    expect(Number(catalogBlueprintEvents.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(activeCatalogDisplayTemplates.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    expect(Number(publishedMarketplaceSalesFeeScheduleEvents.rows[0]?.count ?? 0)).toBe(1);
    expect(Number(commercialTermsAgreementEvents.rows[0]?.count ?? 0)).toBe(0);
    expect(Number(marketplaceListings.rows[0]?.count ?? 0)).toBe(0);
    expect(Number(reputationReviews.rows[0]?.count ?? 0)).toBe(0);

    await drainWithoutNativeHost(runtime);
    await expect(
      seedApiHostIfEmpty(apiContextRegistry, "platform-api", probedRuntime, bootstrapOptions),
    ).resolves.toBeUndefined();

    expect([...reconciliationAttempts.keys()].sort()).toEqual([...productionSeedContextNames].sort());
    for (const contextName of productionSeedContextNames) {
      const attempts = reconciliationAttempts.get(contextName);
      expect(attempts, `${contextName} should seed once and reconcile once`).toHaveLength(2);
      expect(attempts?.[0], `${contextName} first boot should start empty`).toBe(0);
      expect(attempts?.[1], `${contextName} second boot should traverse not-empty reconciliation`).toBeGreaterThan(0);
    }

    // Negative control: make the first production-like seed reject only when its context events
    // already exist. The same host-level second boot must surface that reconciliation-hostile
    // validation instead of silently skipping the context.
    const hostileContextName = productionSeedContextNames[0]!;
    let hostileExistingEventCount = 0;
    const hostileRuntime = {
      ...runtime,
      mountedContexts: runtime.mountedContexts.map((context) => {
        if (context.contextName !== hostileContextName || !context.module.seed) {
          return context;
        }

        return {
          ...context,
          module: {
            ...context.module,
            seed: async () => {
              const existingEvents = await context.pool.query<Readonly<{ count: string }>>(
                "SELECT COUNT(*) AS count FROM event_store_events",
              );
              hostileExistingEventCount = Number(existingEvents.rows[0]?.count ?? 0);
              if (hostileExistingEventCount > 0) {
                throw new Error(`test-only reconciliation-hostile validation: ${context.contextName}`);
              }
            },
          },
        };
      }),
    } satisfies typeof runtime;

    await expect(
      seedApiHostIfEmpty(apiContextRegistry, "platform-api", hostileRuntime, bootstrapOptions),
    ).rejects.toThrow(`test-only reconciliation-hostile validation: ${hostileContextName}`);
    expect(hostileExistingEventCount).toBeGreaterThan(0);
  }, 240_000);

  it("upgrades legacy published Display Templates through the not-empty Catalog reconciliation path", async () => {
    const runtime = createPlatformApiHost({
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const bootstrapOptions = {
      enabledDataProfiles: productionLikeDataProfiles,
      environmentName: "production",
      projectionGroupLeasePort: testProjectionGroupLeasePort,
    } as const;

    await seedApiHostIfEmpty(apiContextRegistry, "platform-api", runtime, bootstrapOptions);
    await drainWithoutNativeHost(runtime);

    // Recreate the long-lived production shape: both active card-scope Reference Types
    // predate additive seed attributes, while the active template projection still has
    // the old required-key set.
    const catalogServices = catalogModule.createServices(createProjectionAwarePool(pools.catalog), {});
    const referenceTypes = await pools.catalog.query<
      Readonly<{
        reference_type_id: string;
        key: string;
        name_i18n: unknown;
        description_i18n: unknown;
        attribute_keys: string[];
      }>
    >(
      `SELECT reference_type_id, key, name_i18n, description_i18n, attribute_keys
       FROM catalog_reference_types
       WHERE key = ANY($1::text[])
       ORDER BY key`,
      [["expansion", "set"]],
    );
    const expansion = referenceTypes.rows.find((row) => row.key === "expansion")!;
    for (const referenceType of referenceTypes.rows) {
      await catalogServices.referenceData.referenceTypeCommandHandler({
        streamId: `catalog.reference-type-${referenceType.reference_type_id}`,
        command: {
          type: "ReviseReferenceType",
          key: referenceType.key,
          name: referenceType.name_i18n as never,
          description: referenceType.description_i18n as never,
          attributeKeys: [
            ...referenceType.attribute_keys.filter((key) => key !== "printed-card-count"),
            `operator-owned-${referenceType.key}-attribute`,
          ],
        },
        context: {
          tenantId: "tnt_bootstrap-legacy" as never,
          audit: {
            performedByUserId: "usr_bootstrap-legacy" as never,
            forAccountId: "acc_bootstrap-legacy" as never,
          },
        },
      });
    }
    await drainLocalProjectionHandlerSets("catalog", pools.catalog, catalogServices.referenceData.projectors);

    // Production deploy 29662384117 found this stream durably blocked by a May connection-timeout
    // poison event. Its new Expansion revision was deferred without an application-ledger row,
    // while the unblocked Set revision applied and the shared projector checkpoint advanced.
    const expansionStreamId = `catalog.reference-type-${expansion.reference_type_id}`;
    const firstExpansionEvent = await pools.catalog.query<
      Readonly<{ event_id: string; event_type: string; global_position: string; stream_version: string }>
    >(
      `SELECT event_id, event_type, global_position, stream_version
       FROM event_store_events
       WHERE stream_id = $1
       ORDER BY stream_version
       LIMIT 1`,
      [expansionStreamId],
    );
    const firstBlocked = firstExpansionEvent.rows[0]!;
    await pools.catalog.query(
      `UPDATE event_subscription_applications
       SET status = 'poison',
           error_message = 'timeout exceeded when trying to connect',
           updated_at = now()
       WHERE projection_key = $1
         AND event_id = $2`,
      ["catalog-reference-data-projection:catalog:v1", firstBlocked.event_id],
    );
    await pools.catalog.query(
      `INSERT INTO event_projection_poison_events (
         projection_key,
         event_id,
         projection_name,
         projection_kind,
         target_context_name,
         source_context_name,
         projection_revision,
         subscription_version,
         stream_id,
         stream_version,
         event_type,
         global_position,
         failure_kind,
         error_message,
         error_stack,
         state,
         retry_count,
         first_seen_at,
         last_seen_at,
         resolved_at
       ) VALUES ($1, $2, 'catalog-reference-data-projection', 'subscription', 'catalog', 'catalog',
                 NULL, 1, $3, $4::bigint, $5, $6::bigint, 'poison',
                 'timeout exceeded when trying to connect', NULL, 'blocked', 0, now(), now(), NULL)`,
      [
        "catalog-reference-data-projection:catalog:v1",
        firstBlocked.event_id,
        expansionStreamId,
        firstBlocked.stream_version,
        firstBlocked.event_type,
        firstBlocked.global_position,
      ],
    );
    await pools.catalog.query(
      `INSERT INTO event_projection_blocked_streams (
         projection_key,
         stream_id,
         first_blocked_global_position,
         first_blocked_stream_version,
         last_seen_global_position,
         deferred_event_count,
         state,
         updated_at
       ) VALUES ($1, $2, $3::bigint, $4::bigint, $3::bigint, 0, 'blocked', now())`,
      [
        "catalog-reference-data-projection:catalog:v1",
        expansionStreamId,
        firstBlocked.global_position,
        firstBlocked.stream_version,
      ],
    );

    await catalogServices.referenceData.referenceTypeCommandHandler({
      streamId: expansionStreamId,
      command: {
        type: "ReviseReferenceType",
        key: expansion.key,
        name: expansion.name_i18n as never,
        description: expansion.description_i18n as never,
        attributeKeys: [
          ...expansion.attribute_keys.filter((key) => key !== "printed-card-count"),
          "operator-owned-expansion-attribute",
          "deferred-operator-owned-attribute",
        ],
      },
      context: {
        tenantId: "tnt_bootstrap-deferred-operator" as never,
        audit: {
          performedByUserId: "usr_bootstrap-deferred-operator" as never,
          forAccountId: "acc_bootstrap-deferred-operator" as never,
        },
      },
    });
    await drainLocalProjectionHandlerSets("catalog", pools.catalog, catalogServices.referenceData.projectors);

    await pools.catalog.query(
      `UPDATE catalog_display_templates
       SET required_field_keys = $2::jsonb
       WHERE display_template_id = $1`,
      [
        catalogSeedIds.displayTemplates.pokemonSingleCardDefault,
        // The shape before rarity became optional, so the current seed must reconcile it.
        JSON.stringify(["card-name", "card-number", "expansion", "rarity"]),
      ],
    );

    // Negative control: authoring remains fail-closed until bootstrap reconciles the seed-owned dependency.
    await expect(
      catalogServices.displayTemplates.commandHandler({
        streamId: `catalog.display-template-${catalogSeedIds.displayTemplates.pokemonSingleCardDefault}`,
        command: {
          type: "ReviseDisplayTemplate",
          key: "pokemon-single-card-default",
          name: { defaultLocale: "en", values: { en: "Pokemon single card" } },
          target: { kind: "blueprint", id: catalogSeedIds.blueprints.pokemonCardSingle },
          priority: 10,
          titleTemplate: "{field.card-name} {field.card-number}[/{reference.expansion.attributes.printed-card-count}]",
          subtitleTemplate: "{reference.expansion.name} [{field.card-variant} ][{field.rarity}]",
        },
        context: {
          tenantId: "tnt_bootstrap-negative-control" as never,
          audit: {
            performedByUserId: "usr_bootstrap-negative-control" as never,
            forAccountId: "acc_bootstrap-negative-control" as never,
          },
        },
      }),
    ).rejects.toThrow("references undeclared attribute 'printed-card-count'");

    await expect(
      seedApiHostIfEmpty(apiContextRegistry, "platform-api", runtime, bootstrapOptions),
    ).resolves.toBeUndefined();

    const reconciledReferenceTypes = await pools.catalog.query<Readonly<{ key: string; attribute_keys: string[] }>>(
      `SELECT key, attribute_keys
       FROM catalog_reference_types
       WHERE key = ANY($1::text[])
       ORDER BY key`,
      [["expansion", "set"]],
    );
    const activeTemplate = await pools.catalog.query<Readonly<{ required_field_keys: string[]; status: string }>>(
      `SELECT required_field_keys, status
       FROM catalog_display_templates
       WHERE display_template_id = $1`,
      [catalogSeedIds.displayTemplates.pokemonSingleCardDefault],
    );
    const recoveredProjectionFailure = await pools.catalog.query<Readonly<{ state: string }>>(
      `SELECT state
       FROM event_projection_poison_events
       WHERE projection_key = 'catalog-reference-data-projection:catalog:v1'
         AND stream_id = $1`,
      [expansionStreamId],
    );
    const recoveredBlockedStream = await pools.catalog.query<Readonly<{ state: string }>>(
      `SELECT state
       FROM event_projection_blocked_streams
       WHERE projection_key = 'catalog-reference-data-projection:catalog:v1'
         AND stream_id = $1`,
      [expansionStreamId],
    );

    expect(reconciledReferenceTypes.rows).toHaveLength(2);
    for (const referenceType of reconciledReferenceTypes.rows) {
      expect(referenceType.attribute_keys).toContain("printed-card-count");
      expect(referenceType.attribute_keys).toContain(`operator-owned-${referenceType.key}-attribute`);
    }
    expect(reconciledReferenceTypes.rows.find((row) => row.key === "expansion")?.attribute_keys).toContain(
      "deferred-operator-owned-attribute",
    );
    expect(recoveredProjectionFailure.rows[0]?.state).toBe("resolved");
    expect(recoveredBlockedStream.rows[0]?.state).toBe("resolved");
    expect(activeTemplate.rows[0]).toEqual({
      required_field_keys: ["card-name", "card-number", "expansion"],
      status: "active",
    });
  }, 240_000);

  it("proves the reviewed projection guard fails at User, then resumes a full retained Identity seed", async () => {
    const runtime = createIdentitySeedHost(pools);
    const identityContext = runtime.mountedContexts[0];
    if (!identityContext) {
      throw new Error("Expected the focused Identity host composition to mount Identity.");
    }

    await runRepresentativeIdentitySeed(runtime);
    const retainedCounts = await countRepresentativeIdentityCreationEvents(pools.identity);
    expect(retainedCounts).toEqual({
      "identity.account.created": 5,
      "identity.user.created": 5,
      "identity.membership.granted": 5,
      "identity.consent.recorded": 0,
      "identity.shipping-address.added": 5,
    });
    const projectedUser = await pools.identity.query("SELECT user_id FROM identity_users WHERE user_id = $1", [
      retainedRepresentativeAccount.userId,
    ]);
    expect(projectedUser.rows).toHaveLength(0);

    const identityServices = runtime.services.identity as ReturnType<typeof identityModule.createServices>;
    await expect(
      identityServices.users.commandHandler({
        streamId: `identity.user-${retainedRepresentativeAccount.userId}`,
        command: {
          type: "CreateUser",
          userId: retainedRepresentativeAccount.userId as never,
          displayName: retainedRepresentativeAccount.name,
          primaryEmail: retainedRepresentativeAccount.primaryEmail,
          givenName: retainedRepresentativeAccount.givenName,
          familyName: retainedRepresentativeAccount.familyName,
          primaryContactMethod: {
            contactMethodId: retainedRepresentativeAccount.contactMethodId,
            type: "email",
            value: retainedRepresentativeAccount.primaryEmail,
            verifiedAt: "2026-05-27T00:00:00.000Z",
          },
        },
        context: {
          tenantId: "tnt_identity",
          audit: {
            performedByUserId: "usr_identity_bootstrap",
            forAccountId: "acc_identity_bootstrap",
          },
          trace: {},
        } as never,
      }),
    ).rejects.toThrow("User has already been created.");

    await expect(runRepresentativeIdentitySeed(runtime)).resolves.toBeUndefined();

    expect(await countRepresentativeIdentityCreationEvents(pools.identity)).toEqual(retainedCounts);
  }, 120_000);

  it("keeps every representative Identity creation event count stable on an ordinary day-after bootstrap", async () => {
    const runtime = createIdentitySeedHost(pools);
    const identityContext = runtime.mountedContexts[0];
    if (!identityContext) {
      throw new Error("Expected the focused Identity host composition to mount Identity.");
    }

    await expect(runRepresentativeIdentitySeed(runtime)).resolves.toBeUndefined();
    const firstRunCounts = await countRepresentativeIdentityCreationEvents(pools.identity);
    expect(Object.values(firstRunCounts)).toEqual([5, 5, 5, 0, 5]);

    await drainLocalProjectionHandlerSets(
      identityContext.contextName,
      identityContext.pool,
      identityContext.projectionHandlerSets,
    );
    await expect(runRepresentativeIdentitySeed(runtime)).resolves.toBeUndefined();

    expect(await countRepresentativeIdentityCreationEvents(pools.identity)).toEqual(firstRunCounts);
  }, 120_000);

  it("rejects a conflicting retained representative Account profile with actionable detail", async () => {
    const runtime = createIdentitySeedHost(pools);
    await bootstrapContextDatabase(identityModule, pools.identity);
    await appendRepresentativeAccountCreatedEvent(runtime, {
      ...retainedRepresentativeAccount,
      displayName: "Conflicting Collector",
    });

    const conflict = await runRepresentativeIdentitySeed(runtime).then(
      () => null,
      (error: unknown) => error,
    );
    expect(conflict).toBeInstanceOf(Error);
    expect((conflict as Error).message).toContain(
      `Representative Identity Account conflict for '${retainedRepresentativeAccount.accountId}': existing committed profile`,
    );
    expect((conflict as Error).message).toContain(
      `"displayName":"Conflicting Collector"} does not match requested deterministic profile`,
    );
    expect(await countRepresentativeAccountCreatedEvents(pools.identity, retainedRepresentativeAccount.accountId)).toBe(
      1,
    );
  }, 120_000);

  it("rejects a conflicting retained representative User profile with actionable detail", async () => {
    const runtime = createIdentitySeedHost(pools);
    await runRepresentativeIdentitySeed(runtime);
    const identityServices = runtime.services.identity as ReturnType<typeof identityModule.createServices>;
    const beforeCounts = await countRepresentativeIdentityCreationEvents(pools.identity);

    await identityServices.users.commandHandler({
      streamId: `identity.user-${retainedRepresentativeAccount.userId}`,
      command: {
        type: "UpdateUserProfile",
        displayName: "Conflicting Collector",
        givenName: retainedRepresentativeAccount.givenName,
        familyName: retainedRepresentativeAccount.familyName,
      },
      context: {
        tenantId: "tnt_identity",
        audit: {
          performedByUserId: "usr_identity_bootstrap",
          forAccountId: "acc_identity_bootstrap",
        },
        trace: {},
      } as never,
    });

    const conflict = await runRepresentativeIdentitySeed(runtime).then(
      () => null,
      (error: unknown) => error,
    );
    expect(conflict).toBeInstanceOf(Error);
    expect((conflict as Error).message).toContain(
      `Representative Identity User conflict for '${retainedRepresentativeAccount.userId}': existing committed profile`,
    );
    expect((conflict as Error).message).toContain(`"displayName":"Conflicting Collector"`);
    expect((conflict as Error).message).toContain("does not match requested deterministic profile");
    expect((conflict as Error).message).toContain(
      "Resolve the conflicting User stream before resuming representative seeding.",
    );
    expect(await countRepresentativeIdentityCreationEvents(pools.identity)).toEqual(beforeCounts);
  }, 120_000);

  it("rejects a conflicting retained representative Shipping Address profile with actionable detail", async () => {
    const runtime = createIdentitySeedHost(pools);
    await runRepresentativeIdentitySeed(runtime);
    const identityServices = runtime.services.identity as ReturnType<typeof identityModule.createServices>;
    const beforeCounts = await countRepresentativeIdentityCreationEvents(pools.identity);
    const addressBook = await identityServices.shippingAddresses.getShippingAddressBookState(
      retainedRepresentativeAccount.accountId,
    );
    const existing = addressBook?.addresses.find(
      (address) => address.shippingAddressId === retainedRepresentativeAccount.shippingAddressId,
    );
    if (!existing) {
      throw new Error("Expected the retained representative Shipping Address.");
    }

    await identityServices.shippingAddresses.commandHandler({
      streamId: `identity.shipping-address-book-${retainedRepresentativeAccount.accountId}`,
      command: {
        type: "UpdateShippingAddress",
        shippingAddressId: retainedRepresentativeAccount.shippingAddressId as never,
        label: existing.label,
        address: {
          name: existing.name,
          company: existing.company,
          line1: "999 Conflicting Address",
          line2: existing.line2,
          city: existing.city,
          state: existing.state,
          postalCode: existing.postalCode,
          country: existing.country,
          phone: existing.phone,
          email: existing.email,
          verification: existing.verification,
        },
        makeDefault: true,
        updatedAt: "2026-05-28T00:00:00.000Z",
      },
      context: {
        tenantId: "tnt_identity",
        audit: {
          performedByUserId: "usr_identity_bootstrap",
          forAccountId: "acc_identity_bootstrap",
        },
        trace: {},
      } as never,
    });

    const conflict = await runRepresentativeIdentitySeed(runtime).then(
      () => null,
      (error: unknown) => error,
    );
    expect(conflict).toBeInstanceOf(Error);
    expect((conflict as Error).message).toContain(
      `Representative Identity Shipping Address conflict for '${retainedRepresentativeAccount.shippingAddressId}': existing committed profile`,
    );
    expect((conflict as Error).message).toContain(`"line1":"999 Conflicting Address"`);
    expect((conflict as Error).message).toContain("does not match requested deterministic profile");
    expect((conflict as Error).message).toContain(
      "Resolve the conflicting Shipping Address stream before resuming representative seeding.",
    );
    expect(await countRepresentativeIdentityCreationEvents(pools.identity)).toEqual(beforeCounts);
  }, 120_000);

  // Runs on a host whose production-like bootstrap has completed and whose subscriptions have not drained since.
  // The test makes no resolve call: every Product Measure Publication below comes from the Catalog reaction.
  async function expectCatalogReactionPublishesProductMeasures(
    runtime: ReturnType<typeof createPlatformApiHost>,
  ): Promise<void> {
    const measureStreamEvents = async (): Promise<readonly string[]> =>
      (
        await pools.catalog.query<Readonly<{ stream_id: string }>>(
          `SELECT stream_id
           FROM event_store_events
           WHERE stream_id LIKE 'catalog.product-measures-%'
           ORDER BY global_position`,
        )
      ).rows.map((row) => row.stream_id);
    const publicationCount = async (catalogItemId: string): Promise<number> => {
      const result = await pools.catalog.query<Readonly<{ count: string }>>(
        `SELECT COUNT(*) AS count
         FROM event_store_events
         WHERE stream_id = $1
           AND event_type = ANY($2::text[])`,
        [
          `catalog.product-measures-${catalogItemId}`,
          ["catalog.catalog-item.product-measures-resolved", productMeasurePublicationCompleted],
        ],
      );
      return Number(result.rows[0]?.count ?? 0);
    };
    const reactionCheckpoints = await pools.catalog.query(
      "SELECT 1 FROM event_subscription_checkpoints WHERE projection_name = 'catalog-product-measure-resolution'",
    );
    // The production profiles publish no measures and never run the reaction's catch-up.
    expect(await measureStreamEvents()).toEqual([]);
    expect(reactionCheckpoints.rows).toHaveLength(0);

    const catalogContext = runtime.mountedContexts.find((context) => context.contextName === "catalog");
    if (!catalogContext) {
      throw new Error("Expected the production-like host to mount Catalog.");
    }
    // Catalog's own projections only: the reaction is not one of them, so it stays unrun until the drains below.
    const projectCatalog = () =>
      drainLocalProjectionHandlerSets(
        catalogContext.contextName,
        catalogContext.pool,
        catalogContext.projectionHandlerSets,
      );
    const catalogServices = runtime.services.catalog as ReturnType<typeof catalogModule.createServices>;
    const context = {
      tenantId: "tnt_measure_reaction" as never,
      audit: {
        performedByUserId: "usr_measure_reaction" as never,
        forAccountId: "acc_measure_reaction" as never,
      },
    };
    const text = (en: string) => ({ defaultLocale: "en" as const, values: { en } });
    const blueprintId = "bpr_measure_reaction";
    const displayTemplateStreamId = "catalog.display-template-dtp_measure_reaction";
    await catalogServices.blueprints.commandHandler({
      streamId: `catalog.blueprint-${blueprintId}`,
      command: {
        type: "CreateBlueprint",
        blueprintId: blueprintId as never,
        key: "measure-reaction",
        name: text("Measure reaction"),
        description: text("Product Measure reaction proof"),
      },
      context,
    });
    await catalogServices.blueprints.commandHandler({
      streamId: `catalog.blueprint-${blueprintId}`,
      command: { type: "PublishBlueprint" },
      context,
    });
    await projectCatalog();
    await catalogServices.displayTemplates.commandHandler({
      streamId: displayTemplateStreamId,
      command: {
        type: "CreateDisplayTemplate",
        displayTemplateId: "dtp_measure_reaction" as never,
        key: "measure-reaction",
        name: text("Measure reaction"),
        description: text("Product Measure reaction proof"),
        target: { kind: "blueprint", id: blueprintId },
        priority: 10,
        titleTemplate: "{item.title}",
        subtitleTemplate: null,
      },
      context,
    });
    await catalogServices.displayTemplates.commandHandler({
      streamId: displayTemplateStreamId,
      command: { type: "PublishDisplayTemplate" },
      context,
    });
    await projectCatalog();
    await catalogServices.productMeasureProfiles.seedProfiles(
      [
        {
          profileId: "pmp_measure_reaction",
          key: "measure-reaction",
          name: "Measure reaction",
          matchBlueprintId: blueprintId,
          precedence: 5,
          unitLengthInches: 3.5,
          unitWidthInches: 2.5,
          unitHeightInches: 0.012,
          unitWeightOunces: 0.064,
          physicalFlags: ["bendable"],
          stackBehavior: "stackable-thickness",
          confidence: "conservative-estimate",
        },
      ],
      context,
    );

    const publishCatalogItem = async (catalogItemId: string) => {
      const streamId = `catalog.item-${catalogItemId}`;
      await catalogServices.items.commandHandler({
        streamId,
        command: {
          type: "CreateCatalogItem",
          itemId: catalogItemId as never,
          title: text(catalogItemId),
          subtitle: null,
          description: text("Product Measure reaction proof"),
        },
        context,
      });
      await catalogServices.items.commandHandler({
        streamId,
        command: { type: "AssignBlueprintToCatalogItem", blueprintId: blueprintId as never },
        context,
      });
      await projectCatalog();
      await catalogServices.items.commandHandler({ streamId, command: { type: "PublishCatalogItem" }, context });
    };
    const expectPublishedMeasures = async (catalogItemId: string) => {
      const resolved = await pools.catalog.query<Readonly<{ product_id: string }>>(
        "SELECT product_id FROM catalog_resolved_product_measures WHERE catalog_item_id = $1 ORDER BY product_id",
        [catalogItemId],
      );
      const supply = await pools.marketplace.query<Readonly<{ product_measure_snapshots: ProductMeasureSnapshot[] }>>(
        "SELECT product_measure_snapshots FROM marketplace_catalog_items WHERE catalog_item_id = $1",
        [catalogItemId],
      );
      expect(resolved.rows.map((row) => row.product_id)).toEqual([`${catalogItemId}::`]);
      expect(supply.rows).toHaveLength(1);
      expect(supply.rows[0]!.product_measure_snapshots.map(({ productId }) => productId)).toEqual([
        `${catalogItemId}::`,
      ]);
      expect(await publicationCount(catalogItemId)).toBe(1);
    };

    // Published before the reaction's first run: its catch-up from the first Catalog event covers the item.
    const publishedBefore = "cat_measure_reaction_before";
    await publishCatalogItem(publishedBefore);
    expect(await measureStreamEvents()).toEqual([]);
    await drainWithoutNativeHost(runtime);
    await expectPublishedMeasures(publishedBefore);

    // Published after the reaction has run.
    const publishedAfter = "cat_measure_reaction_after";
    await publishCatalogItem(publishedAfter);
    expect(await publicationCount(publishedAfter)).toBe(0);
    await drainWithoutNativeHost(runtime);
    await expectPublishedMeasures(publishedAfter);
    await expectPublishedMeasures(publishedBefore);

    const settled = await measureStreamEvents();
    await drainWithoutNativeHost(runtime);
    expect(await measureStreamEvents()).toEqual(settled);
  }

  it("publishes the existing 85-Product bootstrap profile atomically through context and replaces all six consumer tables", async () => {
    const runtime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    await seedApiHostIfEmpty(apiContextRegistry, "platform-api", runtime, {
      enabledDataProfiles: nonProductionDataProfiles,
      environmentName: "test",
      projectionGroupLeasePort: testProjectionGroupLeasePort,
    });
    await drainWithoutNativeHost(runtime);
    await ensureRepresentativeProductContentsTestMeasureProfile(runtime);
    const catalogServices = runtime.services.catalog as ReturnType<typeof catalogModule.createServices>;
    const catalogItemId = catalogSeedIds.items.pikachuPrismaticEvolutions;
    const streamId = `catalog.product-measures-${catalogItemId}`;
    const store = createPostgresEventStore({ pool: pools.catalog });
    const before = await store.readStream({ streamId });
    const version = before.at(-1)?.streamVersion ?? 0;
    measureAppendTrace.inputs = [];
    try {
      await catalogServices.productMeasures.resolveCatalogItemMeasures(catalogItemId, {
        tenantId: "tnt_identity" as never,
        audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_test" as never },
      });
      const authored = measureAppendTrace.inputs.filter((input) => input.streamId === streamId);
      expect(authored).toHaveLength(1);
      expect(authored[0]!.expectedVersion).toBe(version);
      expect(authored[0]!.events.length).toBeGreaterThanOrEqual(3);
    } finally {
      measureAppendTrace.inputs = null;
    }
    const publication = await store.readStream({ streamId, fromVersion: version + 1 });
    const completion = publication.at(-1)!;
    const parts = publication.slice(0, -1);
    expect(completion.eventType).toBe(productMeasurePublicationCompleted);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.every((event) => event.eventType === productMeasurePublicationPartRecorded)).toBe(true);
    expect(parts.map(({ streamVersion }) => streamVersion)).toEqual(
      parts.map((_, index) => completion.streamVersion - parts.length + index),
    );
    expect(completion.streamVersion).toBe(version + parts.length + 1);
    const ledger = publication.map((event) => ({
      version: event.streamVersion,
      bytes: Buffer.byteLength(JSON.stringify(event.payload), "utf8"),
      productIds:
        event.eventType === productMeasurePublicationPartRecorded
          ? parseProductMeasurePublicationPart(event.payload).products.map(({ productId }) => productId)
          : [],
    }));
    expect(
      ledger.every(({ bytes }) => bytes <= 64_512),
      JSON.stringify(ledger),
    ).toBe(true);
    const products = await assembleProductMeasurePublication(
      { ...completion, data: completion.payload },
      parts.map((event) => ({ ...event, data: event.payload })),
    );
    expect(products).toHaveLength(85);
    console.info("[8396-publication-ledger]", JSON.stringify(ledger));
    expect(Buffer.byteLength(JSON.stringify({ catalogItemId, products }), "utf8")).toBeGreaterThan(65_536);
    await drainWithoutNativeHost(runtime);
    const catalog = await pools.catalog.query<{ measure_snapshot: ProductMeasureSnapshot }>(
      "SELECT measure_snapshot FROM catalog_resolved_product_measures WHERE catalog_item_id = $1 ORDER BY product_id",
      [catalogItemId],
    );
    const discovery = await pools.discovery.query<{ measure_snapshot: ProductMeasureSnapshot }>(
      "SELECT measure_snapshot FROM discovery_market_product_measures WHERE catalog_item_id = $1 ORDER BY product_id",
      [catalogItemId],
    );
    const supply = await pools.marketplace.query<{ product_measure_snapshots: ProductMeasureSnapshot[] }>(
      "SELECT product_measure_snapshots FROM marketplace_catalog_items WHERE catalog_item_id = $1",
      [catalogItemId],
    );
    const ordered = [...products].sort((left, right) => left.productId.localeCompare(right.productId));
    expect(catalog.rows.map(({ measure_snapshot }) => measure_snapshot)).toEqual(ordered);
    expect(discovery.rows.map(({ measure_snapshot }) => measure_snapshot)).toEqual(ordered);
    expect(supply.rows).toHaveLength(1);
    expect(supply.rows[0]!.product_measure_snapshots).toEqual(products);
    const measures = new Map(products.map((product) => [product.productId, product]));
    for (const [pool, table] of [
      [pools.checkout, "checkout_marketplace_seller_options"],
      [pools.marketplace, "marketplace_listing_pages"],
      [pools.ordering, "ordering_market_listing_inputs"],
    ] as const) {
      const snapshots = await pool.query<{
        product_id: string;
        product_measure_snapshot: ProductMeasureSnapshot | null;
      }>(`SELECT product_id, product_measure_snapshot FROM ${table} WHERE catalog_catalog_item_id = $1`, [
        catalogItemId,
      ]);
      expect(snapshots.rows.length, table).toBeGreaterThan(0);
      for (const row of snapshots.rows)
        expect(row.product_measure_snapshot, `${table}:${row.product_id}`).toEqual(
          measures.get(row.product_id) ?? null,
        );
    }
    for (const pool of [pools.catalog, pools.discovery, pools.marketplace, pools.checkout, pools.ordering]) {
      const staged = await pool.query<{ count: string }>(
        "SELECT count(*) AS count FROM event_projection_measure_publication_parts WHERE stream_id = $1",
        [streamId],
      );
      expect(Number(staged.rows[0]!.count)).toBe(0);
    }
  }, 300_000);

  it("resumes the real representative commerce command after offer acceptance without duplicate creation events", async () => {
    const runtime = createPlatformApiHost({
      runtimeProfile: "public",
      pools,
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        listingPhotoStorage,
      },
    });
    const commandOptions = {
      pools,
      runtime,
      execution: {
        deploymentEnvironment: "test",
        confirmation: "seed staging commerce",
      },
      evidenceOutPath: null,
      // No worker runs here, so nothing hosts the native Discovery groups; apply the one the
      // command waits for in place of the host.
      nativeHostStandIn: (
        group: Parameters<typeof syncProjectionGroup>[0],
        host: Parameters<typeof nativeHostReferenceProjectionGroup>[0],
      ) => syncProjectionGroup(nativeHostReferenceProjectionGroup(host, group)),
      async afterStepCompleted(stepName: string) {
        if (stepName === "seed data profiles") {
          const catalogContext = runtime.mountedContexts.find((context) => context.contextName === "catalog");
          if (!catalogContext) {
            throw new Error("Expected the representative commerce test host to mount Catalog.");
          }
          await drainLocalProjectionHandlerSets(
            catalogContext.contextName,
            catalogContext.pool,
            catalogContext.projectionHandlerSets,
          );
        }
        if (stepName === "sync catalog.catalog-item-projection") {
          await ensureRepresentativeProductContentsTestMeasureProfile(runtime);
        }
      },
    } as const;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        runRepresentativeCommerceState({
          ...commandOptions,
          async afterStepCompleted(stepName) {
            await commandOptions.afterStepCompleted(stepName);
            if (stepName === "accept representative offers") {
              throw new Error("intentional representative commerce interruption");
            }
          },
        }),
      ).rejects.toThrow("intentional representative commerce interruption");

      const failureDiagnostic = errorLog.mock.calls
        .map(([message]) => {
          try {
            return JSON.parse(String(message)) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.type === "representative-commerce-state.failed");
      expect(failureDiagnostic).toMatchObject({
        lastCompletedStep: "accept representative offers",
        failedStep: null,
        error: "intentional representative commerce interruption",
      });
      expect(String(failureDiagnostic?.operatorGuidance)).toContain("Resume this command unchanged once.");
      expect(String(failureDiagnostic?.operatorGuidance)).toContain("do not loop retries");
    } finally {
      errorLog.mockRestore();
    }

    const retainedIdentityEvents = await countRepresentativeIdentityCreationEvents(pools.identity);
    const retainedListings = await countCreationEvents(pools.marketplace, "marketplace.listing.created");
    const retainedOffers = await countCreationEvents(pools.marketplace, "marketplace.offer.submitted");
    const retainedParticipants = await representativeParticipantIdentities(pools);
    expect(Object.values(retainedIdentityEvents)).toEqual([5, 5, 5, 0, 5]);
    expect(retainedListings.eventCount).toBeGreaterThan(0);
    expect(retainedListings.eventCount).toBe(retainedListings.streamCount);
    expect(retainedOffers.eventCount).toBeGreaterThan(0);
    expect(retainedOffers.eventCount).toBe(retainedOffers.streamCount);
    expect(retainedParticipants.sellerAccountIds.length).toBeGreaterThan(0);
    expect(retainedParticipants.buyerAccountIds.length).toBeGreaterThan(0);

    await expect(runRepresentativeCommerceState(commandOptions)).resolves.toBeUndefined();

    const completedOrders = await countCreationEvents(pools.ordering, "ordering.order.created");
    expect(completedOrders.eventCount).toBeGreaterThan(0);
    expect(completedOrders.eventCount).toBe(retainedOffers.eventCount);
    expect(completedOrders.eventCount).toBe(completedOrders.streamCount);
    expect(await countRepresentativeIdentityCreationEvents(pools.identity)).toEqual(retainedIdentityEvents);
    expect(await countCreationEvents(pools.marketplace, "marketplace.listing.created")).toEqual(retainedListings);
    expect(await countCreationEvents(pools.marketplace, "marketplace.offer.submitted")).toEqual(retainedOffers);
    expect(await representativeParticipantIdentities(pools)).toEqual(retainedParticipants);

    const cohort = await pools.marketplace.query<Readonly<{ catalog_item_id: string }>>(
      `SELECT DISTINCT catalog_catalog_item_id AS catalog_item_id
       FROM marketplace_listing_pages
       WHERE listing_id LIKE 'lst$_repr$_%' ESCAPE '$'
         AND catalog_catalog_item_id = ANY($1::text[])`,
      [representativeProductContentsScenario.requiredCatalogItemIds],
    );
    expect(
      cohort.rows.length / representativeProductContentsScenario.requiredCatalogItemIds.length,
    ).toBeGreaterThanOrEqual(0.9);

    await expect(runRepresentativeCommerceState(commandOptions)).resolves.toBeUndefined();
    expect(await countRepresentativeIdentityCreationEvents(pools.identity)).toEqual(retainedIdentityEvents);
    expect(await countCreationEvents(pools.marketplace, "marketplace.listing.created")).toEqual(retainedListings);
    expect(await countCreationEvents(pools.marketplace, "marketplace.offer.submitted")).toEqual(retainedOffers);
    expect(await countCreationEvents(pools.ordering, "ordering.order.created")).toEqual(completedOrders);
    expect(await representativeParticipantIdentities(pools)).toEqual(retainedParticipants);
  }, 300_000);
});
