import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import {
  createDurableJobLaneRunners,
  type WorkerJobInput,
  type WorkerJobLogger,
} from "@chase-sets/platform-runtime/worker-jobs";
import type { InventoryServices } from "./services";

export function createInventoryDurableJobRetentionTasks(
  services: unknown,
  window: () => { completedBefore: Date; limit: number },
  logger: Pick<import("@chase-sets/platform-runtime/worker-jobs").WorkerJobLogger, "warn">,
): readonly (() => Promise<number>)[] {
  const inventory = services as InventoryServices | undefined;
  const tasks: Array<() => Promise<number>> = [];
  const stagedInputCreatedBefore = () => new Date(Date.now() - 24 * 60 * 60 * 1000);
  if (inventory?.importBatches?.pruneImportBatchJobRetention) {
    tasks.push(async () => {
      const result = await inventory.importBatches!.pruneImportBatchJobRetention!({
        ...window(),
        stagedInputCreatedBefore: stagedInputCreatedBefore(),
      });
      if (result.commitJobsHeld || !result.handoffs.complete) {
        logger.warn("Inventory import draft handoff scan held commit-job retention or did not finish its window.", {
          commitJobsHeld: result.commitJobsHeld,
          complete: result.handoffs.complete,
          pages: result.handoffs.pages,
          counts: result.handoffs.counts,
          findings: result.handoffs.findings.slice(0, 10),
        });
      }
      return result.jobs + result.stagedInputs + result.ledgerRecords + result.connectorShadows;
    });
  }
  return tasks;
}

export function readInventoryDurableWorkflowStatuses(services: unknown) {
  const inventory = services as InventoryServices | undefined;
  return [
    inventory?.importBatches?.getImportBatchWorkUnitSummary?.().then((summary) => ({
      workflowName: "inventory.import-batch",
      summary,
    })),
  ];
}

export type InventoryJobRunnerConfig = CreateInventoryJobRunnersConfig;

/** Matches channel SKUs a seller's answer or a Catalog change reopened, from the facts they already have. */
export function createInventoryChannelSkuRematchRunners({
  services,
}: Pick<WorkerJobInput<Readonly<Record<string, never>>>, "services">): readonly WorkerRunner[] {
  const links = (services.inventory as InventoryServices | undefined)?.channelSkuLinks;
  if (!links?.rematchKnownFacts) return [];
  return createDurableJobLaneRunners({
    workflowName: "inventory.channel-sku-rematch",
    laneCount: 1,
    runLane: async () => ({ processed: await links.rematchKnownFacts(), lastGlobalPosition: "0" as never }),
  });
}
type CreateInventoryJobRunnersConfig = Readonly<{
  inventoryImportBatchJobLaneCount: number;
  workerId: string;
  leaseTtlMs: number;
  inventoryImportBatchJobWorkflowMaxActiveClaims: number;
  inventoryImportBatchJobMaxActiveClaimsPerJob: number;
}>;
export function createInventoryJobRunners({
  services,
  config: input,
  logger,
}: Pick<WorkerJobInput<CreateInventoryJobRunnersConfig>, "services" | "config"> &
  Readonly<{ logger: Pick<WorkerJobLogger, "warn" | "error"> }>): readonly WorkerRunner[] {
  const inventory = services.inventory as InventoryServices | undefined;
  const processNextImportBatchJob = inventory?.importBatches?.processNextImportBatchJob;
  const processNextImportDraftListingDelivery = inventory?.importBatches?.processNextImportDraftListingDelivery;

  if (!processNextImportBatchJob && !processNextImportDraftListingDelivery) return [];

  return createDurableJobLaneRunners({
    workflowName: "inventory.import-batch-jobs",
    laneCount: input.inventoryImportBatchJobLaneCount,
    runLane: async (lane) => {
      // Its claim runs out, so a delivery that stopped is tried again. The seller's import doesn't wait for that.
      const draftDeliveryResult = (await processNextImportDraftListingDelivery?.().catch((error: unknown) => {
        logger.error("Inventory draft listing delivery stopped before it was stored.", {
          type: "inventory.import-draft-listing.delivery.interrupted",
          error,
        });
      })) ?? { outcome: "idle" as const };
      if (draftDeliveryResult.outcome === "requeued") {
        logger.warn("Inventory draft listing delivery requeued.", {
          type: "inventory.import-draft-listing.delivery.requeued",
          messageId: draftDeliveryResult.messageId,
          attempts: draftDeliveryResult.attempts,
          code: draftDeliveryResult.code,
        });
      } else if (draftDeliveryResult.outcome === "failed") {
        logger.error("Inventory draft listing delivery failed permanently.", {
          type: "inventory.import-draft-listing.delivery.failed",
          messageId: draftDeliveryResult.messageId,
          attempts: draftDeliveryResult.attempts,
          code: draftDeliveryResult.code,
        });
      }
      return {
        processed:
          (processNextImportBatchJob
            ? await processNextImportBatchJob({
                claimOwnerId: `${input.workerId}:${lane.laneName}`,
                claimTtlMs: input.leaseTtlMs * 4,
                workflowMaxActiveClaims: input.inventoryImportBatchJobWorkflowMaxActiveClaims,
                jobMaxActiveClaims: input.inventoryImportBatchJobMaxActiveClaimsPerJob,
                laneName: lane.laneName,
                signal: lane.runnerContext?.signal,
                throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
              })
            : 0) + (draftDeliveryResult.outcome === "idle" ? 0 : 1),
        lastGlobalPosition: "0" as never,
      };
    },
  });
}
