import { describe, expect, it } from "vitest";
import {
  USER_PREFERENCES_COLOR_MODE_COOKIE_NAME,
  serializeUserPreferencesColorModeCookie,
} from "../features/preferences/api/color-mode-cookie";

describe("user preferences color mode cookie mirror", () => {
  it("serializes a server-readable mirror cookie for first paint", () => {
    expect(serializeUserPreferencesColorModeCookie("light", new Request("https://admin.test/catalog"))).toContain(
      `${USER_PREFERENCES_COLOR_MODE_COOKIE_NAME}=light; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000; Secure`,
    );
  });

  it("is secure behind the ingress, which calls the API over HTTP, and not in local development", () => {
    const behindIngress = new Request("http://platform-api:3000/me/preferences", {
      headers: { host: "chasesets.com", "x-forwarded-host": "chasesets.com", "x-forwarded-proto": "https" },
    });
    expect(serializeUserPreferencesColorModeCookie("dark", behindIngress)).toMatch(/; Secure$/);
    const local = new Request("http://localhost:3000/me/preferences");
    expect(serializeUserPreferencesColorModeCookie("dark", local)).not.toContain("Secure");
  });
});
