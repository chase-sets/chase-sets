import { createScheduledJobRunner, type WorkerJobLogger } from "@chase-sets/platform-runtime/worker-jobs";
import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import { createWorkSignalCleanupRunner } from "@chase-sets/platform-runtime/projection-wake-scheduler";
import { createRetentionSweepRunner } from "@chase-sets/platform-runtime/retention-sweep";
import type { PlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { createDiscoveryDurableJobRetentionTasks } from "@chase-sets/discovery/server";
import { createCatalogDurableJobRetentionTasks, readCatalogDurableWorkflowStatuses } from "@chase-sets/catalog/server";
import {
  createInventoryDurableJobRetentionTasks,
  readInventoryDurableWorkflowStatuses,
} from "@chase-sets/inventory/server";
import { createPricingDurableJobRetentionTasks, readPricingDurableWorkflowStatuses } from "@chase-sets/pricing/server";
import {
  createSettlementDurableJobRetentionTasks,
  readSettlementDurableWorkflowStatuses,
} from "@chase-sets/settlement/server";
type ScheduledRunnerLogger = Pick<WorkerJobLogger, "info" | "warn">;

export async function collectDurableWorkflowStatuses(services: Readonly<Record<string, unknown>>) {
  const summaries = await Promise.all([
    ...readCatalogDurableWorkflowStatuses(services.catalog),
    ...readInventoryDurableWorkflowStatuses(services.inventory),
    ...readPricingDurableWorkflowStatuses(services.pricing),
    ...readSettlementDurableWorkflowStatuses(services.settlement),
  ]);
  return summaries.filter(Boolean);
}

export function createInfrastructureScheduledRunners({
  services,
  controlPlane,
  logger,
  workSignalCleanup,
  retentionSweep,
}: {
  services: Readonly<Record<string, unknown>>;
  controlPlane: PlatformControlPlane;
  logger: ScheduledRunnerLogger;
  workSignalCleanup: () => Omit<Parameters<typeof createWorkSignalCleanupRunner>[0], "controlPlane">;
  retentionSweep: () => Omit<Parameters<typeof createRetentionSweepRunner>[0], "controlPlane">;
}): readonly WorkerRunner[] {
  const durableJobRetention = createDurableJobRetentionTask(services, logger);
  const runners: WorkerRunner[] = [];
  if (durableJobRetention) {
    runners.push(createScheduledJobRunner("durable-jobs.retention", 60 * 60 * 1000, controlPlane, durableJobRetention));
  }
  return [
    ...runners,
    createWorkSignalCleanupRunner({ controlPlane, ...workSignalCleanup() }),
    createRetentionSweepRunner({ controlPlane, ...retentionSweep() }),
  ];
}
function createDurableJobRetentionTask(
  services: Readonly<Record<string, unknown>>,
  logger: ScheduledRunnerLogger,
): (() => Promise<number>) | null {
  const window = () => ({ completedBefore: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000), limit: 500 });
  const tasks = [
    ...createCatalogDurableJobRetentionTasks(services.catalog, window),
    ...createInventoryDurableJobRetentionTasks(services.inventory, window, logger),
    ...createPricingDurableJobRetentionTasks(services.pricing, window),
    ...createSettlementDurableJobRetentionTasks(services.settlement, window),
    ...createDiscoveryDurableJobRetentionTasks(services.discovery, window),
  ];

  if (tasks.length === 0) {
    return null;
  }

  return async () => {
    const counts = await Promise.all(tasks.map((task) => task()));
    const deleted = counts.reduce((sum, count) => sum + count, 0);
    logger.info("Durable job retention completed.", {
      type: "durable-jobs.retention",
      deleted,
    });
    return deleted;
  };
}
