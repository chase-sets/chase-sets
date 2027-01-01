import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import {
  ensureMcpActorAccount,
  readMcpStringArgument,
  readMcpTypedIdArgument,
  type McpToolHandler,
} from "@chase-sets/platform-runtime/mcp";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import type { StockIntakeCost } from "../domain/intake-cost";
import { StockIntakeLineError, type StockIntakeServices } from "./stock-intake";
import { validateStockIntakeCostRequest, validateStockIntakeRequest } from "./stock-intake-request";

function requiredText(args: Readonly<Record<string, unknown>>, key: string) {
  const value = readMcpStringArgument(args, key);
  if (!value) throw new Error(`${key} is required.`);
  return value;
}

/** A refused line in words, by its place in the request. */
function lineRefused(error: unknown): unknown {
  if (!(error instanceof StockIntakeLineError)) return error;
  return new Error(`Line ${error.lineIndex + 1} (${error.catalogItemId}): ${error.message} Nothing was added.`);
}

export function createStockIntakeMcpHandlers(services: StockIntakeServices): Readonly<Record<string, McpToolHandler>> {
  return {
    "inventory.list-intake-cards": async ({ actor, arguments: args }) => {
      const { accountId } = ensureMcpActorAccount(actor, requiredText(args, "accountId"));
      const ids = Array.isArray(args.catalogItemIds) ? args.catalogItemIds.map(String) : [];
      const items = await services.readIntakeCards(accountId, ids);
      return { accountId, items, total: items.length, count: items.length };
    },
    "inventory.preview-stock-cost": async ({ actor, arguments: args }) => {
      const { accountId } = ensureMcpActorAccount(actor, requiredText(args, "accountId"));
      const { accountId: _account, ...body } = args;
      validateStockIntakeCostRequest(body);
      try {
        const preview = await services.previewIntakeCost(
          body as Parameters<StockIntakeServices["previewIntakeCost"]>[0],
        );
        return { accountId, ...preview };
      } catch (error) {
        throw lineRefused(error);
      }
    },
    "inventory.add-stock": async ({ actor, arguments: args }) => {
      const scoped = ensureMcpActorAccount(actor, requiredText(args, "accountId"));
      if (args.dryRun === true) throw new Error("dryRun is not supported when adding stock.");
      const {
        accountId: _account,
        idempotencyKey: _key,
        confirmed: _confirmed,
        confirmationText: _text,
        dryRun: _dryRun,
        ...body
      } = args;
      validateStockIntakeRequest(body);
      try {
        const result = await services.intakeStock(
          {
            accountId: scoped.accountId as AccountId,
            storageLocationId: readMcpTypedIdArgument(args, "storageLocationId", "loc"),
            lines: args.lines as Parameters<StockIntakeServices["intakeStock"]>[0]["lines"],
            acquisitionCostAmount: readMcpStringArgument(args, "acquisitionCostAmount"),
            acquisitionCostCurrencyCode: readMcpStringArgument(args, "acquisitionCostCurrencyCode"),
            ...(args.cost === undefined ? {} : { cost: args.cost as StockIntakeCost }),
          },
          withInventoryMutationAttempt(createActorEventStoreContext(scoped), requiredText(args, "idempotencyKey")),
        );
        return { accountId: scoped.accountId, ...result, status: "added" };
      } catch (error) {
        throw lineRefused(error);
      }
    },
  };
}
