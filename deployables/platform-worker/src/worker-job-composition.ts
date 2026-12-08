import {
  composeWorkerJobs,
  type WorkerJobInput,
  type WorkerJobRegistry,
} from "@chase-sets/platform-runtime/worker-jobs";
import { workerContextRegistry } from "./context-registry";
import { createInfrastructureScheduledRunners } from "./scheduled-runners";
import type { RevokeAgentGrantPaymentInstruments } from "@chase-sets/auth/server";
import type { GoogleShoppingWorkerPorts } from "@chase-sets/discovery/server";
import {
  bindAgentGrantPaymentInstrumentRevocation,
  createOrderPaymentDeadlineWorkerPorts,
} from "@chase-sets/payments/server";
import type { PlatformWorkerConfig } from "./config";

type PlatformWorkerJobInput = WorkerJobInput<PlatformWorkerConfig> &
  Readonly<{ ports: GoogleShoppingWorkerPorts & Readonly<Record<string, unknown>> }>;

export function createPlatformWorkerJobComposition(
  input: PlatformWorkerJobInput,
  retention: Pick<Parameters<typeof createInfrastructureScheduledRunners>[0], "workSignalCleanup" | "retentionSweep">,
  registry: WorkerJobRegistry<WorkerJobInput<PlatformWorkerConfig>> = workerContextRegistry,
) {
  const active = input.config.runtimeProfile !== "landing";
  const revokeAgentGrantPaymentInstruments: RevokeAgentGrantPaymentInstruments | undefined =
    bindAgentGrantPaymentInstrumentRevocation(input.runtime.services);
  const jobs = composeWorkerJobs(
    registry,
    {
      ...input,
      ports: {
        ...input.ports,
        revokeAgentGrantPaymentInstruments,
        ...createOrderPaymentDeadlineWorkerPorts(input.services),
      },
    },
    input.config.runtimeProfile,
    active
      ? [
          {
            order: 190,
            group: "scheduled",
            create: () => createInfrastructureScheduledRunners({ ...input, ...retention }),
          },
        ]
      : [],
  );
  input.logger.info("Worker registry jobs composed.", {
    type: "worker.registry-jobs",
    runtimeProfile: input.config.runtimeProfile,
    jobs: Object.entries(jobs).map(([group, runners]) => ({ group, names: runners.map((runner) => runner.name) })),
  });
  return jobs;
}
