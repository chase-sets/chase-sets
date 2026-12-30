/**
 * Every call to eBay's API names a language. Without one, Node's fetch sends "*", and the Inventory API refuses that
 * with error 25709. https://developer.ebay.com/api-docs/static/rest-request-components.html
 */
export const ebayFetch: typeof fetch = (input, init) =>
  globalThis.fetch(input, {
    ...init,
    headers: { "accept-language": "en-US", ...Object.fromEntries(new Headers(init?.headers)) },
  });
