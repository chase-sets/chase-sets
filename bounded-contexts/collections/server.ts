/**
 * React-free server surface of the Collections context.
 *
 * It names only what other packages import. Saved List slices import each other's files directly.
 */
export { createSavedListAnalyticsRecorder } from "./features/saved-lists/api/analytics-telemetry";
export { createSavedListAdditionTokens } from "./features/saved-lists/api/discovery-runtime";
export { createSavedListRuntime } from "./features/saved-lists/api/runtime";
export type {
  AddProductToSavedListRequest,
  SavedListAdditionResponse,
} from "./features/saved-lists/api/discovery-contracts";
export type { SavedListLineOperation } from "./features/saved-lists/api/runtime";
export type {
  SavedListId,
  SavedListProductSelection,
  SavedListVisibility,
} from "./features/saved-lists/domain/contracts";
export type { SavedListInventoryImportBatchCreator } from "./features/saved-lists/integrations/inventory-handoff";
export type { CollectionsHostPorts } from "./support/runtime-support/services";
