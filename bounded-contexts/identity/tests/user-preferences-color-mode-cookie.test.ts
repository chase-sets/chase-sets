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
});
