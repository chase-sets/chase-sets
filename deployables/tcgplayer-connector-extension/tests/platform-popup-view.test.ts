import { describe, expect, it } from "vitest";
import {
  createStatusRelay,
  frameHeight,
  pairingFailureMessages,
  popupFrame,
  sellerView,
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

  it("sizes the frame to the page's content within the popup's bounds", () => {
    expect(frameHeight(301.2)).toBe(302);
    expect(frameHeight(10)).toBe(popupFrame.minHeight);
    expect(frameHeight(5000)).toBe(popupFrame.maxHeight);
    for (const value of [Number.NaN, Infinity, -1, 0, "300", null]) expect(frameHeight(value)).toBeNull();
  });
});
