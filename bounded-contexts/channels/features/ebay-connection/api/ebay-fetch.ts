/**
 * Every call to eBay's API names a language. Without one, Node's fetch sends "*", and the Inventory API refuses that
 * with error 25709 ("Invalid value for header Accept-Language").
 */
export const ebayFetch: typeof fetch = (input, init) =>
  globalThis.fetch(input, {
    ...init,
    headers: { "accept-language": "en-US", ...Object.fromEntries(new Headers(init?.headers)) },
  });
