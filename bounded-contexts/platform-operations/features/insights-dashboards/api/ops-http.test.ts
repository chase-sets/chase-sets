import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PlatformOperationsApiEnv } from "../../../api";
import { createOpsDashboardRoutes } from "./ops-http";
import type { OpsDashboardServices } from "./ops-runtime";

describe("ops dashboard routes", () => {
  it.each(["/summary", "/series", "/reconciliation-runs"])(
    "names the ops dashboard to staff without insights-dashboards.view on %s",
    async (path) => {
      const services = {
        getPlatformKpiSummary: vi.fn(),
        getPlatformLiquiditySummary: vi.fn(),
        getTopCatalogItemsByGmv: vi.fn(),
        getPlatformGmvSeries: vi.fn(),
        listReconciliationRuns: vi.fn(),
      };
      const app = new Hono<PlatformOperationsApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "ses_test",
          tenantId: "tnt_test",
          userId: "usr_support",
          accountId: "acc_support",
          membershipId: "mem_test",
          roleKey: "support",
          permissions: ["platform-feedback.view"],
        });
        await next();
      });
      app.route("/", createOpsDashboardRoutes(services as unknown as OpsDashboardServices));

      const response = await app.request(path);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: { code: "authorization_forbidden", message: "You don't have access to the ops dashboard." },
      });
      for (const read of Object.values(services)) expect(read).not.toHaveBeenCalled();
    },
  );

  it.each(["/summary?to=2026-02-30", "/summary?from=nonsense", "/series?to=2026", "/series?from=2026-02-30"])(
    "answers 400 to %s",
    async (path) => {
      const app = new Hono<PlatformOperationsApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "ses_test",
          tenantId: "tnt_test",
          userId: "usr_admin",
          accountId: "acc_admin",
          membershipId: "mem_test",
          roleKey: "platform-admin",
          permissions: ["insights-dashboards.view"],
        });
        await next();
      });
      app.route("/", createOpsDashboardRoutes({} as OpsDashboardServices));

      const response = await app.request(path);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "validation_failed" } });
    },
  );
});
