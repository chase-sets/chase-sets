import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import {
  createDurableJobLaneRunners,
  createScheduledJobRunner,
  type WorkerJobInput,
} from "@chase-sets/platform-runtime/worker-jobs";
import type {
  GoogleShoppingSyncMerchantClient,
  GoogleShoppingSyncMode,
} from "../../features/google-shopping-operations/api/sync-job";
import type { DiscoveryServices } from "./services";

export function createDiscoveryDurableJobRetentionTasks(
  services: unknown,
  window: () => { completedBefore: Date; limit: number },
): readonly (() => Promise<number>)[] {
  const discovery = services as DiscoveryServices | undefined;
  const tasks: Array<() => Promise<number>> = [];
  if (discovery?.googleShoppingSync?.pruneFullSyncJobRetention) {
    tasks.push(() => discovery.googleShoppingSync!.pruneFullSyncJobRetention!(window()));
  }
  return tasks;
}

export type GoogleShoppingWorkerPorts = Readonly<{
  googleShoppingMerchantClientForMode: (mode: GoogleShoppingSyncMode) => GoogleShoppingSyncMerchantClient;
}>;

type GoogleShoppingJobConfig = Readonly<{
  googleMerchant: Readonly<{ syncEnabled: boolean; dryRun: boolean }>;
  googleShoppingMaintenanceIntervalMs: number | null;
  googleShoppingMaintenanceBatchSize: number;
  googleShoppingRefreshWindowDays: number;
  googleShoppingDiagnosticsIntervalMs: number | null;
  googleShoppingDiagnosticsBatchSize: number;
  googleShoppingDiagnosticsPreviousIssueChunkSize: number;
  workerId: string;
  leaseTtlMs: number;
}>;

export function createGoogleShoppingJobRunners({
  services,
  config: input,
  ports,
}: Pick<WorkerJobInput<GoogleShoppingJobConfig>, "services" | "config" | "ports">): readonly WorkerRunner[] {
  const discovery = services.discovery as DiscoveryServices | undefined;
  const processNextFullSyncJob = discovery?.googleShoppingSync?.processNextFullSyncJob;
  const processNextIncrementalSyncJob = discovery?.googleShoppingSync?.processNextIncrementalSyncJob;
  const processNextDiagnosticsRefreshJob = discovery?.googleShoppingSync?.processNextDiagnosticsRefreshJob;

  if (!processNextFullSyncJob && !processNextIncrementalSyncJob && !processNextDiagnosticsRefreshJob) {
    return [];
  }

  const { googleShoppingMerchantClientForMode } = (ports as Partial<GoogleShoppingWorkerPorts> | undefined) ?? {};
  if (!googleShoppingMerchantClientForMode) {
    throw new Error("Discovery Google Shopping durable jobs require the merchant client binding.");
  }

  return [
    ...(processNextFullSyncJob
      ? createDurableJobLaneRunners({
          workflowName: "discovery.google-shopping-full-sync-jobs",
          laneCount: 1,
          runLane: async (lane) => ({
            processed: await processNextFullSyncJob({
              claimOwnerId: `${input.workerId}:${lane.laneName}`,
              claimTtlMs: input.leaseTtlMs * 4,
              merchantClientForMode: googleShoppingMerchantClientForMode,
              signal: lane.runnerContext?.signal,
              throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
            }),
            lastGlobalPosition: "0" as never,
          }),
        })
      : []),
    ...(processNextIncrementalSyncJob
      ? createDurableJobLaneRunners({
          workflowName: "discovery.google-shopping-incremental-sync-jobs",
          laneCount: 1,
          runLane: async (lane) => ({
            processed: await processNextIncrementalSyncJob({
              claimOwnerId: `${input.workerId}:${lane.laneName}`,
              claimTtlMs: input.leaseTtlMs * 4,
              mode: input.googleMerchant.syncEnabled && !input.googleMerchant.dryRun ? "live" : "dry-run",
              merchantClientForMode: googleShoppingMerchantClientForMode,
              signal: lane.runnerContext?.signal,
              throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
            }),
            lastGlobalPosition: "0" as never,
          }),
        })
      : []),
    ...(processNextDiagnosticsRefreshJob
      ? createDurableJobLaneRunners({
          workflowName: "discovery.google-shopping-diagnostics-jobs",
          laneCount: 1,
          runLane: async (lane) => ({
            processed: await processNextDiagnosticsRefreshJob({
              claimOwnerId: `${input.workerId}:${lane.laneName}`,
              claimTtlMs: input.leaseTtlMs * 4,
              previousIssueChunkSize: input.googleShoppingDiagnosticsPreviousIssueChunkSize,
              merchantClientForMode: googleShoppingMerchantClientForMode,
              signal: lane.runnerContext?.signal,
              throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
            }),
            lastGlobalPosition: "0" as never,
          }),
        })
      : []),
  ];
}

export function createGoogleShoppingScheduledRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<GoogleShoppingJobConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const runners: WorkerRunner[] = [];
  const discovery = services.discovery as DiscoveryServices | undefined;
  if (
    discovery?.googleShoppingSync?.processScheduledMaintenanceSync &&
    input.googleMerchant.syncEnabled &&
    input.googleShoppingMaintenanceIntervalMs
  ) {
    runners.push(
      createScheduledJobRunner(
        "discovery.google-shopping-maintenance",
        input.googleShoppingMaintenanceIntervalMs,
        controlPlane,
        async () => {
          const processed = await discovery.googleShoppingSync!.processScheduledMaintenanceSync!({
            mode: input.googleMerchant.dryRun ? "dry-run" : "live",
            limit: input.googleShoppingMaintenanceBatchSize,
            refreshWindowDays: input.googleShoppingRefreshWindowDays,
          });
          logger.info("Google Shopping maintenance scan completed.", {
            type: "google-shopping.maintenance",
            processed,
            mode: input.googleMerchant.dryRun ? "dry-run" : "live",
          });
          return processed;
        },
      ),
    );
  }

  if (
    discovery?.googleShoppingSync?.processScheduledDiagnosticsRefresh &&
    input.googleMerchant.syncEnabled &&
    input.googleShoppingDiagnosticsIntervalMs
  ) {
    runners.push(
      createScheduledJobRunner(
        "discovery.google-shopping-diagnostics",
        input.googleShoppingDiagnosticsIntervalMs,
        controlPlane,
        async () => {
          const processed = await discovery.googleShoppingSync!.processScheduledDiagnosticsRefresh!({
            mode: input.googleMerchant.dryRun ? "dry-run" : "live",
            batchSize: input.googleShoppingDiagnosticsBatchSize,
          });
          logger.info("Google Shopping diagnostics refresh scan completed.", {
            type: "google-shopping.diagnostics",
            processed,
            mode: input.googleMerchant.dryRun ? "dry-run" : "live",
          });
          return processed;
        },
      ),
    );
  }
  return runners;
}
