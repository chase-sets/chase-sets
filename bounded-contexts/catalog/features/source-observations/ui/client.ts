import { createSourceObservationIntegrationClient } from "./client-support/integration";
import { createSourceObservationReviewClient } from "./client-support/review";
import type { SourceObservationClientTransport } from "./client-support/transport";
import { createSourceObservationWorkbenchClient } from "./client-support/workbench";

export function createSourceObservationsClient(transport: SourceObservationClientTransport) {
  return {
    ...createSourceObservationWorkbenchClient(transport),
    ...createSourceObservationReviewClient(transport),
    ...createSourceObservationIntegrationClient(transport),
  };
}
