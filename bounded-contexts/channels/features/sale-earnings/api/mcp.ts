import { ensureMcpActorAccount, readMcpStringArgument, type McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import {
  defaultEarningsPeriod,
  earningsPage,
  earningsPeriods,
  saleEarningsPermissions,
  type SaleEarningsServices,
} from "./runtime";

/** The seller earnings page as a tool: the same read, for a caller allowed to see every part of it. */
export function createSaleEarningsMcpHandlers(
  earnings: Pick<SaleEarningsServices, "read">,
): Readonly<Record<string, McpToolHandler>> {
  return {
    "channels.get-sale-earnings": async ({ actor, arguments: args }) => {
      const asked = readMcpStringArgument(args, "accountId");
      if (!asked) throw new Error("accountId is required.");
      const { tenantId, accountId, permissions } = ensureMcpActorAccount(actor, asked);
      const missing = saleEarningsPermissions.find((permission) => !permissions.includes(permission));
      if (missing) throw new Error(`Missing required permission: ${missing}.`);
      const page = earningsPage(Number(args.days ?? defaultEarningsPeriod), Number(args.offset ?? 0));
      if (!page)
        throw new Error(`days must be one of ${earningsPeriods.join(", ")}, and offset a whole number from 0.`);
      return { accountId, ...(await earnings.read({ tenantId, accountId, ...page })) };
    },
  };
}
