import { describe, expect, it } from "vitest";
import { lastFailureMessages, lastFailureText } from "../src/last-failure";
import {
  createStatusRelay,
  frameHeight,
  pairingFailureMessages,
  popupFrame,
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

  it("says what the extension could not finish last and when, in words, only while paired", () => {
    const at = "2026-10-07T12:00:00.000Z";
    const when = new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    for (const [kind, message] of Object.entries(lastFailureMessages)) {
      expect(message).not.toMatch(/[_{}\u2014]|error|code|\d{3}/i);
      const lastFailure = lastFailureText({ kind, at });
      expect(sellerView({ ok: true, status: { state: "paired-idle" }, lastFailure })).toEqual({
        state: "Paired",
        detail: `Last problem, ${when}: ${message}`,
        canPair: false,
      });
      expect(sellerView({ ok: true, status: { state: "paused" }, lastFailure }).detail).toBeNull();
      // A pairing given no work comes first.
      expect(sellerView({ ok: true, status: { state: "paired-idle", workRefused: true }, lastFailure })).toEqual({
        ...workRefusedView,
        canPair: true,
      });
    }
    for (const lastFailure of [undefined, null, 7, { kind: "stopped", at }])
      expect(sellerView({ ok: true, status: { state: "paired-idle" }, lastFailure }).detail).toBeNull();
    for (const value of [undefined, null, "stopped", {}, { kind: "toString", at }, { kind: "stopped", at: "later" }])
      expect(lastFailureText(value)).toBeNull();
  });

  it("sizes the frame to the page's content within the popup's bounds", () => {
    expect(frameHeight(301.2)).toBe(302);
    expect(frameHeight(10)).toBe(popupFrame.minHeight);
    expect(frameHeight(5000)).toBe(popupFrame.maxHeight);
    for (const value of [Number.NaN, Infinity, -1, 0, "300", null]) expect(frameHeight(value)).toBeNull();
  });
});
