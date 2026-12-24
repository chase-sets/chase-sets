import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import {
  ensureMcpActorAccount,
  readMcpStringArgument,
  readMcpTypedIdArgument,
  type McpToolHandler,
} from "@chase-sets/platform-runtime/mcp";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import { validateInventoryMutationBody } from "../../../support/runtime-support/mutation-boundary";
import { StockIntakeLineError, type StockIntakeServices } from "./stock-intake";

function requiredText(args: Readonly<Record<string, unknown>>, key: string) {
  const value = readMcpStringArgument(args, key);
  if (!value) throw new Error(`${key} is required.`);
  return value;
}

export function createStockIntakeMcpHandlers(services: StockIntakeServices): Readonly<Record<string, McpToolHandler>> {
  return {
    "inventory.list-intake-cards": async ({ actor, arguments: args }) => {
      const { accountId } = ensureMcpActorAccount(actor, requiredText(args, "accountId"));
      const ids = Array.isArray(args.catalogItemIds) ? args.catalogItemIds.map(String) : [];
      const items = await services.readIntakeCards(accountId, ids);
      return { accountId, items, total: items.length, count: items.length };
    },
    "inventory.add-stock": async ({ actor, arguments: args }) => {
      const scoped = ensureMcpActorAccount(actor, requiredText(args, "accountId"));
      if (args.dryRun === true) throw new Error("dryRun is not supported when adding stock.");
      const { accountId: _account, idempotencyKey: _key, confirmationText: _text, dryRun: _dryRun, ...body } = args;
      validateInventoryMutationBody(body, [
        "storageLocationId",
        "lines",
        "acquisitionCostAmount",
        "acquisitionCostCurrencyCode",
      ]);
      try {
        const result = await services.intakeStock(
          {
            accountId: scoped.accountId as AccountId,
            storageLocationId: readMcpTypedIdArgument(args, "storageLocationId", "loc"),
            lines: args.lines as Parameters<StockIntakeServices["intakeStock"]>[0]["lines"],
            acquisitionCostAmount: readMcpStringArgument(args, "acquisitionCostAmount"),
            acquisitionCostCurrencyCode: readMcpStringArgument(args, "acquisitionCostCurrencyCode"),
          },
          withInventoryMutationAttempt(createActorEventStoreContext(scoped), requiredText(args, "idempotencyKey")),
        );
        return { accountId: scoped.accountId, ...result, status: "added" };
      } catch (error) {
        if (!(error instanceof StockIntakeLineError)) throw error;
        throw new Error(`Line ${error.lineIndex + 1} (${error.catalogItemId}): ${error.message} Nothing was added.`);
      }
    },
  };
}
