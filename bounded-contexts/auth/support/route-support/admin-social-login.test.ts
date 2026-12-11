import { describe, expect, it } from "vitest";
import { createAdminGoogleWorkspaceSocialLoginHref, getSafeAdminReturnTo } from "./admin-social-login";

describe("admin social login route support", () => {
  it("keeps safe in-app return paths for admin SSO", () => {
    expect(getSafeAdminReturnTo(new URLSearchParams("returnTo=/support/platform-feedback"), "/access/accounts")).toBe(
      "/support/platform-feedback",
    );
    expect(
      getSafeAdminReturnTo(new URLSearchParams("returnTo=/growth/waitlist%3Fstatus%3Dnew"), "/access/accounts"),
    ).toBe("/growth/waitlist?status=new");
  });

  it("falls back when admin return paths are missing or external", () => {
    expect(getSafeAdminReturnTo(new URLSearchParams(), "/access/accounts")).toBe("/access/accounts");
    expect(getSafeAdminReturnTo(new URLSearchParams("returnTo=//evil.example/path"), "/access/accounts")).toBe(
      "/access/accounts",
    );
    expect(getSafeAdminReturnTo(new URLSearchParams("returnTo=%2F%5Cevil.example%2Fpath"), "/access/accounts")).toBe(
      "/access/accounts",
    );
    expect(getSafeAdminReturnTo(new URLSearchParams("returnTo=https://evil.example/path"), "/access/accounts")).toBe(
      "/access/accounts",
    );
  });

  it("uses the fixed Admin Web Workspace start and preserves the requested route", () => {
    expect(createAdminGoogleWorkspaceSocialLoginHref("/support/platform-feedback")).toBe(
      "/api/auth/admin/social/google/start?returnTo=%2Fsupport%2Fplatform-feedback",
    );
    expect(createAdminGoogleWorkspaceSocialLoginHref("/catalog/integrations")).toBe(
      "/api/auth/admin/social/google/start?returnTo=%2Fcatalog%2Fintegrations",
    );
    expect(createAdminGoogleWorkspaceSocialLoginHref("/growth/waitlist?status=new")).toBe(
      "/api/auth/admin/social/google/start?returnTo=%2Fgrowth%2Fwaitlist%3Fstatus%3Dnew",
    );
  });
});
