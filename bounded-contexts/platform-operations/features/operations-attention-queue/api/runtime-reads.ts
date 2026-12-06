import type {
  loadBlockedProjectionState,
  loadWakeStatus,
} from "@chase-sets/platform-runtime/projection-operations-routes";
import type { OperationsAttentionRuntimeReads } from "../../../support/runtime-support/services";
import { normalizeProjectionOperationsSnapshot } from "../../projection-operations/read-model/contracts";
import { normalizeWakeStatusSnapshot } from "../../projection-operations/read-model/wake-status-contracts";

export function createOperationsAttentionRuntimeReads(
  observations: Readonly<{
    loadBlockedProjectionState: () => ReturnType<typeof loadBlockedProjectionState>;
    loadWakeStatus: () => ReturnType<typeof loadWakeStatus>;
  }>,
): OperationsAttentionRuntimeReads {
  return {
    loadBlockedProjections: async () =>
      normalizeProjectionOperationsSnapshot(await observations.loadBlockedProjectionState()).blockedProjections,
    loadWakeStatus: async () => {
      const { generatedAt, wakeStore } = normalizeWakeStatusSnapshot(await observations.loadWakeStatus());
      return { generatedAt, wakeStore };
    },
  };
}
