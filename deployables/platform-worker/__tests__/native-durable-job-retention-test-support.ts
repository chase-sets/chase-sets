import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { PlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { workerContextRegistry } from "../src/context-registry";
import { NATIVE_JOBS } from "../src/native-jobs";
import { createInfrastructureScheduledRunners } from "../src/scheduled-runners";
import { censusRetention } from "./runner-census-test-support";

export const DURABLE_JOB_RETENTION = "durable-jobs.retention";
const { targetContextName, furtherContextNames } = NATIVE_JOBS[DURABLE_JOB_RETENTION];
/** The contexts the native job binds, in name order. */
export const durableJobContexts: readonly string[] = [targetContextName, ...furtherContextNames];

/** What the job calls in each context. */
const CLEANUPS = [
  ["catalog", "authoringBulkJobs", "pruneRetention"],
  ["catalog", "sourceObservations", "pruneSourceObservationJobRetention"],
  ["inventory", "importBatches", "pruneImportBatchJobRetention"],
  ["pricing", "recommendations", "pruneRecommendationJobRetention"],
  ["settlement", "payouts", "prunePayoutReconciliationJobRetention"],
  ["discovery", "googleShoppingSync", "pruneFullSyncJobRetention"],
] as const;
type Services = Record<string, Record<string, Record<string, (input: unknown) => Promise<unknown>>>>;

export const durableJobModule = (contextName: string) =>
  workerContextRegistry.find((entry) => entry.contextName === contextName)!.module;

/**
 * The worker's own job over each context's real services on the given pools. It
 * ends at its first failure; `settled` waits for the cleanups still running.
 */
export function createIncumbentDurableJobRetention(
  input: Readonly<{
    pools: Readonly<Record<string, PgTransactionalPool>>;
    controlPlane: Pick<PlatformControlPlane, "claimScheduledRunner" | "recordScheduledRunnerCompleted">;
    warn: (message: string, fields?: unknown) => void;
  }>,
) {
  const services: Services = Object.fromEntries(
    durableJobContexts.map((contextName) => {
      const module = durableJobModule(contextName) as unknown as Readonly<{
        createServices: (pool: PgTransactionalPool, ports: unknown) => Services[string];
      }>;
      const ports =
        contextName === "pricing"
          ? {
              commercialTermsResolver: createNoopCommercialTermsResolver(),
              channelConnectionIdentityReader: { resolve: async () => null },
            }
          : {};
      return [contextName, module.createServices(input.pools[contextName]!, ports)];
    }),
  );
  const running: Promise<unknown>[] = [];
  for (const [contextName, feature, name] of CLEANUPS) {
    const context = services[contextName]!;
    const cleanup = context[feature]![name]!;
    const followed = (window: unknown) => {
      const work = cleanup(window);
      running.push(work);
      return work;
    };
    services[contextName] = { ...context, [feature]: { ...context[feature], [name]: followed } };
  }
  const runner = createInfrastructureScheduledRunners({
    services,
    controlPlane: input.controlPlane as PlatformControlPlane,
    logger: { info: () => undefined, warn: input.warn },
    ...censusRetention,
  }).find(({ name }) => name === DURABLE_JOB_RETENTION);
  if (!runner) throw new Error("the worker has no durable job retention runner");
  return { runner, settled: () => Promise.allSettled(running) };
}
