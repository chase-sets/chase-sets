import { createForwardedAuthFetch, resolveRequestApiBaseUrl } from "@chase-sets/platform-runtime/http";
import { createInventoryApiClient, type InventoryApiClientOptions } from "../../client";

export function createInventoryRequestApiClient(
  request: Request,
  { mutationAttemptId }: Pick<InventoryApiClientOptions, "mutationAttemptId">,
) {
  return createInventoryApiClient({
    baseUrl: resolveRequestApiBaseUrl(request, "/api/inventory"),
    fetch: createForwardedAuthFetch(request, globalThis.fetch, { readTargetContextName: "inventory" }),
    mutationAttemptId,
  });
}
