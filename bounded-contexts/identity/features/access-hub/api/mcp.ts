import { actsAsPlatformAdmin } from "@chase-sets/auth-context";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import {
  readMcpStringArgument,
  readMcpTypedIdArgument,
  type McpResourceHandler,
  type McpToolHandler,
} from "@chase-sets/platform-runtime/mcp";
import { accountAccessHubFocus, accountAccessHubReader, type AccessHubServices } from "./runtime";

export type AccessHubMcpHandlers = Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
  resourceHandlers: Readonly<Record<string, McpResourceHandler>>;
}>;

function requireOperator(actor: ResolvedActor | null): ResolvedActor {
  if (!actor) throw new Error("An authenticated operator is required.");
  if (!actor.permissions.includes("accounts.view")) throw new Error("Missing required permission: accounts.view.");
  return actor;
}

function requireAccountAccess(actor: ResolvedActor, accountId: string) {
  if (!actsAsPlatformAdmin(actor) && actor.accountId !== accountId) {
    throw new Error("The authenticated actor cannot manage this account.");
  }
}

export function createAccessHubMcpHandlers(services: AccessHubServices): AccessHubMcpHandlers {
  const getAccountAccessHub: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requireOperator(actor);
    const accountId = readMcpTypedIdArgument(args, "accountId", "acc");
    requireAccountAccess(scopedActor, accountId);
    const focus = accountAccessHubFocus(
      {
        userId: readMcpStringArgument(args, "userId"),
        membershipId: readMcpStringArgument(args, "membershipId"),
        invitationId: readMcpStringArgument(args, "invitationId"),
        apiKeyId: readMcpStringArgument(args, "apiKeyId"),
      },
      scopedActor.userId,
    );
    const hub = await services.getAccount(accountId, accountAccessHubReader(scopedActor), focus);
    if (!hub) throw new Error("Account not found.");
    return hub;
  };

  const getUserAccountLink: McpToolHandler = async ({ actor, arguments: args }) => {
    const scopedActor = requireOperator(actor);
    const userId = readMcpTypedIdArgument(args, "userId", "usr");
    if (!actsAsPlatformAdmin(scopedActor) && scopedActor.userId !== userId) {
      throw new Error("The authenticated actor cannot manage this user.");
    }
    return services.getUserAccountLink(userId);
  };

  return {
    toolHandlers: {
      "identity.get-account-access-hub": getAccountAccessHub,
      "identity.get-user-account-link": getUserAccountLink,
    },
    resourceHandlers: {},
  };
}
