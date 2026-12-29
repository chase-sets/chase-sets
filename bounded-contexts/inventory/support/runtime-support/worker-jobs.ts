import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import {
  createDurableJobLaneRunners,
  createScheduledJobRunner,
  type WorkerJobInput,
  type WorkerJobLogger,
} from "@chase-sets/platform-runtime/worker-jobs";
import { recordHeldCertificates } from "../../features/inventory-items/read-model/certified-slabs";
import type { InventoryServices } from "./services";

/** Who a pass acts as. Each Hold is ended under its own tenant and seller account. */
const SYSTEM_CONTEXT = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_identity_system" as never,
    forAccountId: "acc_identity_system" as never,
  },
};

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

/** Gives stock back when the checkout that held it was abandoned. */
export function createInventoryCheckoutHoldExpiryRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<Readonly<Record<string, never>>>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const holds = (services.inventory as InventoryServices | undefined)?.holds;
  if (!holds?.sweepDueCheckoutHolds) return [];
  const type = "inventory.checkout-hold-expiry";
  return [
    createScheduledJobRunner(type, 60_000, controlPlane, async () => {
      const { problems, ...result } = await holds.sweepDueCheckoutHolds({}, SYSTEM_CONTEXT);
      for (const problem of problems) logger.warn("A lapsed checkout hold was not ended.", { type, ...problem });
      if (result.checked > 0) logger.info("Lapsed checkout holds followed up.", { type, result });
      return result.checked;
    }),
  ];
}

/** Records certification numbers in stock that code from before these records stored, and counts those held twice. */
export function createInventoryCertificateRecordRunners({
  services,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<Readonly<Record<string, never>>>,
  "services" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const db = (services.inventory as InventoryServices | undefined)?.db;
  if (!db) return [];
  const type = "inventory.certificate-records";
  return [
    createScheduledJobRunner(type, 3_600_000, controlPlane, async () => {
      const result = await recordHeldCertificates(db);
      if (result.recorded > 0 || result.heldTwice > 0)
        logger.info("Certification numbers in stock were recorded.", { type, result });
      return result.recorded;
    }),
  ];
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
