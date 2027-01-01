import { createForwardedAuthFetch, resolveRequestApiBaseUrl } from "@chase-sets/platform-runtime/http";
import { createInventoryApiClient, type InventoryApiClientOptions } from "../../client";

/**
 * How long Checkout waits for one answer. It is longer than a batch may start lines for and its last line takes,
 * and shorter than anything that waits for Checkout.
 */
const INVENTORY_REQUEST_TIMEOUT_MS = 30_000;

export function createInventoryRequestApiClient(
  request: Request,
  { mutationAttemptId }: Pick<InventoryApiClientOptions, "mutationAttemptId"> = {},
) {
  const forwarded = createForwardedAuthFetch(request, globalThis.fetch, { readTargetContextName: "inventory" });
  return createInventoryApiClient({
    baseUrl: resolveRequestApiBaseUrl(request, "/api/inventory"),
    fetch: (input, init) => forwarded(input, { ...init, signal: AbortSignal.timeout(INVENTORY_REQUEST_TIMEOUT_MS) }),
    mutationAttemptId,
  });
}
