import {
  buildConnectorManifest,
  isLiveExportAuthorityRequest,
  type ConnectorBackgroundPorts,
} from "@chase-sets/channels/client";

export function connectorTransport(
  input: Parameters<typeof buildConnectorManifest>[0],
): ConnectorBackgroundPorts["transport"]["request"] {
  const manifest = buildConnectorManifest(input);
  const allowed = new Set(manifest.host_permissions.map((host) => host.slice(0, -2)));
  return async (request, options) => {
    const url = new URL(request.url);
    const json = request.headers.get("content-type") === "application/json";
    // One origin can serve several purposes; the request must match one of its registered endpoints.
    const endpoint = input.hostRegistry
      .filter((host) => host.optional && host.origin === url.origin)
      .map((host) => host.endpoint)
      .find((candidate) =>
        candidate === "seller"
          ? request.method === "GET" && url.pathname === "/account/auth-detail" && url.search === "?api-version=1.0"
          : candidate === "orders"
            ? url.search === "?api-version=2.0" &&
              ((request.method === "GET" &&
                url.pathname !== "/orders/search" &&
                /^\/orders\/[a-zA-Z0-9](?:[a-zA-Z0-9._-]|%3A){0,127}$/.test(url.pathname)) ||
                (request.method === "POST" &&
                  /^\/orders\/[a-zA-Z0-9](?:[a-zA-Z0-9._-]|%3A){0,127}\/tracking$/.test(url.pathname) &&
                  json) ||
                // Marking a letter shipped without tracking is one request with no body.
                (request.method === "POST" &&
                  /^\/orders\/[a-zA-Z0-9](?:[a-zA-Z0-9._-]|%3A){0,127}\/ship-no-tracking$/.test(url.pathname) &&
                  request.body === null) ||
                (request.method === "POST" && url.pathname === "/orders/search" && json))
            : candidate === "messages"
              ? request.method === "POST" &&
                url.pathname === "/messages/threads" &&
                url.search === "?api-version=1.0" &&
                json
              : candidate === "product-details"
                ? request.method === "GET" &&
                  /^\/v2\/product\/[1-9]\d{0,15}\/details$/.test(url.pathname) &&
                  !url.search
                : candidate === "latest-sales"
                  ? request.method === "POST" &&
                    /^\/v2\/product\/[1-9]\d{0,9}\/latestsales$/.test(url.pathname) &&
                    !url.search &&
                    json
                  : candidate === "listings" &&
                    request.method === "POST" &&
                    /^\/v1\/product\/[1-9]\d{0,9}\/listings$/.test(url.pathname) &&
                    !url.search &&
                    json,
      );
    // Only a registered provider GET matching the Channels live-export authority, and the reads a market price
    // takes, may observe a redirect unfollowed.
    const observed = request.redirect === "manual" && url.origin !== input.platformOrigin;
    const priceRead = endpoint === "seller" || endpoint === "latest-sales" || endpoint === "listings";
    const redirect = request.redirect === "error" || (observed && (priceRead || isLiveExportAuthorityRequest(request)));
    // Product details and listings are public, so they are read without the seller's TCGplayer session. TCGplayer
    // shows all of a card's latest sales only to someone signed in.
    const credentials = endpoint === "product-details" || endpoint === "listings" ? "omit" : "include";
    const optional =
      endpoint &&
      !url.hash &&
      (request.redirect === "error" || (observed && priceRead)) &&
      manifest.optional_host_permissions?.includes(url.origin + "/*") &&
      request.credentials === credentials &&
      !request.headers.has("authorization") &&
      (await chrome.permissions.contains({ origins: [url.origin + "/*"] }));
    if ((!allowed.has(url.origin) && !optional) || url.username || url.password || !redirect)
      throw new Error("connector-transport-origin-refused");
    // The caller's own last check (a claim's deadline), after the permission wait, directly before fetch.
    if (options?.beforeSend && !(await options.beforeSend())) throw new Error("connector-transport-request-expired");
    return fetch(request);
  };
}
