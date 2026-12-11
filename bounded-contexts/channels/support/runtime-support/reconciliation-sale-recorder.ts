import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createInventoryExternalChannelSaleRecorderForPool,
  type RecordExternalChannelSale,
} from "@chase-sets/inventory/server";
import { accountScopedWorkerContext } from "./worker-jobs";

export function createChannelsWorkerExternalChannelSaleRecorder(
  pool: PgTransactionalPool,
  consumerPool?: PgTransactionalPool,
): RecordExternalChannelSale {
  return async (command) =>
    createInventoryExternalChannelSaleRecorderForPool(
      pool,
      accountScopedWorkerContext(command.accountId),
      consumerPool,
    )(command);
}
