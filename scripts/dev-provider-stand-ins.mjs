import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

// Stands in for Stripe and EasyPost beside a development stack whose native host answers the whole API
// (CHASE_SETS_DEV_NATIVE_API=all). It knows neither: it refuses what it is asked and says so in its log, by the
// pattern of the address, so that a test that needs an answer shows up. No provider is reached and no key is real.

/** EasyPost is asked under this path. Stripe's client takes an origin only, so all else is Stripe's. */
const easyPost = "/easypost";

/** An address without its query and its ids, which are the parts with a digit besides the version. */
export function patternOf(url) {
  const { pathname } = new URL(url, "http://stand-in");
  return pathname.replaceAll(/\/(?!v\d+(?:\/|$))[^/]*\d[^/]*/gu, "/:id");
}

/** What the host is told of the stand-ins at this address. */
export function providerSettings(address) {
  return {
    NATIVE_STRIPE_SECRET_KEY: "sk_test_stand_in",
    NATIVE_STRIPE_API_BASE_URL: address,
    STRIPE_PUBLISHABLE_KEY: "pk_test_stand_in",
    EASYPOST_API_KEY: "stand-in",
    EASYPOST_MODE: "test",
    EASYPOST_API_BASE_URL: `${address}${easyPost}/v2`,
  };
}

export function createProviderStandIns(log = console.log) {
  return createServer((request, response) => {
    const provider = request.url?.startsWith(`${easyPost}/`) ? "easypost" : "stripe";
    log(`${provider} was asked ${request.method} ${patternOf(request.url ?? "/")}`);
    request.resume();
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "stand_in", message: "Nobody answers here.", type: "api_error" } }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createProviderStandIns().listen(Number(process.env.PORT), "127.0.0.1");
}
