import { createForwardedAuthFetch, resolveRequestApiBaseUrl } from "@chase-sets/platform-runtime/http";
import { createOrderingApiClient, type OrderingApiClientOptions } from "../../client";

export function createOrderingRequestApiClient(
  request: Request,
  { fetch = globalThis.fetch }: Partial<Pick<OrderingApiClientOptions, "fetch">> = {},
) {
  return createOrderingApiClient({
    baseUrl: resolveRequestApiBaseUrl(request, "/api/marketplace"),
    fetch: createForwardedAuthFetch(request, fetch, { readTargetContextName: "ordering" }),
  });
}
