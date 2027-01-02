import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import { listingsToFixRoutes } from "../api/route";
import { fixableCompositionReasons, fixableHolds, heldOnPurpose, listingToFixReasons } from "../domain/reasons";
import { readListingToFixCursor } from "../read-model/queries";

describe("listings to fix", () => {
  it("never calls a listing that is off a channel on purpose something to fix", () => {
    const fixable: string[] = fixableCompositionReasons.map(([code]) => code);
    expect(heldOnPurpose.filter((code) => fixable.includes(code))).toEqual([]);
    // Said once for the whole connection.
    expect(fixable).not.toContain("publication-settings-missing");
    for (const [, reason] of [...fixableCompositionReasons, ...fixableHolds])
      expect(listingToFixReasons).toContain(reason);
  });

  it("reads only the places it wrote", () => {
    const written = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    expect(readListingToFixCursor(written([1, "listing", ""]))).toEqual([1, "listing", ""]);
    for (const wrong of [
      written([0, "listing", ""]),
      written([listingToFixReasons.length + 1, "listing", ""]),
      written([1.5, "listing", ""]),
      written([1, "list\u0000ing", ""]),
      written([1, "x".repeat(201), ""]),
      written([1, "listing"]),
      written({}),
      "%%%",
    ])
      expect(readListingToFixCursor(wrong)).toBeNull();
  });

  it("asks only for the signed-in account, and refuses a filter it doesn't know", async () => {
    const query = vi.fn(async (_text: string, _values?: readonly unknown[]) => ({ rows: [] }));
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { userId: "usr_seller", accountId: "acc_seller", permissions: ["channels.view"] });
      await next();
    });
    app.route("/", listingsToFixRoutes({ query } as never));
    for (const wrong of ["?reason=nothing", "?cursor=nothing", "?connection=%00"])
      expect((await app.request(`/${wrong}`)).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
    const answer = await app.request("/?reason=price&connection=connection_1");
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await answer.json()).toEqual({ connections: [], drafts: 0, counts: [], items: [], nextCursor: null });
    expect(query.mock.calls.map(([, values]) => values?.[0])).toEqual(Array(4).fill("acc_seller"));
  });
});
