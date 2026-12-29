import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { buildChannelsApi, type ChannelsApiEnv } from "../api";
import { createChannelsServicesForTest } from "./channels-services-test-support";

describe("Channels write permission", () => {
  it("refuses every change from a member who may only view channels", async () => {
    const api = buildChannelsApi(createChannelsServicesForTest());
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "acc_viewer", permissions: ["channels.view"] });
      await next();
    });
    app.route("/", api);

    const writes = api.routes.filter(({ method }) => !["GET", "HEAD", "ALL"].includes(method));
    expect(writes.length).toBeGreaterThan(0);

    const open: string[] = [];
    for (const { method, path } of writes) {
      const url = `http://local${path.replaceAll(/:\w+(\{[^}]*\})?/g, "x")}`;
      const { status } = await app.request(url, { method });
      if (status !== 403) open.push(`${method} ${path} answered ${status}`);
    }
    expect(open).toEqual([]);
  });
});
