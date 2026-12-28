import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import { describe, expect, it } from "vitest";
import { canReachAdminSocialDestination, resolveAdminSocialDestination } from "./admin-destination";
import { resolveLegacyAdminSocialDestination } from "./legacy-admin-destination";

const supportPages = [
  "/support",
  "/support/requests",
  "/support/requests/sup_1",
  "/support/ebay-account-deletion",
  "/support/reference-lookup",
];

describe("admin support pages as sign-in destinations", () => {
  const destinations = [
    ...supportPages.flatMap((path) => [
      [`web ${path}`, resolveAdminSocialDestination(path, "web")] as const,
      [`pilot ${path}`, resolveAdminSocialDestination(path, "pilot")] as const,
    ]),
    ["legacy /support", resolveLegacyAdminSocialDestination("/support")] as const,
    ["legacy /support/requests", resolveLegacyAdminSocialDestination("/support/requests")] as const,
  ];

  it.each(destinations)("opens %s to the staff role only", (_label, destination) => {
    expect(destination.returnTo).not.toBe("/");
    const reachable = Object.keys(ROLE_PERMISSIONS).filter((role) => canReachAdminSocialDestination(role, destination));
    expect(reachable).toEqual(["platform-admin"]);
  });
});
