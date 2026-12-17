import { describe, expect, it, vi } from "vitest";
import { createChannelPackageRoutes } from "../api/package-route";

describe("channel package routes", () => {
  it("requires the existing fulfillment viewer permission", async () => {
    const app = createChannelPackageRoutes({
      pack: vi.fn(),
      void: vi.fn(),
      dispatch: vi.fn(),
    });
    const response = await app.request("/pkg_1/pack", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "authentication_required" } });
  });
});

