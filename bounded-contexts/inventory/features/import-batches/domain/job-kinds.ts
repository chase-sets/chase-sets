export const INVENTORY_IMPORT_CREATE_JOB_KINDS = [
  "create",
  "create-snapshot-v1",
  "create-connector-shadow-v1",
] as const;

export const INVENTORY_IMPORT_LEGACY_JOB_KIND = INVENTORY_IMPORT_CREATE_JOB_KINDS[0];
export const INVENTORY_IMPORT_SNAPSHOT_JOB_KIND = INVENTORY_IMPORT_CREATE_JOB_KINDS[1];
/**
 * A connector shadow's validation. Workers before the marker claim only the two kinds above, so
 * they never write a shadow's rows or counts during a rollout or rollback.
 */
export const INVENTORY_IMPORT_CONNECTOR_SHADOW_JOB_KIND = INVENTORY_IMPORT_CREATE_JOB_KINDS[2];
export const INVENTORY_IMPORT_COMMIT_JOB_KIND = "commit" as const;

export function isInventoryImportCreateJobKind(jobKind: string): boolean {
  return (INVENTORY_IMPORT_CREATE_JOB_KINDS as readonly string[]).includes(jobKind);
}
