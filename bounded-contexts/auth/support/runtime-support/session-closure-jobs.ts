import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";
import { createSessionClosureRecovery } from "../../features/sessions/api/closure-recovery";
import type { AuthServices } from "./services";

export function createAuthSessionClosureRecoveryRunners({
  services,
  controlPlane,
}: Pick<WorkerJobInput<Readonly<{}>>, "services" | "controlPlane">): readonly WorkerRunner[] {
  const auth = services.auth as Partial<Pick<AuthServices, "db" | "sessionEpochs">> | undefined;
  if (!auth?.db || !auth.sessionEpochs) return [];
  return [
    createScheduledJobRunner(
      "auth.session-closure-recovery",
      60_000,
      controlPlane,
      createSessionClosureRecovery(auth.db, auth.sessionEpochs),
    ),
  ];
}
