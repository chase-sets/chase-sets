import { resolveRolePermissions, type PermissionKey } from "@chase-sets/auth-context";
import { getSafeSameSitePath } from "../auth-support/same-site-path";

export type LegacyAdminSocialDestination = Readonly<{ returnTo: string; policy: "legacy"; surface: "legacy" }>;

// Keep the deployed admin clients' policy while they still use the shared
// Google entry. This is not the policy for either fixed Workspace route.
const routePermissions = [
  ["/access/users", ["security.manage"]],
  ["/access/api-keys", ["security.manage"]],
  ["/access/sessions", ["security.manage"]],
  ["/access/memberships", ["memberships.view"]],
  ["/access/invitations", ["memberships.view"]],
  ["/catalog", ["catalog.view"]],
  ["/growth/google-shopping", ["google-shopping.view"]],
  ["/growth/waitlist", ["public-presence.view"]],
  ["/growth/promo-bar", ["public-presence.view"]],
  ["/commerce/terms", ["commercial-terms.view"]],
  ["/commerce/postage-policies", ["postage-policies.view"]],
  ["/support/requests", ["support.platform.manage"]],
  ["/support/platform-feedback", ["platform-feedback.view"]],
  ["/platform", ["projection-operations.view"]],
] as const satisfies readonly (readonly [string, readonly PermissionKey[]])[];

const sectionPermissions = new Map<string, readonly PermissionKey[]>([
  [
    "/",
    [
      "accounts.view",
      "memberships.view",
      "security.manage",
      "catalog.view",
      "commercial-terms.view",
      "postage-policies.view",
      "google-shopping.view",
      "public-presence.view",
      "support.platform.manage",
      "platform-feedback.view",
    ],
  ],
  ["/access", ["accounts.view", "memberships.view", "security.manage"]],
  ["/growth", ["google-shopping.view", "public-presence.view"]],
  ["/commerce", ["commercial-terms.view", "postage-policies.view"]],
  ["/support", ["support.platform.manage", "platform-feedback.view"]],
  ["/platform", ["projection-operations.view"]],
]);

export function resolveLegacyAdminSocialDestination(hint: string | null): LegacyAdminSocialDestination {
  return { returnTo: getSafeSameSitePath(hint) ?? "/", policy: "legacy", surface: "legacy" };
}

export function canReachLegacyAdminSocialDestination(roleKey: string, destination: LegacyAdminSocialDestination) {
  const pathname = new URL(destination.returnTo, "https://auth.chasesets.invalid").pathname;
  const required = sectionPermissions.get(pathname) ??
    routePermissions.find(([path]) => pathname === path || pathname.startsWith(`${path}/`))?.[1] ?? ["accounts.view"];
  const permissions = resolveRolePermissions(roleKey);
  return required.some((permission) => permissions.includes(permission));
}
