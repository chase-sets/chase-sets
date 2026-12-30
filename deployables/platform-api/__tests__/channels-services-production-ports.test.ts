import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PostgresEventStore } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createId, type AccountId, type TenantId, type UserId } from "@chase-sets/primitives/typed-ids";
import { createWorkerHost } from "@chase-sets/platform-runtime/worker";
import { identitySeedIds } from "@chase-sets/identity/server";
import * as inventoryServer from "@chase-sets/inventory/server";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { isChannelsServices } from "@chase-sets/channels/server";
import { module as channelsModule } from "@chase-sets/channels";
import { createPlatformApiHost } from "../src/app";
import { apiContextRegistry } from "../src/context-registry";
import { workerContextRegistry } from "../../platform-worker/src/context-registry";
import { createChannelsWorkerExternalChannelSaleRecorder } from "@chase-sets/channels/server";
import {
  createFakePaymentProcessorGateway,
  createFakeMoneyMovementGateway,
  createSandboxPostageLabelProvider,
} from "../../platform-worker/src/test-support/provider-gateways";

const stores = vi.hoisted((): { current?: PostgresEventStore } => ({}));
const testContext: EventStoreContext = {
  tenantId: "tnt_channels_composition" as TenantId,
  audit: { performedByUserId: "usr_channels_composition" as UserId, forAccountId: "acc_owner" as AccountId },
};
vi.mock("@chase-sets/event-core-postgres", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/event-core-postgres")>()),
  createPostgresEventStore: () => {
    if (!stores.current) throw new Error("Event store fixture missing");
    return stores.current;
  },
}));

function createStoreFixture() {
  const memory = createInMemoryEventStore();
  stores.current = {
    ...memory.eventStore,
    readStream: (input) => memory.eventStore.readStream(input),
    appendToStreamInTransaction: (_client, input) => memory.eventStore.appendToStream(input),
    appendToStreamsInTransaction: (_client, inputs) => memory.eventStore.appendToStreams!(inputs),
    readStreamInTransaction: (_client, input) => memory.eventStore.readStream(input),
  };
  return memory;
}

describe("channels-services-production-ports", () => {
  it("the API host without an Inventory pool reaches the named Channels createServices guard", ({ onTestFinished }) => {
    createStoreFixture();
    const unavailable = async (): Promise<never> => {
      throw new Error("composition must not query storage");
    };
    const pool = { query: unavailable, connect: unavailable };
    const pools = Object.fromEntries(
      apiContextRegistry.filter((entry) => entry.contextName !== "inventory").map((entry) => [entry.contextName, pool]),
    );
    const createServices = vi.spyOn(channelsModule, "createServices");
    onTestFinished(() => {
      createServices.mockRestore();
    });
    expect(() =>
      createPlatformApiHost({
        pools,
        runtimeProfile: "public",
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: createFakePaymentProcessorGateway(),
        },
      }),
    ).toThrow("Channels reconciliation requires the typed Inventory channelSaleRecorder host port.");
    expect(createServices).toHaveBeenCalledTimes(1);
    expect(createServices.mock.calls[0]?.[1]?.channelSaleRecorder).toBeUndefined();
  });

  it("binds the API's Inventory sale recorder once per command with generated and legacy seed accounts", async ({
    onTestFinished,
  }) => {
    createStoreFixture();
    const unavailable = async (): Promise<never> => {
      throw new Error("sale recorder composition must not query storage");
    };
    const pool = { query: unavailable, connect: unavailable };
    const inventoryPool = { ...pool };
    const marketplacePool = { ...pool };
    const pools = {
      ...Object.fromEntries(apiContextRegistry.map((entry) => [entry.contextName, pool])),
      inventory: inventoryPool,
      marketplace: marketplacePool,
    };
    const createServices = vi.spyOn(channelsModule, "createServices");
    const bindRecorder = vi.spyOn(inventoryServer, "createInventoryExternalChannelSaleRecorderForPool");
    onTestFinished(() => {
      createServices.mockRestore();
      bindRecorder.mockRestore();
    });

    const outcome: inventoryServer.RecordExternalChannelSaleOutcome = {
      code: "external-channel-sale-history-invalid",
      saleStreamId: "synthetic-sale-stream",
      reason: "empty-existing-stream",
      eventIndex: null,
    };
    const failure = new Error("synthetic Inventory sale recorder failure");
    const record = vi
      .fn<inventoryServer.RecordExternalChannelSale>()
      .mockResolvedValueOnce(outcome)
      .mockRejectedValueOnce(failure);
    bindRecorder.mockReturnValue(record);

    createPlatformApiHost({
      pools,
      runtimeProfile: "public",
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
      },
    });
    expect(createServices).toHaveBeenCalledTimes(1);
    const channelSaleRecorder = createServices.mock.calls[0]?.[1]?.channelSaleRecorder;
    if (!channelSaleRecorder) throw new Error("Expected the mounted Channels sale recorder port.");
    expect(createServices.mock.calls[0]?.[1]).toMatchObject({
      channelSkuReads: {
        noteListed: expect.any(Function),
        claim: expect.any(Function),
        record: expect.any(Function),
        products: expect.any(Function),
        stockCount: expect.any(Function),
      },
      sellerListingPhotos: expect.any(Function),
      draftListingPhotos: {
        readDrafts: expect.any(Function),
        readLimit: expect.any(Function),
        addPhoto: expect.any(Function),
        confirmPhotos: expect.any(Function),
      },
      readInventoryCutoverHold: expect.any(Function),
      readSoldStockCosts: expect.any(Function),
      readOrderPostage: expect.any(Function),
      readChaseSetsSales: expect.any(Function),
    });
    expect(bindRecorder).not.toHaveBeenCalled();

    const first: inventoryServer.RecordExternalChannelSaleCommand = {
      accountId: createId("acc"),
      inventoryItemId: "synthetic-item",
      storageLocationId: "synthetic-location",
      saleKey: {
        version: "v1",
        providerKey: "tcgplayer",
        sellerEnvironmentLineage: "synthetic-lineage",
        orderLineIdentity: "synthetic-order-line",
      },
      requestedQuantity: 1,
    };
    const second = { ...first, accountId: identitySeedIds.demo.accountId };
    await expect(channelSaleRecorder(first)).resolves.toBe(outcome);
    await expect(channelSaleRecorder(second)).rejects.toBe(failure);

    expect(bindRecorder).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    for (const [index, command] of [first, second].entries()) {
      const [writePool, context, consumerPool] = bindRecorder.mock.calls[index]!;
      expect(writePool).toBe(inventoryPool);
      expect(consumerPool).toBe(marketplacePool);
      expect(context).toEqual({
        tenantId: "tnt_identity",
        audit: { performedByUserId: "usr_channels_api", forAccountId: command.accountId },
      });
      expect(record.mock.calls[index]?.[0]).toBe(command);
    }
  });

  it("the worker host hands Channels the Inventory checks, SKU links and switch hold it is given", ({
    onTestFinished,
  }) => {
    createStoreFixture();
    const unavailable = async (): Promise<never> => {
      throw new Error("composition must not query storage");
    };
    const pool = { query: unavailable, connect: unavailable };
    const createServices = vi.spyOn(channelsModule, "createServices");
    onTestFinished(() => {
      createServices.mockRestore();
    });
    const inventoryPorts = {
      liveExportShadowImports: inventoryServer.createInventoryConnectorShadowImportPort(() => undefined),
      channelSkuReads: inventoryServer.createInventoryChannelSkuReadPort(() => undefined),
      readInventoryCutoverHold: inventoryServer.createInventoryCutoverAuthorityForPool(pool).readOutboundHold,
    };
    createWorkerHost(workerContextRegistry, "platform-worker", {
      pools: Object.fromEntries(workerContextRegistry.map((entry) => [entry.contextName, pool])),
      runtimeProfile: "public",
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
        processorGateway: createFakePaymentProcessorGateway(),
        moneyMovementGateway: createFakeMoneyMovementGateway(),
        operationsRecorder: { record: () => undefined },
        postageLabelProvider: createSandboxPostageLabelProvider(),
        inventoryCleanupAuthority: { kind: "not-mounted" },
        commercialTermsResolver: createNoopCommercialTermsResolver(),
        channelConnectionIdentityReader: { resolve: async () => null },
        channelSaleRecorder: createChannelsWorkerExternalChannelSaleRecorder(pool),
        ...inventoryPorts,
      },
    });
    expect(createServices).toHaveBeenCalledTimes(1);
    expect(createServices.mock.calls[0]?.[1]).toMatchObject(inventoryPorts);
  });

  it.each(["platform-api", "platform-worker", "bootstrap"] as const)(
    "%s composes both real authorities and refuses unavailable storage with zero activation events",
    async (host) => {
      const memory = createStoreFixture();
      const query = vi.fn<PgQueryable["query"]>(async <Row>(sql: string) => ({
        rows: (sql.startsWith("SELECT store_id, incarnation")
          ? [{ store_id: "channels", incarnation: "synthetic-channels-host-v1" }]
          : []) as Row[],
      }));
      const pool = { query, connect: async () => ({ query, release: () => {} }) };
      const pools = Object.fromEntries(apiContextRegistry.map((entry) => [entry.contextName, pool]));
      const processorGateway = createFakePaymentProcessorGateway();
      const runtime =
        host === "platform-worker"
          ? createWorkerHost(workerContextRegistry, "platform-worker", {
              pools,
              runtimeProfile: "public",
              hostPorts: {
                capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
                processorGateway,
                moneyMovementGateway: createFakeMoneyMovementGateway(),
                operationsRecorder: { record: () => undefined },
                postageLabelProvider: createSandboxPostageLabelProvider(),
                inventoryCleanupAuthority: { kind: "not-mounted" },
                commercialTermsResolver: createNoopCommercialTermsResolver(),
                channelConnectionIdentityReader: { resolve: async () => null },
                channelSaleRecorder: createChannelsWorkerExternalChannelSaleRecorder(pool),
                storageLocationAuthority: {
                  resolve: inventoryServer.createStorageLocationAuthority(pool).resolveStorageLocationAuthority,
                },
              },
            })
          : createPlatformApiHost({
              pools,
              runtimeProfile: "public",
              hostPorts: {
                capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
                processorGateway,
              },
            });
      const services = runtime.services.channels;
      if (!isChannelsServices(services)) throw new Error("Channels services missing from production registry");
      await memory.eventStore.appendToStream({
        streamId: "inventory.storage-location-location_1",
        expectedVersion: "no_stream",
        context: testContext,
        events: [
          {
            eventType: "inventory.storage-location.created",
            payload: {
              storageLocationId: "location_1",
              accountId: "acc_owner",
              name: "Shelf",
              description: null,
              shipFromCode: "shelf",
              shipFromAddress: null,
            },
          },
        ],
      });
      expect(
        await services.storageLocationAuthority.resolve({ accountId: "acc_owner", storageLocationId: "location_1" }),
      ).toEqual({
        accountId: "acc_owner",
        storageLocationId: "location_1",
        revision: 1,
        status: "active",
      });
      const app = new Hono<{
        Variables: { actor: { accountId: string; permissions: string[] }; context: EventStoreContext };
      }>();
      app.use("*", async (c, next) => {
        c.set("actor", { accountId: "acc_owner", permissions: ["channels.view", "channels.manage"] });
        c.set("context", testContext);
        await next();
      });
      const [api] = channelsModule.buildApis(services);
      if (!(api.router instanceof Hono)) throw new Error("Channels API must compose a Hono router");
      app.route(api.mountPath, api.router);
      const post = (url: string, body: unknown) =>
        app.request(`/api/channels/connections${url}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      for (const available of [true, false]) {
        const created = await post("", { providerKey: "tcgplayer" });
        expect(created.status).toBe(201);
        const connection = await created.json();
        const { connectionId } = connection;
        vi.spyOn(services.connections, "getConnection").mockResolvedValue(connection);
        if (!available) {
          const readStream = memory.eventStore.readStream.bind(memory.eventStore);
          vi.spyOn(memory.eventStore, "readStream").mockImplementation((input) => {
            if (input.streamId.startsWith("inventory.")) throw new Error("Inventory storage unavailable");
            return readStream(input);
          });
        }
        const activated = await post(`/${connectionId}/activate`, { storageLocationIds: ["location_1"] });
        expect(activated.status).toBe(available ? 200 : 409);
        if (available) {
          expect(await activated.json()).toMatchObject({ status: "active" });
          expect(query).toHaveBeenCalledWith(expect.stringContaining("platform_policy_documents"), expect.anything());
        } else {
          expect(await activated.json()).toMatchObject({ error: { code: "binding-not-current" } });
        }
        expect(memory.streams.get(`channels.connection-${connectionId}`)).toHaveLength(available ? 2 : 1);
      }
    },
  );
});
