import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as channelsModule } from "@chase-sets/channels";
import { accountScopedWorkerContext } from "@chase-sets/channels/server";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { censusInput, censusRetention } from "./runner-census-test-support";
import { createPlatformWorkerJobComposition } from "../src/worker-job-composition";

const at = Date.parse("2026-11-20T00:00:00Z");
const cadence = 86_400_000;
const name = "channels.ebay-seller-setup-reconciliation";
const accountId = "acc_synthetic_seller";
const context = accountScopedWorkerContext(accountId);
const policyTypes = ["fulfillment", "payment", "return"] as const;

describe("ebay-seller-setup-day-after", () => {
  let pools: Readonly<Record<"channels", PgTransactionalPool>>;
  beforeAll(async () => {
    const base = process.env.TEST_DATABASE_URL;
    if (!base) throw new Error("TEST_DATABASE_URL is required in the enrolled DB profile");
    const urls = createMultiContextTestDatabaseUrls(base, ["channels"], "ebay_seller_setup_day_after");
    await ensureMultiContextTestDatabases(base, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(channelsModule, pools.channels);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each(["current", "attention-required", "disconnected"] as const)(
    "runs the main registry at the exact next due boundary: %s",
    async (mode) => {
      const input = censusInput("proof");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(at);
      let gone = false;
      const reads = vi.fn();
      const transport = vi.fn<typeof fetch>(async (input, options) => {
        const url = new URL(String(input));
        if (url.href === "https://api.sandbox.ebay.com/identity/v1/oauth2/token" && options?.method === "POST") {
          return Response.json({
            access_token: "synthetic-access",
            expires_in: 500000,
            refresh_token: "synthetic-refresh",
            refresh_token_expires_in: 600000,
            token_type: "User Access Token",
          });
        }
        if (url.href === "https://apiz.sandbox.ebay.com/commerce/identity/v1/user/")
          return Response.json({
            accountType: "INDIVIDUAL",
            registrationMarketplaceId: "EBAY_US",
            userId: "synthetic-account",
            username: "synthetic-user",
          });
        if (url.href === "https://api.sandbox.ebay.com/identity/v1/oauth2/token/revoke" && options?.method === "POST")
          return new Response(null, { status: 200 });
        if (url.origin !== "https://api.sandbox.ebay.com" || options?.method)
          throw new Error("unexpected synthetic transport");
        const type = policyTypes.find((type) => url.pathname === `/sell/account/v1/${type}_policy`);
        if (type) {
          reads(url.href);
          if (gone && type === "payment") return Response.json({ total: 0 });
          return Response.json({
            total: 1,
            [`${type}Policies`]: [
              {
                [`${type}PolicyId`]: `${type}-1`,
                marketplaceId: "EBAY_US",
                name: type,
              },
            ],
          });
        }
        if (gone && url.pathname === "/sell/account/v1/payment_policy/payment-1") {
          reads(url.href);
          return Response.json(
            { errors: [{ errorId: 20404, domain: "API_ACCOUNT", category: "REQUEST" }] },
            { status: 400 },
          );
        }
        if (url.pathname === "/sell/inventory/v1/location" && url.search === "?offset=0&limit=100") {
          reads(url.href);
          return Response.json({
            total: 1,
            limit: 100,
            locations: [
              {
                merchantLocationKey: "warehouse-1",
                merchantLocationStatus: "ENABLED",
                locationTypes: ["WAREHOUSE"],
                location: { address: { country: "US" } },
              },
            ],
          });
        }
        throw new Error("unexpected synthetic transport");
      });
      vi.stubGlobal("fetch", transport);
      const pool = pools.channels;
      const db: PgTransactionalPool = {
        ...pool,
        query: pool.query.bind(pool),
        async connect() {
          const client = await pool.connect();
          return {
            release: client.release.bind(client),
            query<Row>(sql: string, args: readonly unknown[] = []) {
              // Keep the worker's day-after virtual time at the write fence as well.
              if (sql.startsWith("WITH decision AS MATERIALIZED") && sql.includes("UPDATE channels_ebay_setup_cycles"))
                return client.query<Row>(sql.replace("clock_timestamp()", `$${args.length + 1}::timestamptz`), [
                  ...args,
                  new Date(),
                ]);
              return client.query<Row>(sql, args);
            },
          };
        },
      };
      const ports: NonNullable<Parameters<typeof channelsModule.createServices>[1]> = {
        channelSaleRecorder: async () => {
          throw new Error("sale recording must not be called");
        },
        ebayOAuthConfiguration: {
          environment: "sandbox",
          clientId: "synthetic",
          clientSecret: "synthetic",
          ruName: "synthetic",
        },
        channelCredentialKeyring: {
          activeKeyId: "synthetic",
          keys: new Map([
            ["synthetic", Buffer.alloc(32, 1)],
            ["ebay-subject-root-v1", Buffer.alloc(32, 2)],
          ]),
        },
        storageLocationAuthority: { resolve: async (input) => ({ ...input, status: "active", revision: 1 }) },
      };
      const producer = channelsModule.createServices(db, ports);
      const authorization = await producer.ebayConnection!.start(accountId, false, null);
      const { connectionId } = await producer.ebayConnection!.callback(
        accountId,
        new URL(authorization.authorizationUrl).searchParams.get("state")!,
        "synthetic-code",
        context,
      );
      const target = { connectionId, accountId };
      await producer.ebaySellerSetup!.select(
        target,
        {
          expectedSetupGeneration: 0,
          policies: policyTypes.map((policyType) => ({ policyType, policyId: `${policyType}-1` })),
          locationPairs: [{ storageLocationId: "storage-1", merchantLocationKey: "warehouse-1" }],
        },
        context,
      );
      const channels = channelsModule.createServices(db, ports);
      const projector = channels.projectors.find(
        ({ projectionName }) => projectionName === "ebay-seller-setup-reconciliation",
      )!;
      const store = createPostgresEventStore({ pool: db });
      const connectionStream = `channels.connection-${connectionId}`;
      const events = () => readCompleteStream(store, { streamId: connectionStream });
      const lifecycle = await events();
      const activation = lifecycle.find(({ eventType }) => eventType === "channels.connection.activated")!;
      const [selection] = await readCompleteStream(store, { streamId: `channels.ebay-seller-setup-${connectionId}` });
      for (const event of [selection, activation]) await projector.handlers[event.eventType]!(toTransportEvent(event));

      const { scheduled } = createPlatformWorkerJobComposition(
        { ...input, services: { ...input.services, channels } },
        censusRetention,
      );
      const runner = scheduled.find((runner) => runner.name === name)!;
      expect(runner).toBeDefined();
      const facts = () =>
        readCompleteStream(store, { streamId: `channels.ebay-seller-setup-eligibility-${connectionId}` });
      const snapshot = async () => ({
        cycle: (await db.query("SELECT * FROM channels_ebay_setup_cycles WHERE connection_id=$1", [connectionId])).rows,
        eligibility: await facts(),
        observations: (
          await db.query("SELECT observation FROM channel_health_observations WHERE connection_id=$1", [connectionId])
        ).rows,
      });
      reads.mockClear();
      gone = mode === "attention-required";
      const checkReads = gone ? 5 : 4;
      const firstDue = Date.parse(activation.occurredAt) + cadence;
      const pending = await snapshot();
      vi.setSystemTime(firstDue - 1);
      await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });
      expect(reads).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(pending);
      vi.setSystemTime(firstDue);
      await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1 });
      expect(reads).toHaveBeenCalledTimes(checkReads);
      expect(await facts()).toHaveLength(1);
      expect(await channels.ebaySellerSetupReconciliation.readEligibility(target)).toMatchObject({
        result: gone ? "attention-required" : "current",
      });

      if (mode === "disconnected") {
        await channels.connections.disconnectChannelConnection(target, context);
        const terminal = (await events()).at(-1)!;
        await projector.handlers[terminal.eventType]!(toTransportEvent(terminal));
      }
      const beforeNext = await snapshot();
      const beforeLifecycle = await events();
      transport.mockClear();
      reads.mockClear();
      vi.setSystemTime(firstDue + cadence - 1);
      await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });
      expect(transport).not.toHaveBeenCalled();
      expect(await snapshot()).toEqual(beforeNext);
      vi.setSystemTime(firstDue + cadence);
      await expect(runner.runOnce()).resolves.toMatchObject({ processed: mode === "disconnected" ? 0 : 1 });
      if (mode === "disconnected") {
        expect(transport).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(beforeNext);
        expect(await channels.ebaySellerSetupReconciliation.readEligibility(target)).toBeNull();
      } else {
        expect(transport).toHaveBeenCalledTimes(checkReads);
        expect(reads).toHaveBeenCalledTimes(checkReads);
        expect(await facts()).toHaveLength(2);
        // A problem is reported when it starts, not again every day.
        expect((await snapshot()).observations).toHaveLength(gone ? 1 : 2);
        await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0 });
        expect(reads).toHaveBeenCalledTimes(checkReads);
      }
      expect(await events()).toEqual(beforeLifecycle);
      expect(input.controlPlane.claimScheduledRunner).not.toHaveBeenCalled();
    },
  );
});
