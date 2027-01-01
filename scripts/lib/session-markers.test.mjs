import { describe, expect, it } from "vitest";
import { addCookieMarkers, watchSessionMarkers } from "./session-markers.mjs";

describe("session markers", () => {
  function browser(cookies) {
    const handlers = [];
    return {
      on: (event, handler) => event === "response" && handlers.push(handler),
      cookies,
      respond: () => handlers.forEach((handler) => handler()),
    };
  }

  it("keeps every cookie value that is not empty", () => {
    const markers = new Set(["initial-cookie"]);
    addCookieMarkers(markers, [{ value: "rotated-cookie" }, { value: "" }]);
    expect(markers).toEqual(new Set(["initial-cookie", "rotated-cookie"]));
  });

  it("harvests a cookie that a response rotated", async () => {
    const context = browser(async () => [{ value: "rotated-cookie-marker" }]);
    const forbidden = new Set();
    const harvest = watchSessionMarkers(context, forbidden);
    context.respond();
    await Promise.allSettled([...harvest.cookieReads]);
    expect(forbidden).toContain("rotated-cookie-marker");
    expect(harvest.hasFailure()).toBe(false);
  });

  it("tells that cookies could not be read", async () => {
    const context = browser(async () => {
      throw new Error("closed");
    });
    const harvest = watchSessionMarkers(context, new Set());
    context.respond();
    await Promise.allSettled([...harvest.cookieReads]);
    await Promise.resolve();
    expect(harvest.hasFailure()).toBe(true);
  });
});
