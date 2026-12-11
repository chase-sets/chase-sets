import { CHASE_SETS_INTERNAL_API_ORIGIN_ENV } from "@chase-sets/platform-runtime/http";
import { createStaticHandler } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { loader } from "./reference-lookup";

const path = "/support/reference-lookup";
const reference = "ORD-MISSING";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  { permission: "support.manage", query: "", status: 403, reads: 0 },
  { permission: "support.manage", query: `?reference=${reference}`, status: 403, reads: 0 },
  { permission: "support.platform.manage", query: "", status: 200, reads: 0 },
  { permission: "support.platform.manage", query: `?reference=${reference}`, status: 200, reads: 1 },
])("requires platform support permission before rendering or searching ($permission, $query)", async (scenario) => {
  vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.test");
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/auth/admin/session") return Response.json({ actor: { permissions: [scenario.permission] } });
    if (path === `/api/platform/support-reference-lookup/${reference}`) return new Response(null, { status: 404 });
    throw new Error("Unexpected request path");
  });
  vi.stubGlobal("fetch", fetchMock);
  const { query } = createStaticHandler([{ path, loader }]);
  const result = await query(new Request(`https://admin.test${path}${scenario.query}`));
  expect(result instanceof Response ? result.status : result.statusCode).toBe(scenario.status);
  expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
    "/api/auth/admin/session",
    ...Array<string>(scenario.reads).fill(`/api/platform/support-reference-lookup/${reference}`),
  ]);
});
