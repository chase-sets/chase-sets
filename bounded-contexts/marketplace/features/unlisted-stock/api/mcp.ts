import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import { ensureMcpActorAccount, readMcpStringArgument, type McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import { unlistedStockPageSchema, unlistedStockPricesSchema, unlistedStockRevisionSchema } from "./route";
import type { UnlistedStockServices } from "./runtime";

export type UnlistedStockMcpHandlers = Readonly<{ toolHandlers: Readonly<Record<string, McpToolHandler>> }>;

function readActor(input: Parameters<McpToolHandler>[0]) {
  const accountId = readMcpStringArgument(input.arguments, "accountId");
  if (!accountId) throw new Error("accountId is required.");
  if (input.arguments.dryRun === true) throw new Error("dryRun is not supported for unlisted stock reviews.");
  return ensureMcpActorAccount(input.actor, accountId);
}

export function createUnlistedStockMcpHandlers(
  services: Pick<UnlistedStockServices, "read" | "listReviewItems" | "start" | "setPrices" | "confirm">,
): UnlistedStockMcpHandlers {
  return {
    toolHandlers: {
      "marketplace.get-unlisted-stock-review": async (input) => {
        const { accountId } = readActor(input);
        const { view, limit, offset } = input.arguments;
        const page = unlistedStockPageSchema.parse({ view, limit, offset });
        // The revision first: items that changed after it are refused when it is sent back.
        const summary = await services.read(accountId);
        const items = await services.listReviewItems({ accountId, ...page });
        return { ...summary, view: page.view, items };
      },
      "marketplace.start-unlisted-stock-review": async (input) => services.start(readActor(input).accountId),
      "marketplace.set-unlisted-stock-prices": async (input) =>
        services.setPrices({
          accountId: readActor(input).accountId,
          revision: unlistedStockRevisionSchema.parse(input.arguments.revision),
          prices: unlistedStockPricesSchema.parse(input.arguments.prices),
        }),
      "marketplace.confirm-unlisted-stock-listings": async (input) => {
        const actor = readActor(input);
        return services.confirm(
          { accountId: actor.accountId, revision: unlistedStockRevisionSchema.parse(input.arguments.revision) },
          createActorEventStoreContext(actor),
        );
      },
    },
  };
}
