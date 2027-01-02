import { recordCommittedEvents, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { type PgQueryable, type PgTransactionalPool, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import { createChannelConnectionRuntime, loadOwned } from "../../connections/api/runtime";
import {
  createChannelsEventStore,
  createConnectionEpochs,
  type ConnectionEpochs,
} from "../../connections/api/owner-epochs";
import type {
  ChannelConnectionBinding,
  ChannelStorageLocationAuthorityResolver,
  ChannelStorageLocationShipFrom,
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
import {
  createdLocationKey,
  createEbayLocation,
  enableEbayLocation,
  locationCreationBudgetMs,
  usableShipFrom,
  type SetupWrite,
} from "./setup-location";
import type { EbayConnectionServices } from "./runtime";
import { createEbayListingMatches } from "./listing-matches";
import { checkNewSetup } from "./new-setup-check";
import type { ChannelStockAllocationBufferPolicyValue } from "../../listing-composition/domain/allocation";
import type { ConnectionHealthServices } from "../../connection-health/domain/contracts";
import { healthDigest } from "../../connection-health/domain/identity";
import type { CensusLimits } from "../domain/legacy-listings";
import { currentSetupProblems, findSetupProblems } from "../domain/setup-problems";
import { checkSetupAgain, readSetupProblems } from "../read-model/setup-problems";
import { setupHealthAnswer } from "./setup-health";

/** Saving holds a transaction open during this read, and the database ends one that is idle for 15 seconds. */
const listsWithinTransactionMs = 12_000;

export function createEbaySellerSetupRuntime(deps: {
  db: PgTransactionalPool;
  eventStore: PostgresEventStore;
  ebayConnection: EbayConnectionServices;
  storageLocationAuthority: ChannelStorageLocationAuthorityResolver;
  connectionEpochs?: ConnectionEpochs;
  /** Told when a save fixes the setup, so the seller's attention item clears with it. */
  health?: Pick<ConnectionHealthServices, "readConnectionHealth" | "submitObservation">;
  read?: SetupRead;
  write?: SetupWrite;
  resolveBuffer?: (db: PgQueryable) => Promise<ChannelStockAllocationBufferPolicyValue>;
  censusLimits?: CensusLimits;
  now?: () => Date;
}) {
  const epochs = deps.connectionEpochs ?? createConnectionEpochs(deps.db);
  const now = deps.now ?? (() => new Date());
  type Target = { accountId: string; connectionId: string };
  const readerOn = (db: PgQueryable) =>
    createChannelsEventStore({ pool: { query: db.query.bind(db), connect: deps.db.connect.bind(deps.db) } });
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
  async function readChosen(grant: EbayGrant, command: SelectEbaySellerSetup, signal?: AbortSignal) {
    const lists = await readSetupLists(grant, deps.read, signal);
    if (Object.values(lists).some((list) => list.status !== "complete")) throw new EbaySetupError("incomplete");
    const policies = command.policies.map((choice) => {
      const item = lists[choice.policyType].items.find(
        (item) => item[`${choice.policyType}PolicyId`] === choice.policyId,
      );
      if (!item) throw new EbaySetupError("invalid-selection");
      return { ...choice, materialFingerprint: materialFingerprint(item) };
    });
    const location = (key: string) => lists.locations.items.find((item) => item.merchantLocationKey === key);
    return { lists, policies, location };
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
  /** Clears the seller's attention item when everything just chosen can be used. */
  async function reportFixed(
    db: PgQueryable,
    target: Target,
    selection: SetupSelection,
    at: string,
    context: EventStoreContext,
  ) {
    if (!deps.health) return;
    const { health, policyAvailable } = await deps.health.readConnectionHealth(target, db);
    const open = health.reasons.some(({ reasonCode, state }) => reasonCode === "seller-setup" && state !== "closed");
    if (!open || !policyAvailable) return;
    const sourceWorkId = healthDigest(["ebay-seller-setup-selected", target.connectionId, selection.setupGeneration]);
    await deps.health.submitObservation(
      {
        schemaVersion: "ChannelHealthObservation/v1",
        sourceKind: "seller-setup",
        sourceWorkId,
        sourceAttempt: 1,
        resultOrdinal: 1,
        policyRevision: health.policyRevision,
        evaluationGeneration: health.evaluationGeneration,
        connectionId: target.connectionId,
        reasonCode: "seller-setup",
        ...setupHealthAnswer(health, target.connectionId, "current", sourceWorkId)!,
        occurredAt: at,
      },
      context,
      db,
    );
  }
  /**
   * Creates the eBay locations the seller asked for, before anything is saved and while no database
   * connection is held. Everything else in the choice is checked first. If the save still fails
   * afterwards, the new location stays on eBay unused, and the next save finds it by its key.
   */
  async function createRequested(target: Target, command: SelectEbaySellerSetup) {
    const unseen = new Map<string, EbaySetupError["code"]>();
    const requested = new Map<string, { key: string; revision: number; shipFrom: ChannelStorageLocationShipFrom }>();
    if (command.locationPairs.every((pair) => pair.merchantLocationKey !== null)) return { command, requested, unseen };
    const grant = await deps.ebayConnection.withSellerSetupCredential(
      target,
      async (db, envelope, material, capabilities): Promise<EbayGrant> => {
        await requireOpen(readerOn(db), target, envelope.environment);
        await requireGeneration(db, target, command.expectedSetupGeneration);
        if (!capabilities.includes("inventoryPublication")) throw new EbaySetupError("location-permission");
        return { environment: envelope.environment, accessToken: material.accessToken };
      },
    );
    for (const { storageLocationId, merchantLocationKey } of command.locationPairs) {
      const { revision } = await requireStorage(target.accountId, storageLocationId);
      if (merchantLocationKey !== null) continue;
      const shipFrom = usableShipFrom(
        (await deps.storageLocationAuthority.shipFrom?.({ accountId: target.accountId, storageLocationId })) ?? null,
      );
      requested.set(storageLocationId, { key: createdLocationKey(storageLocationId, shipFrom), revision, shipFrom });
    }
    const { location } = await readChosen(grant, command);
    if (command.locationPairs.some(({ merchantLocationKey: key }) => key !== null && !location(key)))
      throw new EbaySetupError("invalid-selection");
    const budget = AbortSignal.timeout(locationCreationBudgetMs);
    for (const { key, shipFrom } of requested.values()) {
      const existing = location(key);
      if (!existing) unseen.set(key, await createEbayLocation(grant, key, shipFrom, budget, deps.write));
      else if (existing.merchantLocationStatus !== "ENABLED")
        unseen.set(key, await enableEbayLocation(grant, key, budget, deps.write));
    }
    const locationPairs = command.locationPairs.map(({ storageLocationId, merchantLocationKey }) => ({
      storageLocationId,
      merchantLocationKey: merchantLocationKey ?? requested.get(storageLocationId)!.key,
    }));
    return { command: { ...command, locationPairs }, requested, unseen };
  }
  return {
    ...createEbayListingMatches(deps),
    async load(target: Target) {
      return deps.ebayConnection.withSellerSetupCredential(target, async (db, envelope, material, capabilities) => {
        await requireOpen(readerOn(db), target, envelope.environment);
        const selection = await readSetupSelection(db, target.accountId, target.connectionId);
        const lists = await readSetupLists(
          { environment: envelope.environment, accessToken: material.accessToken },
          deps.read,
        );
        const recorded = selection ? await readSetupProblems(db, target, selection.setupGeneration) : [];
        const { problems, over } = selection
          ? currentSetupProblems(recorded, selection, lists)
          : { problems: [], over: false };
        // New listings follow the check, so it has to see for itself that the seller fixed this on eBay.
        const rechecking =
          selection !== null && over && (await checkSetupAgain(db, target, selection.setupGeneration, now()));
        return {
          selection,
          lists,
          // With no check to come, what was recorded still stops listings.
          problems: over && !rechecking ? recorded : problems,
          rechecking,
          canCreateLocations: capabilities.includes("inventoryPublication"),
        };
      });
    },
    async select(target: Target, value: unknown, context: EventStoreContext) {
      const { command, requested, unseen } = await createRequested(target, parseSetupCommand(value));
      const save = (db: PgQueryable) =>
        deps.ebayConnection.withSellerSetupCredential(
          target,
          async (_db, envelope, material) => {
            const store: EventStore = {
              ...readerOn(db),
              appendToStream: (input) => deps.eventStore.appendToStreamInTransaction(db, input),
            };
            await requireOpen(store, target, envelope.environment);
            await requireGeneration(db, target, command.expectedSetupGeneration);
            const { lists, policies, location } = await readChosen(
              { environment: envelope.environment, accessToken: material.accessToken },
              command,
              AbortSignal.timeout(listsWithinTransactionMs),
            );
            const bindings: ChannelConnectionBinding[] = [];
            const locationPairs = [];
            for (const choice of command.locationPairs) {
              const key = choice.merchantLocationKey!;
              const item = location(key);
              if (!item) throw new EbaySetupError(unseen.get(key) ?? "invalid-selection");
              const authority = await requireStorage(target.accountId, choice.storageLocationId);
              const made = requested.get(choice.storageLocationId);
              if (made && item.merchantLocationStatus !== "ENABLED")
                throw new EbaySetupError(unseen.get(key) ?? "location-unconfirmed");
              // The storage location changed after its eBay location was made from it.
              if (made && made.revision !== authority.revision) throw new EbaySetupError("invalid-selection");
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
            if (!findSetupProblems(selection, lists).length) await reportFixed(db, target, selection, at, context);
            // Last, because a check only counts for the connection as this save leaves it.
            if (command.expectedSetupGeneration > 0) {
              await checkNewSetup(target, db, envelope, context, deps.censusLimits);
            }
            return { answer: { selection, status: result.state.status }, storedEvents: result.storedEvents };
          },
          db,
        );
      // The command handler records its events when it appends them, here before the commit. A caller waits for the
      // events an answer names, so they are kept from it until the transaction has stored them.
      const { answer, storedEvents } = await epochs.transaction([`connection/${target.connectionId}`], (db) =>
        runWithEventCommitMetadata(() => save(db)),
      );
      recordCommittedEvents(storedEvents, "channels");
      return answer;
    },
  };
}
export type EbaySellerSetupServices = ReturnType<typeof createEbaySellerSetupRuntime>;
