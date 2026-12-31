import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendAccountSelectionCookie,
  appendSessionCookie,
  clearAccountSelectionCookie,
  clearGuestCheckoutCookie,
  clearSessionCookie,
  readCookie,
} from "./http";

function setCookieHeaders(write: (headers: Headers, request?: Request) => void) {
  return [
    new Request("https://marketplace.example.test/sign-in"),
    new Request("http://localhost/sign-in"),
    undefined,
  ].map((request) => {
    const headers = new Headers();
    write(headers, request);
    return headers.getSetCookie();
  });
}

describe("auth cookie reading", () => {
  it("treats a cookie whose value cannot be decoded as absent and keeps the others", () => {
    const request = new Request("https://marketplace.example.test/sign-in", {
      headers: { cookie: "other=%; chase_sets_session=ses%20a; chase_sets_account_selection=%E0%A4%A" },
    });
    expect(readCookie(request, "chase_sets_session")).toBe("ses a");
    expect(readCookie(request, "chase_sets_account_selection")).toBeNull();
  });
});

describe("auth cookie headers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-20T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("writes the exact session Set-Cookie headers", () => {
    expect(
      setCookieHeaders((headers, request) =>
        appendSessionCookie(headers, "ses a;b", "2026-10-20T13:00:00.250Z", request),
      ),
    ).toEqual([
      ["chase_sets_session=ses%20a%3Bb; Path=/; HttpOnly; SameSite=Lax; Max-Age=3601; Secure"],
      ["chase_sets_session=ses%20a%3Bb; Path=/; HttpOnly; SameSite=Lax; Max-Age=3601"],
      ["chase_sets_session=ses%20a%3Bb; Path=/; HttpOnly; SameSite=Lax; Max-Age=3601"],
    ]);
    expect(setCookieHeaders((headers, request) => clearSessionCookie(headers, request))).toEqual([
      ["chase_sets_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure"],
      ["chase_sets_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
      ["chase_sets_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
    ]);
  });

  it("writes the exact account selection Set-Cookie headers", () => {
    expect(
      setCookieHeaders((headers, request) =>
        appendAccountSelectionCookie(headers, "sel a;b", "2026-10-20T11:59:00.000Z", request),
      ),
    ).toEqual([
      ["chase_sets_account_selection=sel%20a%3Bb; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure"],
      ["chase_sets_account_selection=sel%20a%3Bb; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
      ["chase_sets_account_selection=sel%20a%3Bb; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
    ]);
    expect(setCookieHeaders((headers, request) => clearAccountSelectionCookie(headers, request))).toEqual([
      ["chase_sets_account_selection=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure"],
      ["chase_sets_account_selection=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
      ["chase_sets_account_selection=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
    ]);
  });

  it.each(["true", undefined])("marks cookies secure behind the ingress (forwarded headers trusted: %s)", (trusted) => {
    vi.stubEnv("CHASE_SETS_TRUST_FORWARDED_HEADERS", trusted);
    const request = new Request("http://platform-api:3000/social/google/callback", {
      headers: { host: "chasesets.com", "x-forwarded-host": "chasesets.com", "x-forwarded-proto": "https" },
    });
    const headers = new Headers();
    appendSessionCookie(headers, "ses_1", "2026-10-20T13:00:00.000Z", request);
    clearSessionCookie(headers, request);
    appendAccountSelectionCookie(headers, "sel_1", "2026-10-20T13:00:00.000Z", request);
    clearAccountSelectionCookie(headers, request);
    clearGuestCheckoutCookie(headers, request);
    expect(headers.getSetCookie()).toHaveLength(5);
    for (const cookie of headers.getSetCookie()) expect(cookie).toMatch(/; Secure$/);
  });

  it("writes the exact guest checkout clearing Set-Cookie header", () => {
    expect(setCookieHeaders((headers, request) => clearGuestCheckoutCookie(headers, request))).toEqual([
      ["chase_sets_guest_checkout=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure"],
      ["chase_sets_guest_checkout=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
      ["chase_sets_guest_checkout=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
    ]);
  });
});
