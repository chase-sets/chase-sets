import type { ResolvedActor } from "@chase-sets/auth-context";
import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import type { McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import { setReferenceArtwork } from "./route";
import type { ReferenceArtworkServices } from "./runtime";

export type ReferenceArtworkMcpHandlers = Readonly<{ toolHandlers: Readonly<Record<string, McpToolHandler>> }>;

function operator(actor: ResolvedActor | null): ResolvedActor {
  if (!actor || actor.roleKey !== "platform-admin" || !actor.permissions.includes("catalog.manage")) {
    throw new Error("Missing required operator permission: catalog.manage.");
  }
  return actor;
}

export function createReferenceArtworkMcpHandlers(services: ReferenceArtworkServices): ReferenceArtworkMcpHandlers {
  return {
    toolHandlers: {
      "catalog.set-reference-artwork": async ({ actor, arguments: args }) => {
        const context = createActorEventStoreContext(operator(actor));
        const set = await setReferenceArtwork(services, {
          referenceRecordId: args.referenceRecordId,
          sources: args,
          context,
        });
        if (!set) throw new Error("Reference record not found.");
        return set;
      },
    },
  };
}
