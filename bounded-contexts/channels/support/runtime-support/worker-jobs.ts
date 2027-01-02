import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import { createDurableJobLaneRunners } from "@chase-sets/platform-runtime/worker-jobs";
import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";
import type { ChannelsServices } from "./services";
import { isChannelsServices } from "./services";
import { createEbayReceiptExpiryRunner } from "../../features/ebay-account-deletion/api/expiry-runner";
import { createEbayAccountDeletionConsumerRunner } from "../../features/ebay-account-deletion/api/consumer-runner";
import type { ChannelProviderRegistry } from "../../features/publication-port/domain/contracts";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { ebayCredentialMaintenancePolicy } from "../../features/ebay-connection/domain/credential-maintenance";
import {
  createInventoryExternalChannelSaleRecorderForPool,
  createInventoryExternalChannelSaleCancellationForPool,
  type CancelExternalChannelSale,
  type RecordExternalChannelSale,
  createInventoryChannelSaleHoldsForPool,
  type InventoryChannelSaleHolds,
} from "@chase-sets/inventory/server";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { sellerInventoryTenantId } from "../../features/reconciliation/api/sale-recorder";

export function createChannelsEbaySellerSetupReconciliationRunners({
  services,
}: Pick<WorkerJobInput<Readonly<{}>>, "services">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels)) return [];
  return [
    {
      name: "channels.ebay-seller-setup-reconciliation",
      kind: "job",
      // The host still holds the job lease; the schedule CAS is the only time gate.
      runOnce: async () => ({
        processed: await channels.ebaySellerSetupReconciliation.sweep(),
        lastGlobalPosition: "0" as never,
      }),
    },
  ];
}

export function createChannelsEbayCredentialRefreshRunners({
  services,
  controlPlane,
}: Pick<WorkerJobInput<Readonly<{}>>, "services" | "controlPlane">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels) || !channels.ebayConnection?.enabled) return [];
  const maintenance = channels.ebayConnection.credentialRefresh;
  return [
    createScheduledJobRunner(
      "channels.ebay-credential-refresh",
      ebayCredentialMaintenancePolicy.defaultValue.sweepSeconds * 1000,
      controlPlane,
      () => maintenance.sweep(),
    ),
  ];
}

type CreateChannelsEbayAccountDeletionReceiptExpiryRunnersConfig = Readonly<{}>;
export function createChannelsEbayAccountDeletionConsumerRunners({
  services,
  controlPlane,
  logger,
}: Pick<WorkerJobInput<Readonly<{}>>, "services" | "controlPlane" | "logger">): readonly WorkerRunner[] {
  const channels = services.channels;
  return isChannelsServices(channels)
    ? [createEbayAccountDeletionConsumerRunner(channels.ebayAccountDeletionConsumer, logger, controlPlane)]
    : [];
}

export function createChannelsEbayAccountDeletionReceiptExpiryRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateChannelsEbayAccountDeletionReceiptExpiryRunnersConfig>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const channels = services.channels;
  const runners: WorkerRunner[] = [];
  if (isChannelsServices(channels)) {
    runners.push(createEbayReceiptExpiryRunner(channels.ebayReceiptExpiry, logger, undefined, controlPlane));
  }
  return runners;
}

type CreateChannelsConnectorLivenessSweepRunnersConfig = Readonly<{
  channelsConnectorLivenessSweepIntervalMs: number | null;
}>;
export function createChannelsConnectorLivenessSweepRunners({
  services,
  config: input,
  controlPlane,
}: Pick<
  WorkerJobInput<CreateChannelsConnectorLivenessSweepRunnersConfig>,
  "services" | "config" | "controlPlane"
>): readonly WorkerRunner[] {
  const channels = services.channels;
  const runners: WorkerRunner[] = [];
  if (input.channelsConnectorLivenessSweepIntervalMs && isChannelsServices(channels)) {
    runners.push(
      createScheduledJobRunner(
        "channels.connector-liveness-sweep",
        input.channelsConnectorLivenessSweepIntervalMs,
        controlPlane,
        async () => {
          const result = await channels.connectionHealth.sweepConnectorLiveness({
            now: new Date().toISOString(),
            limit: 100,
          });
          return result.accepted;
        },
      ),
    );
  }
  return runners;
}

export function createChannelsEbayListingCheckRunners({
  services,
}: Pick<WorkerJobInput<Readonly<{}>>, "services">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels) || !channels.ebaySellerSetup) return [];
  const { ebaySellerSetup: setup, ebayNewListings } = channels;
  return createDurableJobLaneRunners({
    workflowName: "channels.ebay-listing-checks",
    laneCount: 1,
    // A check first: new listings are only sent when what eBay has is known.
    runLane: async () => ({
      processed: (await setup.processListingCheck()) || (await ebayNewListings.processNewListings()),
      lastGlobalPosition: "0" as never,
    }),
  });
}

export function createChannelsEbayListingLabelRunners({
  services,
}: Pick<WorkerJobInput<Readonly<{}>>, "services">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels) || !channels.ebayConnection?.enabled) return [];
  const { ebayListingLabels } = channels;
  return createDurableJobLaneRunners({
    workflowName: "channels.ebay-listing-labels",
    laneCount: 1,
    runLane: async () => ({
      processed: await ebayListingLabels.processListingLabels(),
      lastGlobalPosition: "0" as never,
    }),
  });
}

export function createChannelsEbayListingStockRunners({
  services,
}: Pick<WorkerJobInput<Readonly<{}>>, "services">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels) || !channels.ebayConnection?.enabled) return [];
  const { ebayListingStock } = channels;
  return createDurableJobLaneRunners({
    workflowName: "channels.ebay-listing-stock",
    laneCount: 1,
    runLane: async () => ({
      processed: await ebayListingStock.processStockLists(),
      lastGlobalPosition: "0" as never,
    }),
  });
}

/** Runs where the setting is off too, because it also removes what no longer belongs to a connection. */
export function createChannelsEbayListingPhotoRunners({
  services,
}: Pick<WorkerJobInput<Readonly<{}>>, "services">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels) || !channels.ebayConnection?.enabled) return [];
  const { ebayListingPhotos } = channels;
  return createDurableJobLaneRunners({
    workflowName: "channels.ebay-listing-photos",
    laneCount: 1,
    runLane: async () => ({
      processed: await ebayListingPhotos.processListingPhotos(),
      lastGlobalPosition: "0" as never,
    }),
  });
}

/** Keeps cards off sale here whose eBay listing sold or ended, and puts them back once that is settled. */
export function createChannelsEbayCardOriginRunners({
  services,
  controlPlane,
}: Pick<WorkerJobInput<Readonly<{}>>, "services" | "controlPlane">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels) || !channels.ebayConnection?.enabled) return [];
  const { ebayCardOrigins } = channels;
  return [
    createScheduledJobRunner("channels.ebay-card-origins", 30_000, controlPlane, () =>
      ebayCardOrigins.processCardOrigins(),
    ),
  ];
}

/** Notices what sellers changed on eBay itself. Off, no listing is looked at. */
export function createChannelsEbayListingComparisonRunners({
  services,
  controlPlane,
}: Pick<WorkerJobInput<Readonly<{}>>, "services" | "controlPlane">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels) || !channels.ebayConnection?.enabled || !channels.ebayOutsideChanges.enabled)
    return [];
  const { ebayOutsideChanges } = channels;
  return [
    createScheduledJobRunner("channels.ebay-listing-comparison", 60_000, controlPlane, () =>
      ebayOutsideChanges.compareListings(),
    ),
  ];
}

/** Looks once a day whether every managed listing is as Chase Sets wants it. Off, none is looked at. */
export function createChannelsListingRecheckRunners({
  services,
  controlPlane,
  logger,
}: Pick<WorkerJobInput<Readonly<{}>>, "services" | "controlPlane" | "logger">): readonly WorkerRunner[] {
  const channels = services.channels;
  if (!isChannelsServices(channels) || !channels.channelListingRecheck.enabled) return [];
  const { channelListingRecheck } = channels;
  return [
    createScheduledJobRunner("channels.listing-recheck", 60_000, controlPlane, async () => {
      const started = await channelListingRecheck.recheckNext();
      if (!started) return 0;
      logger.info("Channel listing check started.", { type: "channels.listing-recheck.started", ...started });
      return 1;
    }),
  ];
}

type CreateChannelsOutboundRunnersConfig = Readonly<{ workerId: string }>;
export function createChannelsOutboundRunners({
  services,
  config: input,
}: Pick<WorkerJobInput<CreateChannelsOutboundRunnersConfig>, "services" | "config">): readonly WorkerRunner[] {
  const candidate = services.channels;
  if (!isChannelsServices(candidate)) return [];
  const registry = candidate.providerRegistry;

  return createDurableJobLaneRunners({
    workflowName: "channels.outbound-operations",
    laneCount: 1,
    runLane: async (lane) => {
      const recovery = await candidate.outboundSync.recoverExpiredClaimedOperations().then(
        (recovered) => ({ kind: "recovered" as const, recovered }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      );
      const scheduling = await candidate.outboundSync.scheduleDueOrderPulls({ registry }).then(
        (scheduled) => ({ kind: "scheduled" as const, scheduled }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      );
      const liveExports = await candidate.outboundSync.scheduleDueLiveExports({ registry }).then(
        (scheduled) => ({ kind: "scheduled" as const, scheduled }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      );
      const processed = await candidate.outboundSync.processNextInlineOperation({
        registry,
        claimOwnerId: `${input.workerId}:${lane.laneName}`,
      });
      // A recovery or scheduler failure never stalls this pass's listing work, then fails the pass so the
      // worker's existing failure observer, runner status and backoff report it.
      if (recovery.kind === "failed") throw recovery.error;
      if (scheduling.kind === "failed") throw scheduling.error;
      if (liveExports.kind === "failed") throw liveExports.error;
      return {
        processed: recovery.recovered + scheduling.scheduled + liveExports.scheduled + processed,
        lastGlobalPosition: "0" as never,
      };
    },
  });
}

export function createChannelsReconciliationRunners(
  input: Readonly<{
    services: ChannelsServices;
    controlPlane: PlatformControlPlane;
    registry?: ChannelProviderRegistry;
  }>,
): readonly WorkerRunner[] {
  return [
    // A health result that cannot be delivered still lets every connection run, then fails the pass so the runner
    // reports it.
    createScheduledJobRunner("channels-drift-reconciliation", 60_000, input.controlPlane, async () => {
      const { reconciliation, connectionHealth } = input.services;
      const failures: unknown[] = [];
      let reconciled = 0;
      const deliverHealth = async () => {
        await reconciliation.deliverHealthObservations(connectionHealth, accountScopedWorkerContext);
      };
      const reconcile = async () => {
        const results = await reconciliation.reconcileDueConnections(
          {
            registry: input.registry ?? input.services.providerRegistry,
            sourceAttempt: 1,
            readConnectionHealth: connectionHealth.readConnectionHealth,
            limit: 100,
          },
          accountScopedWorkerContext,
        );
        reconciled = results.length;
      };
      for (const step of [deliverHealth, reconcile, deliverHealth])
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      if (failures.length) throw failures[0];
      return reconciled;
    }),
    // TCGplayer connection housekeeping. Seller market evidence withdrawals queued by disconnects
    // are published here, apart from the disconnect transaction. A failure in one half still lets
    // the other run, then fails the pass so the runner reports it.
    createScheduledJobRunner("channels-tcgplayer-orders", 60_000, input.controlPlane, async () => {
      const withdrawals = await input.services.connectorFeed.publishSellerMarketEvidenceWithdrawals().then(
        (published) => ({ kind: "published" as const, published }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      );
      const interpreted = await input.services.tcgplayerOrders.interpretDueConnections();
      if (withdrawals.kind === "failed") throw withdrawals.error;
      return interpreted + withdrawals.published;
    }),
    // Side by side, so a slow one never delays the others. The pass still fails so the runner reports it.
    createScheduledJobRunner("channels-ebay-orders", 60_000, input.controlPlane, async () => {
      const { ebayOrders, ebayPublication } = input.services;
      const steps = await Promise.allSettled([
        ebayOrders.sendDueShipments(),
        ebayPublication.resumeListings(),
        ebayOrders.readDueOrders(),
      ]);
      let done = 0;
      for (const step of steps) {
        if (step.status === "rejected") throw step.reason;
        done += step.value;
      }
      return done;
    }),
    // Listings are linked, and stopped ones continue, from the newest Live inventory, so that is stored first. Then
    // listings a finished manual sync still holds paused go back on sale. A failure in one step still lets the others
    // run, then fails the pass so the runner reports it.
    createScheduledJobRunner("channels-live-export-snapshots", 60_000, input.controlPlane, async () => {
      const { liveExportSnapshots, manualSync, outboundSync } = input.services;
      const failures: unknown[] = [];
      let done = 0;
      for (const step of [
        () => liveExportSnapshots.consumeDueConnections(),
        () => liveExportSnapshots.linkDueListings(),
        () => outboundSync.resumeUnconfirmedListings(),
        () => manualSync.resumeEndedRuns(accountScopedWorkerContext),
      ])
        try {
          done += await step();
        } catch (error) {
          failures.push(error);
        }
      if (failures.length) throw failures[0];
      return done;
    }),
    createScheduledJobRunner("channels-order-fulfillment-observations", 60_000, input.controlPlane, async () =>
      input.services.fulfillmentObservations.interpretDueConnections(),
    ),
  ];
}
export function accountScopedWorkerContext(accountId: string): EventStoreContext {
  return {
    tenantId: "tnt_channels_worker" as never,
    audit: {
      performedByUserId: "usr_channels_worker" as never,
      forAccountId: accountId as never,
    },
  };
}

export function createChannelsWorkerExternalChannelSaleRecorder(
  pool: PgTransactionalPool,
  consumerPool?: PgTransactionalPool,
): RecordExternalChannelSale {
  return async (command) =>
    createInventoryExternalChannelSaleRecorderForPool(
      pool,
      { ...accountScopedWorkerContext(command.accountId), tenantId: sellerInventoryTenantId },
      consumerPool,
    )(command);
}

/** Tells Inventory that a channel cancelled a sale the recorder above recorded, as the same writer. */
export function createChannelsWorkerExternalChannelSaleCanceller(
  pool: PgTransactionalPool,
  consumerPool?: PgTransactionalPool,
): CancelExternalChannelSale {
  return async (command) =>
    createInventoryExternalChannelSaleCancellationForPool(
      pool,
      { ...accountScopedWorkerContext(command.accountId), tenantId: sellerInventoryTenantId },
      consumerPool,
    )(command);
}

/** Holds stock for a sale the recorder above will record once the seller says which card it was. */
export function createChannelsWorkerChannelSaleHolds(
  pool: PgTransactionalPool,
  consumerPool?: PgTransactionalPool,
): InventoryChannelSaleHolds {
  const holds = (accountId: string) =>
    createInventoryChannelSaleHoldsForPool(
      pool,
      { ...accountScopedWorkerContext(accountId), tenantId: sellerInventoryTenantId },
      consumerPool,
    );
  return {
    hold: (command) => holds(command.accountId).hold(command),
    release: (command) => holds(command.accountId).release(command),
  };
}
type CreateChannelsScheduledReconciliationRunnersConfig = Readonly<{}>;
export function createChannelsScheduledReconciliationRunners({
  services,
  controlPlane,
}: Pick<
  WorkerJobInput<CreateChannelsScheduledReconciliationRunnersConfig>,
  "services" | "controlPlane"
>): readonly WorkerRunner[] {
  const channels = services.channels;
  return isChannelsServices(channels) ? createChannelsReconciliationRunners({ services: channels, controlPlane }) : [];
}
