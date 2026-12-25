import { ensureMcpActorAccount, readMcpStringArgument, type McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import type { SellerAttentionQueue } from "@chase-sets/seller-attention-queue";
import type { SellerAttentionQueuePort, WithheldSellerAttentionSources } from "../read-model/runtime";

const SELLER_ATTENTION_PERMISSIONS = [
  "inventory.view",
  "listings.view",
  "offers.view",
  "fulfillment.view",
  "payouts.view",
] as const;

// No connected-agent scope grants these permissions. The queue still answers without them, and says
// which source it left out.
const PERMISSIONED_SOURCES = [
  { id: "channel-action", permission: "channels.view", reason: "No permission to view sales channels." },
  { id: "pricing-repricing", permission: "pricing.view", reason: "No permission to view repricing." },
] as const;

const UNREADABLE_SOURCE_REASON = "This could not be read right now. Try again later.";

/** The most items one call returns, most urgent first. The counts cover the rest. */
const MAX_ATTENTION_ITEMS = 100;

export type SellerDeskMcpHandlers = Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
}>;

function requireSellerAttentionPermissions(actor: Readonly<{ permissions: readonly string[] }>) {
  const missing = SELLER_ATTENTION_PERMISSIONS.filter((permission) => !actor.permissions.includes(permission));
  if (missing.length > 0) {
    throw new Error(`Missing required permissions: ${missing.join(", ")}.`);
  }
}

function withheldSources(actor: Readonly<{ permissions: readonly string[] }>): WithheldSellerAttentionSources {
  return new Map(
    PERMISSIONED_SOURCES.filter(({ permission }) => !actor.permissions.includes(permission)).map(({ id, reason }) => [
      id,
      reason,
    ]),
  );
}

// A failed source carries its error text, which is for operators, so an agent gets a plain reason.
function toAgentQueue(queue: SellerAttentionQueue, withheld: WithheldSellerAttentionSources): SellerAttentionQueue {
  return {
    ...queue,
    items: queue.items.slice(0, MAX_ATTENTION_ITEMS),
    sources: queue.sources.map((source) =>
      source.status === "unavailable"
        ? { ...source, reason: withheld.get(source.id) ?? UNREADABLE_SOURCE_REASON }
        : source,
    ),
  };
}

export function createSellerDeskMcpHandlers(
  queue: SellerAttentionQueuePort,
  now: () => string = () => new Date().toISOString(),
): SellerDeskMcpHandlers {
  const getSellerAttentionQueue: McpToolHandler = async ({ actor, arguments: args }) => {
    const accountId = readMcpStringArgument(args, "accountId");
    if (!accountId) {
      throw new Error("accountId is required.");
    }

    const scopedActor = ensureMcpActorAccount(actor, accountId);
    requireSellerAttentionPermissions(scopedActor);
    const withheld = withheldSources(scopedActor);
    return toAgentQueue(await queue.loadQueue({ accountId: scopedActor.accountId, now: now() }, withheld), withheld);
  };

  return {
    toolHandlers: {
      "marketplace.get-seller-attention-queue": getSellerAttentionQueue,
    },
  };
}
