import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import { ensureMcpActorAccount, readMcpStringArgument, type McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import type { ChannelShippingPreferencesService } from "./shipping-preferences";
import { shippingPreferencesRefusal } from "./shipping-preferences-route";

function seller({ actor, arguments: args }: Parameters<McpToolHandler>[0], permission: string) {
  const accountId = readMcpStringArgument(args, "accountId");
  if (!accountId) throw new Error("accountId is required.");
  const scoped = ensureMcpActorAccount(actor, accountId);
  if (!scoped.permissions.includes(permission)) throw new Error(`Missing required permission: ${permission}.`);
  return scoped;
}

function refuse(...refusal: Parameters<typeof shippingPreferencesRefusal>): never {
  const { message, nextAction, field } = shippingPreferencesRefusal(...refusal).error;
  throw new Error([field && `${field}:`, message, nextAction].filter(Boolean).join(" "));
}

/** The shipping settings page as tools: the same read and save, under the same permissions. */
export function createChannelShippingPreferencesMcpHandlers(
  services: ChannelShippingPreferencesService,
): Readonly<Record<string, McpToolHandler>> {
  return {
    "fulfillment.get-channel-shipping-preferences": async (input) => {
      const { accountId } = seller(input, "fulfillment.view");
      return { accountId, ...((await services.read(accountId)) ?? refuse("sources_unavailable")) };
    },
    "fulfillment.update-channel-shipping-preferences": async (input) => {
      const actor = seller(input, "fulfillment.manage");
      const { version, preferences } = input.arguments;
      if (typeof version !== "number") return refuse("validation_failed");
      const result = await services.save(createActorEventStoreContext(actor), { version, preferences });
      return "error" in result ? refuse(result.error, result.field) : { accountId: actor.accountId, ...result };
    },
  };
}
