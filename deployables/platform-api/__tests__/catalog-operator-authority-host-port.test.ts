import { describe, expect, it, vi } from "vitest";
import { module as authModule } from "@chase-sets/auth";
import type { ResolvedActor } from "@chase-sets/auth-context";
import type { CatalogOperatorAuthority } from "@chase-sets/catalog/server";
import { module as identityModule } from "@chase-sets/identity";
import type { IdentityServices } from "@chase-sets/identity/server";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { AppendToStreamsResult } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createPlatformApiHost } from "../src/app";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

const captured = vi.hoisted(() => ({
  ports: undefined as Readonly<Record<string, unknown>> | undefined,
}));
const stores = vi.hoisted(() => ({
  constructingIdentity: false,
  identity: undefined as ReturnType<typeof createInMemoryEventStore>["eventStore"] | undefined,
  versions: new Map<string, number>(),
}));

vi.mock("@chase-sets/platform-runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/platform-runtime/api")>();
  return {
    ...actual,
    createApiHost: (...args: Parameters<typeof actual.createApiHost>) => {
      captured.ports = args[2].hostPorts;
      return actual.createApiHost(...args);
    },
  };
});

vi.mock("@chase-sets/event-core-postgres", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/event-core-postgres")>();
  const fakePool = () => {
    const client = {
      query: async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("SELECT store_id, incarnation FROM event_configuration_store_identity")) {
          return { rows: [{ store_id: "identity", incarnation: "synthetic-identity" }] };
        }
        if (sql.includes("SELECT current_version FROM event_store_streams")) {
          return { rows: [{ current_version: stores.versions.get(String(values[0])) ?? 0 }] };
        }
        return { rows: [] };
      },
      release: () => undefined,
    };
    return { query: client.query, connect: async () => client, end: async () => undefined };
  };
  return {
    ...actual,
    createPgPool: fakePool,
    createPostgresEventStore: (_options: Parameters<typeof actual.createPostgresEventStore>[0]) => {
      const memory = createInMemoryEventStore();
      const store = {
        ...memory.eventStore,
        readStreamInTransaction: (_client: unknown, input: Parameters<typeof memory.eventStore.readStream>[0]) =>
          memory.eventStore.readStream(input),
        appendToStreamInTransaction: (
          _client: unknown,
          input: Parameters<typeof memory.eventStore.appendToStream>[0],
        ) => memory.eventStore.appendToStream(input),
        appendToStreamsInTransaction: (
          _client: unknown,
          inputs: Parameters<NonNullable<typeof memory.eventStore.appendToStreams>>[0],
        ) => {
          const append: Promise<readonly AppendToStreamsResult[]> = memory.eventStore.appendToStreams
            ? memory.eventStore.appendToStreams(inputs)
            : Promise.all(inputs.map((input) => memory.eventStore.appendToStream(input))).then((storedEvents) =>
                storedEvents.map((events, index) => ({
                  streamId: inputs[index]!.streamId,
                  storedEvents: events,
                })),
              );
          return append.then((stored) => {
            stored.forEach((result, index) => {
              const streamId = inputs[index]?.streamId;
              const last = result.storedEvents.at(-1);
              if (streamId && last) stores.versions.set(streamId, last.streamVersion);
            });
            return stored;
          });
        },
      };
      if (stores.constructingIdentity) stores.identity = store;
      return store;
    },
    createPostgresProjectionStore: () =>
      actual.createPostgresProjectionStore({ db: { query: async () => ({ rows: [] }) } as never }),
  };
});

describe("platform-api Catalog operator authority composition", () => {
  it("forwards the real market-request port unchanged and leaves an absent source unavailable", async () => {
    const pools = createPlatformApiPools({
      runtimeProfile: "landing",
      sharedDatabaseUrl: "postgresql://localhost/synthetic",
      contextDatabaseUrls: {},
      port: 6182,
    });
    const currentRequest = vi.fn(async () => null);
    const catalogMarketObservationRequests = { currentRequest };
    const hostPorts = {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      processorGateway: createFakePaymentProcessorGateway(),
    };
    try {
      createPlatformApiHost({ runtimeProfile: "landing", pools, hostPorts, catalogMarketObservationRequests });
      expect(captured.ports?.catalogMarketObservationRequests).toBe(catalogMarketObservationRequests);
      expect(currentRequest).not.toHaveBeenCalled();
      createPlatformApiHost({ runtimeProfile: "landing", pools, hostPorts });
      expect(captured.ports?.catalogMarketObservationRequests).toBeUndefined();
    } finally {
      await closePlatformApiPools(pools);
    }
  });
  it("uses the late-mounted Identity Membership reader for Auth and Catalog", async () => {
    const pools = createPlatformApiPools({
      runtimeProfile: "landing",
      sharedDatabaseUrl: "postgresql://localhost/synthetic",
      contextDatabaseUrls: {},
      port: 6182,
    });
    const creator = { userId: "usr_creator", membershipId: "mbr_creator" };
    const actor: ResolvedActor = {
      ...creator,
      sessionId: "ses_creator",
      tenantId: "tnt_synthetic",
      accountId: "acc_creator",
      roleKey: "platform-admin",
      permissions: [],
    };
    const compositionError = new Error("Identity services are not composed on this host.");
    let beforeMount: Promise<unknown> | undefined;
    const originalIdentityCreateServices = identityModule.createServices;
    const identitySpy = vi.spyOn(identityModule, "createServices").mockImplementation((...args) => {
      const catalogAuthority = captured.ports?.catalogOperatorAuthority as CatalogOperatorAuthority;
      beforeMount = expect(catalogAuthority.forGrantCreator(creator)).rejects.toThrow(compositionError);
      stores.constructingIdentity = true;
      try {
        return originalIdentityCreateServices(...args);
      } finally {
        stores.constructingIdentity = false;
      }
    });
    try {
      const runtime = createPlatformApiHost({
        runtimeProfile: "landing",
        pools,
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: createFakePaymentProcessorGateway(),
        },
      });
      expect(beforeMount).toBeDefined();
      await beforeMount;

      const catalogAuthority = captured.ports?.catalogOperatorAuthority as CatalogOperatorAuthority;
      const auth = runtime.services.auth as ReturnType<typeof authModule.createServices>;
      const authAuthority = auth.identity.operatorAuthority!;
      expect(catalogAuthority.forActor).toBe(authAuthority);
      expect(authAuthority).toBe(captured.ports?.operatorAuthority);

      const identity = runtime.services.identity as IdentityServices;
      expect(stores.identity).toBeDefined();
      const context = {
        tenantId: "tnt_synthetic",
        audit: { performedByUserId: "usr_identity_system", forAccountId: "acc_identity_system" },
      } as EventStoreContext;
      const run = (
        membershipId: string,
        command: Parameters<IdentityServices["memberships"]["commandHandler"]>[0]["command"],
      ) => identity.memberships.commandHandler({ streamId: `identity.membership-${membershipId}`, command, context });
      const runAccount = (
        accountId: string,
        command: Parameters<IdentityServices["accounts"]["commandHandler"]>[0]["command"],
      ) => identity.accounts.commandHandler({ streamId: `identity.account-${accountId}`, command, context });
      const runUser = (
        userId: string,
        command: Parameters<IdentityServices["users"]["commandHandler"]>[0]["command"],
      ) => identity.users.commandHandler({ streamId: `identity.user-${userId}`, command, context });
      await runAccount("acc_creator", {
        type: "CreateAccount",
        accountId: "acc_creator" as never,
        name: "Creator",
        accountType: "personal",
      });
      await runUser("usr_creator", {
        type: "CreateUser",
        userId: "usr_creator" as never,
        displayName: "Creator",
        primaryEmail: "creator@example.test",
      });
      await run("mbr_creator", {
        type: "GrantMembership",
        membershipId: "mbr_creator" as never,
        userId: "usr_creator" as never,
        accountId: "acc_creator" as never,
        roleKey: "platform-admin",
        assignmentAuthority: { type: "platform-bootstrap" },
      });
      const granted = { kind: "granted", membershipId: creator.membershipId };
      await expect(authAuthority(actor)).resolves.toMatchObject(granted);
      await expect(catalogAuthority.forGrantCreator(creator)).resolves.toMatchObject(granted);

      await runAccount("acc_creator", {
        type: "SuspendAccount",
        enforcement: {
          version: 1,
          enforcementActionId: "enf_01ARYZ6S41TSV4RRFFQ69G5FAV" as never,
          reason: "operator-other",
          reference: null,
        },
      });
      await expect(catalogAuthority.forGrantCreator(creator)).resolves.toEqual({
        kind: "denied",
        reason: "inactive",
      });

      await run("mbr_creator", {
        type: "ChangeMembershipRole",
        roleKey: "owner",
        assignmentAuthority: { type: "system" },
      });
      const denied = { kind: "denied", reason: "not-platform-admin" };
      await expect(authAuthority(actor)).resolves.toEqual(denied);
      await expect(catalogAuthority.forGrantCreator(creator)).resolves.toEqual(denied);

      expect(Reflect.deleteProperty(identity.memberships, "getMembershipState")).toBe(true);
      await expect(authAuthority(actor)).rejects.toThrow(compositionError);
      await expect(catalogAuthority.forGrantCreator(creator)).rejects.toThrow(compositionError);
    } finally {
      identitySpy.mockRestore();
      await closePlatformApiPools(pools);
    }
  });
});
