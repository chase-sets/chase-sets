import { eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres";
import { inventoryMutationAttemptSchemaMigrations, inventoryMutationAttemptSchemaSql } from "./mutation-attempt-schema";
import { inventoryCatalogItemSchemaMigrations, inventoryCatalogItemSchemaSql } from "../catalog-item-support/schema";
import {
  inventoryHoldCheckoutExpirySchemaMigrations,
  inventoryHoldSchemaMigrations,
  inventoryHoldSchemaSql,
  inventoryHoldSourceIndexSchemaMigrations,
  inventoryHoldStockHistorySchemaMigrations,
  inventoryHoldWithoutPlacementSchemaMigrations,
} from "../../features/holds/read-model/schema";
import { inventoryHoldCollisionSchemaSql } from "../../features/hold-collisions/read-model/schema";
import {
  inventoryImportBatchSchemaMigrations,
  inventoryImportBatchSchemaSql,
} from "../../features/import-batches/read-model/schema";
import {
  inventoryItemSchemaMigrations,
  inventoryItemSchemaSql,
} from "../../features/inventory-items/read-model/schema";
import { inventoryReservationSchemaSql } from "../../features/reservations/read-model/schema";
import { inventoryRestockDecisionSchemaSql } from "../../features/restock-decisions/read-model/schema";
import { inventoryRecoveredItemSchemaSql } from "../../features/recovered-items/read-model/schema";
import { inventoryStorageLocationSchemaSql } from "../../features/storage-locations/read-model/schema";
import {
  inventoryChannelStockAllocationSchemaMigrations,
  inventoryChannelStockAllocationSchemaSql,
} from "../../features/channel-allocations/read-model/schema";
import {
  inventoryChannelSkuLinkSchemaMigrations,
  inventoryChannelSkuLinkSchemaSql,
} from "../../features/channel-sku-links/read-model/schema";
import {
  inventoryTurnaroundSchemaMigrations,
  inventoryTurnaroundSchemaSql,
} from "../../features/turnaround/read-model/schema";

export const inventorySchemaSql = [
  eventCorePostgresSchemaSql,
  inventoryMutationAttemptSchemaSql,
  inventoryCatalogItemSchemaSql,
  inventoryStorageLocationSchemaSql,
  inventoryItemSchemaSql,
  inventoryRestockDecisionSchemaSql,
  inventoryRecoveredItemSchemaSql,
  inventoryImportBatchSchemaSql,
  inventoryHoldSchemaSql,
  inventoryHoldCollisionSchemaSql,
  inventoryReservationSchemaSql,
  inventoryChannelStockAllocationSchemaSql,
  inventoryChannelSkuLinkSchemaSql,
  inventoryTurnaroundSchemaSql,
].join("\n\n");

export const inventorySchemaMigrations = [
  ...inventoryMutationAttemptSchemaMigrations,
  ...inventoryItemSchemaMigrations,
  ...inventoryHoldSchemaMigrations,
  ...inventoryHoldSourceIndexSchemaMigrations,
  ...inventoryHoldStockHistorySchemaMigrations,
  ...inventoryHoldCheckoutExpirySchemaMigrations,
  ...inventoryHoldWithoutPlacementSchemaMigrations,
  ...inventoryCatalogItemSchemaMigrations,
  ...inventoryImportBatchSchemaMigrations,
  ...inventoryChannelStockAllocationSchemaMigrations,
  ...inventoryChannelSkuLinkSchemaMigrations,
  ...inventoryTurnaroundSchemaMigrations,
] as const;
