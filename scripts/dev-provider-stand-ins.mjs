import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

// Stands in for the providers beside a development stack whose native host answers the whole API
// (CHASE_SETS_DEV_NATIVE_API=all) or whose worker runs without Node (CHASE_SETS_DEV_NATIVE_WORKER=alone). It knows none of them: it refuses what it is asked and says so in its log, by the
// pattern of the address, so that a test that needs an answer shows up. Voyage and eBay have no stand-in: with a
// developer's own keys for them they are asked. Without keys nobody is.

/** Each is asked under a path of its own. Stripe's client takes an origin only, so all else is Stripe's. */
const places = {
  easypost: "/easypost",
  tcgdex: "/tcgdex",
  "catalog-provider": "/catalog-providers",
  scrydex: "/scrydex",
  "social-sign-in": "/social-sign-in",
  // The bucket the worker without Node keeps Catalog pictures in, by its name.
  pictures: "/pictures",
};

/** An address without its query and its ids, which are the parts with a digit besides the version. */
export function patternOf(url) {
  return url.split(/[?#]/u, 1)[0].replaceAll(/\/(?!v\d+(?:\/|$))[^/]*\d[^/]*/gu, "/:id");
}

/** What the host is told of the stand-ins at this address. */
export function providerSettings(address) {
  return {
    NATIVE_STRIPE_SECRET_KEY: "sk_test_stand_in",
    NATIVE_STRIPE_API_BASE_URL: address,
    STRIPE_PUBLISHABLE_KEY: "pk_test_stand_in",
    EASYPOST_API_KEY: "stand-in",
    EASYPOST_MODE: "test",
    EASYPOST_API_BASE_URL: `${address}${places.easypost}/v2`,
    NATIVE_TCGDEX_API_BASE_URL: `${address}${places.tcgdex}`,
    NATIVE_CATALOG_PROVIDERS_BASE_URL: `${address}${places["catalog-provider"]}`,
    NATIVE_SCRYDEX_ACCOUNT_BASE_URL: `${address}${places.scrydex}`,
    NATIVE_SOCIAL_LOGIN_BASE_URL: `${address}${places["social-sign-in"]}`,
  };
}

export function createProviderStandIns(log = console.log) {
  return createServer((request, response) => {
    const url = request.url ?? "/";
    const provider = Object.keys(places).find((name) => url.startsWith(`${places[name]}/`)) ?? "stripe";
    log(`${provider} was asked ${request.method} ${patternOf(url)}`);
    request.resume();
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "stand_in", message: "Nobody answers here.", type: "api_error" } }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createProviderStandIns().listen(Number(process.env.PORT), "127.0.0.1");
}
