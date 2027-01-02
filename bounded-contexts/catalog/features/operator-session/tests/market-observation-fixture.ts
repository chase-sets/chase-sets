import { vi } from "vitest";
import type {
  TcgplayerMarketObservationRequest,
  TcgplayerMarketObservationRequestSource,
} from "@chase-sets/tcgplayer-market-observations";
import { createMarketObservationRoutes } from "../api/market-observations";
import { operatorSessionPublicRoutes } from "../api/route";
export const provenance = {
  grantId: "00000000-0000-0000-0000-0000000000a1",
  creatorUserId: "usr_market_creator",
  creatorMembershipId: "mbr_market_creator",
};
const requestId = "123e4567-e89b-12d3-a456-426614174000";
const now = "2026-11-15T00:00:00.000Z";
export const current: TcgplayerMarketObservationRequest = {
  contractVersion: 1,
  requestId,
  phase: "price-points",
  issuedAt: now,
  products: [{ productId: 1, skuIds: [1], skuTargetCount: 1 }],
  posture: null,
};
export function input(body?: ReadableStream<Uint8Array>, method = "GET", headers?: HeadersInit) {
  return new Request("https://synthetic.invalid/", {
    method,
    headers,
    body,
    ...(body ? { duplex: "half" } : {}),
  });
}
export function harness(factory = createMarketObservationRoutes) {
  const authorize = vi.fn(async (_request: Request) => provenance);
  const currentRequest = vi.fn<TcgplayerMarketObservationRequestSource["currentRequest"]>(async () => current);
  const databaseNow = vi.fn(async () => now);
  const deps = {
    authorizeObservationGrant: authorize,
    requestSource: { currentRequest },
    databaseNow,
  };
  const routes = factory(deps);
  const unused = async () => Response.json({ code: "unused-test-route" });
  const app = operatorSessionPublicRoutes({
    authorizeObservationGrant: authorize,
    execute: unused,
    recordTcgplayerSetNameObservations: unused,
    recordTcgplayerSealedProductObservations: unused,
    marketObservations: routes,
  });
  return { deps, routes, authorize, currentRequest, databaseNow, app };
}
