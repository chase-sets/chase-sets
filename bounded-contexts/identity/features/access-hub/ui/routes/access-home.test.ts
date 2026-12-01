import { afterEach, expect, it, vi } from "vitest";
import * as adapter from "../../../../routes/admin/access-home";
import type { AccessHome } from "../../api/contracts";
import * as featureRoute from "./access-home";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps the public route exports bound to the feature route", () => {
  expect(adapter.default).toBe(featureRoute.default);
  expect(adapter.loader).toBe(featureRoute.loader);
  expect(adapter.meta).toBe(featureRoute.meta);
});

it.each([
  ["?search=%20North%20%26%20South%20", "North & South"],
  ["?search=%20%20", ""],
  ["", ""],
])("loads /access%s through the Identity request client", async (query, search) => {
  const data: AccessHome = {
    accounts: [
      {
        account_id: "acc_test",
        name: "north-and-south",
        display_name: "North & South",
        account_type: "business",
        status: "active",
        badges: [],
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    account_total: 1,
    attention: {
      pending_invitations: [],
      api_keys_needing_rotation: [],
      suspended_accounts: [],
      memberships_awaiting_review: [],
    },
  };
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(data));
  vi.stubGlobal("fetch", fetch);

  const url = new URL(`https://admin.example.test/access${query}`);
  const cookie = "session=synthetic-test-session";
  const request = new Request(url, { headers: { cookie } });

  await expect(adapter.loader({ request, url, pattern: "/access", params: {}, context: undefined })).resolves.toEqual({
    data,
    search,
  });

  expect(fetch).toHaveBeenCalledTimes(1);
  const [input, init] = fetch.mock.calls[0]!;
  const upstream = new Request(input, init);
  const destination = new URL(upstream.url);
  expect(destination.origin).toBe(url.origin);
  expect(destination.pathname).toBe("/api/identity/access-hub");
  expect([...destination.searchParams]).toEqual(search ? [["search", search]] : []);
  expect(upstream.method).toBe("GET");
  expect(upstream.headers.get("cookie")).toBe(cookie);
});
