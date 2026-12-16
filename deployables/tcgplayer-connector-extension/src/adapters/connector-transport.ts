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
    // Only a registered provider GET matching the Channels live-export authority may observe a redirect unfollowed.
    const redirect =
      request.redirect === "error" ||
      (request.redirect === "manual" && url.origin !== input.platformOrigin && isLiveExportAuthorityRequest(request));
    const endpoint = input.hostRegistry.find((host) => host.optional && host.origin === url.origin)?.endpoint;
    const read =
      endpoint === "seller"
        ? request.method === "GET" && url.pathname === "/account/auth-detail" && url.search === "?api-version=1.0"
        : endpoint === "product-details"
          ? request.method === "GET" && /^\/v2\/product\/[1-9]\d{0,15}\/details$/.test(url.pathname) && !url.search
          : endpoint === "orders" &&
            url.search === "?api-version=2.0" &&
            ((request.method === "GET" &&
              url.pathname !== "/orders/search" &&
              /^\/orders\/[a-zA-Z0-9](?:[a-zA-Z0-9._-]|%3A){0,127}$/.test(url.pathname)) ||
              (request.method === "POST" &&
                url.pathname === "/orders/search" &&
                request.headers.get("content-type") === "application/json"));
    // Product detail is public catalog data, so it is read without the seller's TCGplayer session.
    const credentials = endpoint === "product-details" ? "omit" : "include";
    const optional =
      read &&
      !url.hash &&
      request.redirect === "error" &&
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
