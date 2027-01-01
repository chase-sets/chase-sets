import { ensureMcpActorAccount, readMcpStringArgument, type McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import type {
  SellerAttentionQueue,
  SellerAttentionSourceHealth,
  SellerAttentionSourceId,
} from "@chase-sets/seller-attention-queue";
import type { SellerAttentionQueuePort } from "../read-model/runtime";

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

/** The most items one call returns, most urgent first. The counts include the rest. */
const MAX_ATTENTION_ITEMS = 100;

type AgentAttentionSource = Omit<SellerAttentionSourceHealth, "reason"> &
  Readonly<{
    reason?: string;
    // Tells an agent whether trying again can help. Present only when unavailable.
    reasonCode?: "permission-required" | "read-failed";
  }>;

type AgentAttentionQueue = Omit<SellerAttentionQueue, "sources"> &
  Readonly<{ sources: readonly AgentAttentionSource[] }>;

export type SellerDeskMcpHandlers = Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
}>;

function requireSellerAttentionPermissions(actor: Readonly<{ permissions: readonly string[] }>) {
  const missing = SELLER_ATTENTION_PERMISSIONS.filter((permission) => !actor.permissions.includes(permission));
  if (missing.length > 0) {
    throw new Error(`Missing required permissions: ${missing.join(", ")}.`);
  }
}

function withheldSources(actor: Readonly<{ permissions: readonly string[] }>) {
  return new Map<SellerAttentionSourceId, string>(
    PERMISSIONED_SOURCES.filter(({ permission }) => !actor.permissions.includes(permission)).map(({ id, reason }) => [
      id,
      reason,
    ]),
  );
}

function toAgentSource(
  source: SellerAttentionSourceHealth,
  withheld: ReadonlyMap<SellerAttentionSourceId, string>,
): AgentAttentionSource {
  if (source.status === "available") return source;
  const withheldReason = withheld.get(source.id);
  if (withheldReason !== undefined) {
    return { ...source, reason: withheldReason, reasonCode: "permission-required" };
  }
  return { ...source, reason: UNREADABLE_SOURCE_REASON, reasonCode: "read-failed" };
}

function toAgentQueue(
  queue: SellerAttentionQueue,
  withheld: ReadonlyMap<SellerAttentionSourceId, string>,
): AgentAttentionQueue {
  return {
    ...queue,
    items: queue.items.slice(0, MAX_ATTENTION_ITEMS),
    sources: queue.sources.map((source) => toAgentSource(source, withheld)),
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
    const context = { accountId: scopedActor.accountId, now: now() };
    return toAgentQueue(await queue.loadQueue(context, new Set(withheld.keys())), withheld);
  };

  return {
    toolHandlers: {
      "marketplace.get-seller-attention-queue": getSellerAttentionQueue,
    },
  };
}
