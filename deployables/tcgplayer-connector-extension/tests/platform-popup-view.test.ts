import { describe, expect, it, vi } from "vitest";
import { catalogOperatorExtensionEnglishTranslations } from "@chase-sets/catalog/client";
import {
  catalogFailureMessages,
  catalogFailures,
  createStatusRelay,
  frameHeight,
  pairingFailureMessages,
  popupFrame,
  readCatalog,
  sellerView,
  workRefusedView,
} from "../src/platform-popup-view";

describe("platform-popup-view", () => {
  it("re-sends the latest status when the sandboxed page is ready, so it never stays on Checking", () => {
    const posted: unknown[] = [];
    const relay = createStatusRelay((payload) => posted.push(payload));
    relay.ready();
    expect(posted).toEqual([]);
    relay.publish({ seller: 1 });
    relay.publish({ seller: 2 });
    relay.ready();
    expect(posted).toEqual([{ seller: 1 }, { seller: 2 }, { seller: 2 }]);
  });

  it("shows the seller state in words, offers Pair only while unpaired, and explains a failed Pair", () => {
    expect(sellerView({ ok: true, status: { state: "unpaired" } })).toEqual({
      state: "Not paired",
      detail: null,
      canPair: true,
    });
    expect(sellerView({ ok: true, status: { state: "paired-idle" } })).toEqual({
      state: "Paired",
      detail: null,
      canPair: false,
    });
    for (const [reason, message] of Object.entries(pairingFailureMessages)) {
      expect(message).not.toMatch(/[_{}]|error|code/i);
      expect(sellerView({ ok: true, status: { state: "unpaired", pairingFailure: reason } })).toEqual({
        state: "Not paired",
        detail: message,
        canPair: true,
      });
    }
    expect(sellerView({ ok: true, status: { state: "unpaired", pairingFailure: "toString" } }).detail).toBeNull();
    expect(sellerView({ ok: false })).toEqual({ state: "Unavailable", detail: null, canPair: false });
    expect(sellerView({ ok: true, status: { state: "constructor" } }).state).toBe("Unavailable");
  });

  it("says a pairing Chase Sets refuses work needs pairing again from the connection page, never Paired", () => {
    const view = sellerView({ ok: true, status: { state: "paired-idle", workRefused: true } });
    // Pair is offered: the background asks Chase Sets first and pairs only once the old pairing ended.
    expect(view).toEqual({ ...workRefusedView, canPair: true });
    expect(view.state).toBe("Needs pairing again");
    expect(view.state).not.toMatch(/paired-idle|^Paired$/);
    expect(view.detail).toContain("TCGplayer sync has stopped");
    expect(view.detail).toContain("open your TCGplayer connection and choose Pair this browser's extension");
    expect(view.detail).toContain("click Pair this browser here");
    expect(view.detail).not.toMatch(/[_{}]|error|code|403|authoriz/i);
    // Only the background's own true counts, and only while paired.
    for (const workRefused of [false, "true", 1, null])
      expect(sellerView({ ok: true, status: { state: "paired-idle", workRefused } })).toEqual({
        state: "Paired",
        detail: null,
        canPair: false,
      });
    expect(sellerView({ ok: true, status: { state: "paused", workRefused: true } }).state).toBe("Paused");
    expect(sellerView({ ok: true, status: { state: "revoked", workRefused: true } })).toEqual({
      state: "Pairing ended. Pair again to continue.",
      detail: null,
      canPair: true,
    });
  });

  it("sizes the frame to the page's content within the popup's bounds", () => {
    expect(frameHeight(301.2)).toBe(302);
    expect(frameHeight(10)).toBe(popupFrame.minHeight);
    expect(frameHeight(5000)).toBe(popupFrame.maxHeight);
    for (const value of [Number.NaN, Infinity, -1, 0, "300", null]) expect(frameHeight(value)).toBeNull();
  });

  it("names each Catalog environment's failures in words, and shows only the closed codes", () => {
    const at = "2026-11-01T12:00:00.000Z";
    for (const [code, message] of Object.entries(catalogFailureMessages)) {
      expect(message).not.toMatch(/[_{}]|error|code/i);
      const [line, ...rest] = catalogFailures([{ state: "idle", failures: [] }, { failures: [{ code, at }] }]);
      expect(line).toMatch(/^production, .*2026/);
      expect(line?.endsWith(`: ${message}`)).toBe(true);
      expect(rest).toEqual([]);
    }
    const both = catalogFailures([
      { failures: [{ code: "poll-refused", at }] },
      { failures: [{ code: "dispatch-exception", at }] },
    ]);
    expect(both.map((line) => line.split(",")[0])).toEqual(["staging", "production"]);
    for (const failure of [
      { code: "https://provider.invalid/", at },
      { code: "toString", at },
      { code: "poll-refused", at: "yesterday" },
      null,
    ])
      expect(catalogFailures([{ failures: [failure] }, null])).toEqual([]);
    expect(catalogFailures([{ state: "unavailable" }, { failures: "poll-refused" }])).toEqual([]);
  });

  it("uses Catalog's own words for every failure", () => {
    const prefix = "catalog.operatorExtension.failure.";
    const catalog = Object.entries(catalogOperatorExtensionEnglishTranslations)
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, message]) => [key.slice(prefix.length), message]);
    expect(catalogFailureMessages).toEqual(Object.fromEntries(catalog));
  });

  it("still shows one Catalog environment when the other's status cannot be read", async () => {
    const send = vi.fn(async ({ environment }: { environment: string }) => {
      if (environment === "staging") throw new Error("no answer");
      return { state: "idle" };
    });
    expect(await readCatalog(send)).toEqual([{ state: "unavailable" }, { state: "idle" }]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
