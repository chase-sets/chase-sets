import type { ResolvedActor } from "@chase-sets/auth-context";
import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import type { McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import { profileResponse, readArchive, readCreate, readPreview, readRevise } from "./profile-input";
import type { ProductMeasureProfileChange, ProductMeasureProfileServices } from "./profiles";

function operator(actor: ResolvedActor | null, permission: "catalog.view" | "catalog.manage"): ResolvedActor {
  if (actor?.roleKey !== "platform-admin" || !actor.permissions.includes(permission)) {
    throw new Error(`Missing required operator permission: ${permission}.`);
  }
  return actor;
}

export function createProductMeasureProfileMcpHandlers(services: ProductMeasureProfileServices): Readonly<{
  toolHandlers: Readonly<Record<string, McpToolHandler>>;
}> {
  const write =
    (read: (value: unknown) => ProductMeasureProfileChange): McpToolHandler =>
    async ({ actor, arguments: args }) => {
      const scoped = operator(actor, "catalog.manage");
      const { idempotencyKey: _key, confirmed, confirmationText: _text, ...input } = args;
      if (confirmed !== true) throw new Error("Confirm this exact action.");
      const change = read(input);
      return profileResponse(
        change.profileId,
        await services.changeProfile(change, createActorEventStoreContext(scoped)),
      );
    };

  return {
    toolHandlers: {
      "catalog.list-product-measure-profiles": async ({ actor }) => {
        operator(actor, "catalog.view");
        const items = await services.listProfiles();
        return { items, total: items.length, count: items.length };
      },
      "catalog.preview-product-measure-profile": async ({ actor, arguments: args }) => {
        operator(actor, "catalog.manage");
        const change = readPreview(args);
        return profileResponse(change.profileId, await services.previewProfile(change));
      },
      "catalog.create-product-measure-profile": write(readCreate),
      "catalog.revise-product-measure-profile": write(readRevise),
      "catalog.archive-product-measure-profile": write(readArchive),
    },
  };
}
