import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import { readMcpStringArgument, type McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import type { SupportHoldOperatorReleaseServices } from "./support-hold-operator-release-runtime";

const RELEASE_PERMISSION = "payout-review-holds.manage";
const READ_PERMISSION = "payouts.platform.view";

function readRequiredString(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = readMcpStringArgument(args, key);
  if (!value) throw new Error(`${key} is required.`);
  return value;
}

/** The operator tools for holds: the services and permissions of the routes under `/accounts/:accountId/support-holds`. */
export function createSupportHoldOperatorReleaseMcpHandlers(
  services: SupportHoldOperatorReleaseServices,
): Readonly<Record<string, McpToolHandler>> {
  return {
    "settlement.list-support-holds": async ({ actor, arguments: args }) => {
      if (!actor || ![RELEASE_PERMISSION, READ_PERMISSION].some((permission) => actor.permissions.includes(permission)))
        throw new Error(`Missing required permission: ${READ_PERMISSION}.`);
      return services.list(readRequiredString(args, "accountId"));
    },
    "settlement.release-support-hold": async ({ actor, arguments: args }) => {
      if (!actor?.permissions.includes(RELEASE_PERMISSION))
        throw new Error(`Missing required permission: ${RELEASE_PERMISSION}.`);
      const holdVersion = args.holdVersion;
      if (!Number.isSafeInteger(holdVersion)) throw new Error("holdVersion must be an integer.");
      return services.release(
        {
          accountId: readRequiredString(args, "accountId"),
          supportRequestId: readRequiredString(args, "supportRequestId"),
          holdVersion: holdVersion as number,
          reason: readRequiredString(args, "reason"),
        },
        createActorEventStoreContext(actor),
      );
    },
  };
}
