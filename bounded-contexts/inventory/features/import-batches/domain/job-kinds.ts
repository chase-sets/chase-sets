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
/**
 * The one-time repair of Products on legacy rejected rows. It finished and nothing enqueues or
 * claims it any more; retention keeps its row because that row is the receipt.
 */
export const INVENTORY_IMPORT_PRODUCT_RESOLUTION_JOB_KIND = "inventory-import-product-resolution-maintenance" as const;

export function isInventoryImportCreateJobKind(jobKind: string): boolean {
  return (INVENTORY_IMPORT_CREATE_JOB_KINDS as readonly string[]).includes(jobKind);
}
