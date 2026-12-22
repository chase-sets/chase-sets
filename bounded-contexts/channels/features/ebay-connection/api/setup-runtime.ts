import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import {
  createPostgresEventStore,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import { createChannelConnectionRuntime, loadOwned } from "../../connections/api/runtime";
import { createConnectionEpochs, type ConnectionEpochs } from "../../connections/api/owner-epochs";
import type {
  ChannelConnectionBinding,
  ChannelStorageLocationAuthorityResolver,
} from "../../connections/domain/contracts";
import { ebaySetupDeclaration, type EbayGrant } from "../domain/configuration";
import { EbaySetupError, materialFingerprint } from "../domain/setup-material";
import {
  ebaySellerSetupSelectedCodec,
  parseSetupCommand,
  parseSetupSelection,
  type SelectEbaySellerSetup,
  type SetupSelection,
} from "../domain/setup-selection";
import { readSetupSelection, resolveEbaySetupPolicy } from "../read-model/setup-selection";
import { readSetupLists, type SetupRead } from "./setup-listing";
import { createdLocationKey, createEbayLocation, usableShipFrom, type SetupWrite } from "./setup-location";
import type { EbayConnectionServices } from "./runtime";
import { createEbayListingMatches } from "./listing-matches";
import type { ChannelStockAllocationBufferPolicyValue } from "../../listing-composition/domain/allocation";

export function createEbaySellerSetupRuntime(deps: {
  db: PgTransactionalPool;
  eventStore: PostgresEventStore;
  ebayConnection: EbayConnectionServices;
  storageLocationAuthority: ChannelStorageLocationAuthorityResolver;
  connectionEpochs?: ConnectionEpochs;
  read?: SetupRead;
  write?: SetupWrite;
  resolveBuffer?: (db: PgQueryable) => Promise<ChannelStockAllocationBufferPolicyValue>;
  now?: () => Date;
}) {
  const epochs = deps.connectionEpochs ?? createConnectionEpochs(deps.db);
  const now = deps.now ?? (() => new Date());
  type Target = { accountId: string; connectionId: string };
  const readerOn = (db: PgQueryable) =>
    createPostgresEventStore({ pool: { query: db.query.bind(db), connect: deps.db.connect.bind(deps.db) } });
  async function requireOpen(store: EventStore, target: Target, environment: string) {
    const { state } = await loadOwned(store, target.accountId, target.connectionId);
    if (
      state.providerKey !== "ebay" ||
      state.environment !== environment ||
      !["pending-setup", "active"].includes(state.status!)
    )
      throw new EbaySetupError("invalid-selection");
  }
  async function requireGeneration(db: PgQueryable, target: Target, expected: number) {
    const previous = await readSetupSelection(db, target.accountId, target.connectionId);
    if ((previous?.setupGeneration ?? 0) !== expected) throw new EbaySetupError("generation-conflict");
  }
  async function readChosen(grant: EbayGrant, command: SelectEbaySellerSetup) {
    const lists = await readSetupLists(grant, deps.read);
    if (Object.values(lists).some((list) => list.status !== "complete")) throw new EbaySetupError("incomplete");
    const policies = command.policies.map((choice) => {
      const item = lists[choice.policyType].items.find(
        (item) => item[`${choice.policyType}PolicyId`] === choice.policyId,
      );
      if (!item) throw new EbaySetupError("invalid-selection");
      return { ...choice, materialFingerprint: materialFingerprint(item) };
    });
    const location = (key: string) => lists.locations.items.find((item) => item.merchantLocationKey === key);
    return { policies, location };
  }
  async function requireStorage(accountId: string, storageLocationId: string) {
    const authority = await deps.storageLocationAuthority.resolve({ accountId, storageLocationId });
    if (
      !authority ||
      authority.accountId !== accountId ||
      authority.storageLocationId !== storageLocationId ||
      authority.status !== "active"
    )
      throw new EbaySetupError("invalid-selection");
    return authority;
  }
  /**
   * Creates the eBay locations the seller asked for, before anything is saved. Everything else in
   * the choice must already hold, so a choice that cannot be saved leaves nothing behind on eBay.
   */
  async function createRequested(target: Target, command: SelectEbaySellerSetup) {
    const unseen = new Map<string, EbaySetupError["code"]>();
    if (command.locationPairs.every((pair) => pair.merchantLocationKey !== null)) return { command, unseen };
    return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope, material, capabilities) => {
      await requireOpen(readerOn(db), target, envelope.environment);
      await requireGeneration(db, target, command.expectedSetupGeneration);
      if (!capabilities.includes("inventoryPublication")) throw new EbaySetupError("location-permission");
      const requested = new Map<string, { key: string; shipFrom: ReturnType<typeof usableShipFrom> }>();
      for (const { storageLocationId, merchantLocationKey } of command.locationPairs) {
        await requireStorage(target.accountId, storageLocationId);
        if (merchantLocationKey !== null) continue;
        const shipFrom = usableShipFrom(
          (await deps.storageLocationAuthority.shipFrom?.({ accountId: target.accountId, storageLocationId })) ?? null,
        );
        const key = createdLocationKey(target.connectionId, storageLocationId, shipFrom);
        requested.set(storageLocationId, { key, shipFrom });
      }
      const grant = { environment: envelope.environment, accessToken: material.accessToken };
      const { location } = await readChosen(grant, command);
      if (command.locationPairs.some(({ merchantLocationKey: key }) => key !== null && !location(key)))
        throw new EbaySetupError("invalid-selection");
      for (const { key, shipFrom } of requested.values())
        if (!location(key)) unseen.set(key, await createEbayLocation(grant, key, shipFrom, deps.write));
      const locationPairs = command.locationPairs.map(({ storageLocationId, merchantLocationKey }) => ({
        storageLocationId,
        merchantLocationKey: merchantLocationKey ?? requested.get(storageLocationId)!.key,
      }));
      return { command: { ...command, locationPairs }, unseen };
    });
  }
  return {
    ...createEbayListingMatches(deps),
    async load(target: Target) {
      return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope, material, capabilities) => {
        await requireOpen(readerOn(db), target, envelope.environment);
        return {
          selection: await readSetupSelection(db, target.accountId, target.connectionId),
          lists: await readSetupLists(
            { environment: envelope.environment, accessToken: material.accessToken },
            deps.read,
          ),
          canCreateLocations: capabilities.includes("inventoryPublication"),
        };
      });
    },
    async select(target: Target, value: unknown, context: EventStoreContext) {
      const { command, unseen } = await createRequested(target, parseSetupCommand(value));
      return epochs.transaction([`connection/${target.connectionId}`], (db: PgQueryable) =>
        deps.ebayConnection.withSellerSetupCredential(
          target,
          async (_db, envelope, material) => {
            const store: EventStore = {
              ...readerOn(db),
              appendToStream: (input) => deps.eventStore.appendToStreamInTransaction(db, input),
            };
            await requireOpen(store, target, envelope.environment);
            await requireGeneration(db, target, command.expectedSetupGeneration);
            const { policies, location } = await readChosen(
              { environment: envelope.environment, accessToken: material.accessToken },
              command,
            );
            const bindings: ChannelConnectionBinding[] = [];
            const locationPairs = [];
            for (const choice of command.locationPairs) {
              const key = choice.merchantLocationKey!;
              const item = location(key);
              if (!item) throw new EbaySetupError(unseen.get(key) ?? "invalid-selection");
              const authority = await requireStorage(target.accountId, choice.storageLocationId);
              if (!bindings.some((binding) => binding.storageLocationId === choice.storageLocationId))
                bindings.push({ storageLocationId: choice.storageLocationId, revision: authority.revision });
              locationPairs.push({ ...choice, materialFingerprint: materialFingerprint(item) });
            }
            const selection: SetupSelection = parseSetupSelection({
              connectionId: target.connectionId,
              setupGeneration: command.expectedSetupGeneration + 1,
              policies,
              locationPairs,
            });
            const at = parseIsoUtcTimestamp(now().toISOString());
            const saved = await db.query(
              `INSERT INTO channels_ebay_seller_setup (connection_id,account_id,setup_generation,selection,selected_at)
            VALUES ($1,$2,$3,$4,$5) ON CONFLICT (connection_id) DO UPDATE SET setup_generation=EXCLUDED.setup_generation,selection=EXCLUDED.selection,selected_at=EXCLUDED.selected_at
            WHERE channels_ebay_seller_setup.account_id=EXCLUDED.account_id AND channels_ebay_seller_setup.setup_generation=$6 RETURNING connection_id`,
              [
                target.connectionId,
                target.accountId,
                selection.setupGeneration,
                JSON.stringify(selection),
                at,
                command.expectedSetupGeneration,
              ],
            );
            if (saved.rows.length !== 1) throw new EbaySetupError("generation-conflict");
            await deps.eventStore.appendToStreamInTransaction(db, {
              streamId: `channels.ebay-seller-setup-${target.connectionId}`,
              expectedVersion: command.expectedSetupGeneration || "no_stream",
              events: [
                {
                  ...ebaySellerSetupSelectedCodec.encode({
                    type: "channels.ebay-seller-setup.selected",
                    data: selection,
                  }),
                  occurredAt: at,
                },
              ],
              context,
              wakeSourceContextName: "channels",
            });
            const connections = createChannelConnectionRuntime(
              { db, eventStore: store },
              {
                setupResolver: { resolve: async () => ebaySetupDeclaration(envelope.environment) },
                credentialAuthority: {
                  resolve: async (reference) =>
                    reference === envelope.rowId &&
                    material.accessExpiresAt &&
                    Date.parse(material.accessExpiresAt) > now().getTime()
                      ? {
                          accountId: envelope.accountId,
                          providerKey: "ebay",
                          environment: envelope.environment,
                          generation: envelope.tokenGeneration,
                          status: "current",
                        }
                      : null,
                },
                policyAuthority: { resolve: (input) => resolveEbaySetupPolicy(db, input) },
                storageLocationAuthority: deps.storageLocationAuthority,
              },
            );
            const result = await connections.activateChannelConnection(
              { ...target, credentialReference: envelope.rowId, bindings },
              context,
            );
            return { selection, status: result.state.status };
          },
          db,
        ),
      );
    },
  };
}
export type EbaySellerSetupServices = ReturnType<typeof createEbaySellerSetupRuntime>;
