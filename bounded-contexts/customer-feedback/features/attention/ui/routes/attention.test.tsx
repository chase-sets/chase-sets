// @vitest-environment jsdom
import { CHASE_SETS_INTERNAL_API_ORIGIN_ENV } from "@chase-sets/platform-runtime/http";
import { cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, createStaticHandler, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import CustomerFeedbackAttentionRoute, { loader } from "../../../../routes/admin/attention";
import type { FeedbackAttentionResponse } from "../../api/attention-contract";

const payload: FeedbackAttentionResponse = {
  items: [],
  metrics: {
    activeCount: 0,
    overdueCount: 0,
    medianTimeToTriageMs: null,
    medianTimeToCloseMs: null,
    oldestOverdueMs: null,
    deliverySuccesses: 0,
    deliveryFailures: 0,
    digestPending: 0,
    digestFailures: 0,
    latestDigestAt: null,
  },
};

function stubFetch(response = Response.json(payload), permissions = ["support.platform.view"]) {
  vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.test");
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/auth/admin/session") return Response.json({ actor: { permissions } });
    if (path === "/api/customer-feedback/attention") return response;
    throw new Error("Unexpected request path");
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function load(request: Request) {
  return loader({
    request,
    params: {},
    context: {},
    url: new URL(request.url),
    pattern: "/support/customer-feedback/attention",
  });
}

describe("public Customer Feedback attention loader", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("asks the API for the case a deep link names and returns it to the surface", async () => {
    const fetchMock = stubFetch();
    const data = await load(
      new Request("https://admin.test/support/customer-feedback/attention?caseId=fbcase_01JQZZ0000000000000000000B", {
        headers: { cookie: "chase_sets_session=synthetic" },
      }),
    );

    const [input, init] = fetchMock.mock.calls[1]!;
    const url = new URL(String(input));
    expect(url.pathname).toBe("/api/customer-feedback/attention");
    expect(url.searchParams.get("caseId")).toBe("fbcase_01JQZZ0000000000000000000B");
    expect(init).toEqual({ headers: { cookie: "chase_sets_session=synthetic" } });
    expect(data).toEqual({ ...payload, caseId: "fbcase_01JQZZ0000000000000000000B" });
  });

  it("reads the full queue without a case", async () => {
    const fetchMock = stubFetch();
    const data = await load(new Request("https://admin.test/support/customer-feedback/attention"));

    const [input, init] = fetchMock.mock.calls[1]!;
    expect(new URL(String(input)).searchParams.has("caseId")).toBe(false);
    expect(init).toEqual({ headers: { cookie: "" } });
    expect(data.caseId).toBeNull();
  });

  it.each([
    { permissions: ["support.manage", "support.view"], status: 403, attentionReads: 0 },
    { permissions: ["support.manage", "support.platform.view"], status: 200, attentionReads: 1 },
  ])("applies the route's platform permission before reading attention ($status)", async (scenario) => {
    const fetchMock = stubFetch(Response.json(payload), scenario.permissions);
    const path = "/support/customer-feedback/attention";
    const { query } = createStaticHandler([{ path, loader }]);
    const result = await query(new Request(`https://admin.test${path}`));
    expect(result instanceof Response ? result.status : result.statusCode).toBe(scenario.status);
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/api/auth/admin/session",
      ...Array<string>(scenario.attentionReads).fill("/api/customer-feedback/attention"),
    ]);
  });

  it.each([401, 403, 500])("propagates API status %i as the route error response", async (status) => {
    stubFetch(Response.json({ error: { code: "api_error" } }, { status }));
    const response = await load(new Request("https://admin.test/support/customer-feedback/attention")).catch(
      (error: unknown) => error,
    );
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) throw new Error("Expected a route error response");
    expect(response.status).toBe(status);
    await expect(response.text()).resolves.toBe("Unable to load customer feedback attention.");
  });

  it("renders loader data from the public route through React Router", async () => {
    stubFetch();
    const path = "/support/customer-feedback/attention";
    const router = createMemoryRouter(
      [{ path, loader, Component: CustomerFeedbackAttentionRoute, HydrateFallback: () => null }],
      { initialEntries: [`${path}?caseId=fbcase_01JQZZ0000000000000000000B`] },
    );
    try {
      render(<RouterProvider router={router} />);
      await screen.findByRole("heading", { name: "Customer feedback attention" });
      expect(screen.getByText("Case fbcase_01JQZZ0000000000000000000B has no active attention.")).toBeTruthy();
    } finally {
      router.dispose();
    }
  });
});
