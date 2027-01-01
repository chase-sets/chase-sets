import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import type { TcgplayerMarketObservationRequestSource } from "@chase-sets/tcgplayer-market-observations";
import {
  observationPollVersion,
  operatorEnvironments,
  operatorOrigins,
  parseObservationPoll,
  type CatalogObservationRequest,
  type OperatorEnvironment,
  type OperatorObservationRequest,
} from "../domain/extension/protocol";
import { OperatorSessionRequestError } from "./request";
import type { ObservationGrant } from "./set-name-observations";

const headers = { "Cache-Control": "no-store" };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const refuse = (code: string, status = 400): never => {
  throw new OperatorSessionRequestError(code, status);
};

export type MarketObservationDeps = Readonly<{
  authorizeObservationGrant: (request: Request) => Promise<ObservationGrant>;
  requestSource: TcgplayerMarketObservationRequestSource | undefined;
  databaseNow: () => Promise<string>;
}>;
export type CatalogObservationRequestSource = (
  input: Readonly<{
    grant: ObservationGrant;
    environment: OperatorEnvironment;
  }>,
) => Promise<CatalogObservationRequest | null>;

// Issue: https://github.com/chase-sets/chase-sets/issues/9920
export function createMarketObservationRoutes(
  deps: MarketObservationDeps,
  catalogSource?: CatalogObservationRequestSource,
) {
  let catalogFirst = true;
  async function currentObservation(input: Request, grant: ObservationGrant) {
    const versions = new URL(input.url).searchParams.getAll("version");
    if (versions.length === 0 || (versions.length === 1 && versions[0] === "1"))
      return json({ request: await currentRequest() });
    if (versions.length !== 1 || versions[0] !== observationPollVersion) return refuse("invalid-route");

    const origin = resolvePublicRequestOrigin(input);
    const environment = operatorEnvironments.find((candidate) => operatorOrigins[candidate] === origin);
    if (!environment) return refuse("environment-refused", 403);
    const catalog = () => catalogSource?.({ grant, environment });
    const market = async (): Promise<OperatorObservationRequest | null> => {
      const marketRequest = await deps.requestSource?.currentRequest();
      if (!marketRequest) return null;
      return {
        kind: "market-observations",
        requestId: marketRequest.requestId,
        // This is the lifetime of the v2 offer, not the Pricing request or its v1 upload contract.
        expiresAt: new Date(Date.parse(await deps.databaseNow()) + 5 * 60_000).toISOString(),
        marketRequest,
      };
    };
    const [first, second] = catalogFirst ? [catalog, market] : [market, catalog];
    catalogFirst = !catalogFirst;
    const request = (await first()) ?? (await second()) ?? null;
    return json({ contractVersion: 2, request: parseObservationPoll({ contractVersion: 2, request }) });
  }
  async function currentRequest() {
    const source = deps.requestSource;
    if (!source) return refuse("request-source-unavailable", 503);
    return source.currentRequest();
  }
  return {
    async current(input: Request): Promise<Response> {
      try {
        const grant = await deps.authorizeObservationGrant(input);
        return await currentObservation(input, grant);
      } catch (error) {
        return error instanceof OperatorSessionRequestError
          ? json({ code: error.code }, error.status)
          : json({ code: "observation-store-unavailable" }, 503);
      }
    },
  };
}
