import { afterEach, expect, it, vi } from "vitest";
import { OperatorSessionRequestError, readBody } from "../api/request";
import { createMarketObservationRoutes } from "../api/market-observations";
import { harness, current, input, provenance } from "./market-observation-fixture";
import { mutant, bodyReaderWithoutDeadline } from "./market-observation-mutants";
import { operatorSessionPublicRoutes } from "../api/route";

afterEach(() => vi.useRealTimers());

it("kills the body-reader deadline bypass without leaving an endless read behind", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let close: () => void = () => {};
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        close = () => controller.close();
      },
    });
  const original = readBody(input(stream(), "POST"), 1024).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await original).toMatchObject({ code: "request-timeout" });
  let settled = false;
  const bypass = bodyReaderWithoutDeadline()(input(stream(), "POST"), 1024).then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(settled).toBe(false);
  close();
  await bypass;
  expect(settled).toBe(true);
});

it("relays the exact request or null, no-store JSON, and fails closed without a source", async () => {
  const h = harness();
  const response = await h.app.request("/observation-requests/current");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toEqual({ request: current });
  h.currentRequest.mockResolvedValue(null);
  expect(await (await h.routes.current(input())).json()).toEqual({ request: null });
  const absent = createMarketObservationRoutes({ ...h.deps, requestSource: undefined });
  const refused = await absent.current(input());
  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({ code: "request-source-unavailable" });
});

const catalogRequest = {
  kind: "set-names",
  requestId: "opaque_catalog_attempt",
  productLineId: 1,
  expiresAt: "2026-11-15T00:15:00.000Z",
} as const;

function sharedPoll(includePricing = true) {
  const h = harness();
  const catalogSource = vi.fn(async () => catalogRequest);
  const routes = createMarketObservationRoutes(
    { ...h.deps, requestSource: includePricing ? h.deps.requestSource : undefined },
    catalogSource,
  );
  const unused = async () => Response.json({ code: "unused-test-route" });
  const app = operatorSessionPublicRoutes({
    authorizeObservationGrant: h.authorize,
    execute: unused,
    recordTcgplayerSetNameObservations: unused,
    recordTcgplayerSealedProductObservations: unused,
    marketObservations: routes,
  });
  const send = (query = "?version=2", origin = "https://admin.staging.chasesets.com") =>
    app.request(`${origin}/observation-requests/current${query}`);
  return { ...h, catalogSource, shared: send };
}

it("alternates v2 sources without consuming the other queue and preserves Pricing v1", async () => {
  const h = sharedPoll();
  expect(await (await h.shared("")).json()).toEqual({ request: current });
  h.currentRequest.mockClear();
  const first = await h.shared();
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(await first.json()).toEqual({ contractVersion: 2, request: catalogRequest });
  expect(h.catalogSource).toHaveBeenCalledExactlyOnceWith({ grant: provenance, environment: "staging" });
  expect(h.currentRequest).not.toHaveBeenCalled();
  expect(await (await h.shared()).json()).toEqual({
    contractVersion: 2,
    request: {
      kind: "market-observations",
      requestId: current.requestId,
      expiresAt: "2026-11-15T00:05:00.000Z",
      marketRequest: current,
    },
  });
  expect(h.catalogSource).toHaveBeenCalledTimes(1);
  expect(await (await h.shared()).json()).toEqual({ contractVersion: 2, request: catalogRequest });
});

it("serves Catalog on either turn without Pricing and leaves legacy source outages unchanged", async () => {
  const h = sharedPoll(false);
  expect((await h.shared("?version=1")).status).toBe(503);
  for (let i = 0; i < 2; i++)
    expect(await (await h.shared()).json()).toEqual({ contractVersion: 2, request: catalogRequest });
  const empty = createMarketObservationRoutes({ ...h.deps, requestSource: undefined });
  const response = await empty.current(new Request("https://admin.chasesets.com/?version=2"));
  expect(await response.json()).toEqual({ contractVersion: 2, request: null });
});

it("refuses unauthorized or unrecognized v2 polls before reading either work source", async () => {
  const h = sharedPoll();
  expect((await h.shared("?version=2&version=1")).status).toBe(400);
  expect((await h.shared("?version=2", "https://wrong.invalid")).status).toBe(403);
  h.authorize.mockRejectedValue(new OperatorSessionRequestError("authority-lost", 403));
  expect(await (await h.shared()).json()).toEqual({ code: "authority-lost" });
  expect(h.catalogSource).not.toHaveBeenCalled();
  expect(h.currentRequest).not.toHaveBeenCalled();
});

it.each([401, 403])("refuses a poll before its sources for authority status %s", async (status) => {
  const h = harness();
  const code = status === 401 ? "grant-invalid" : "authority-lost";
  h.authorize.mockRejectedValue(new OperatorSessionRequestError(code, status));
  const response = await h.routes.current(input());
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ code });
  expect(h.currentRequest).not.toHaveBeenCalled();
  expect(h.databaseNow).not.toHaveBeenCalled();
});

it("kills the authorization-bypass mutant", async () => {
  const factory = mutant(
    "const grant = await deps.authorizeObservationGrant(input);",
    `const grant = ${JSON.stringify(provenance)};`,
  );
  const h = harness(factory);
  h.authorize.mockRejectedValue(new OperatorSessionRequestError("authority-lost", 403));
  expect((await h.routes.current(input())).status).not.toBe(403);
  expect(h.authorize).not.toHaveBeenCalled();
});
