import { resolveRolePermissions, type PermissionKey } from "@chase-sets/auth-context";
import { getSafeSameSitePath } from "../auth-support/same-site-path";

const policies = {
  root: [],
  access: ["accounts.view", "memberships.view", "security.manage"],
  security: ["security.manage"],
  memberships: ["memberships.view"],
  catalog: ["catalog.view"],
  growth: ["google-shopping.view", "public-presence.view"],
  shopping: ["google-shopping.view"],
  presence: ["public-presence.view"],
  commerce: ["commercial-terms.view", "postage-policies.view"],
  terms: ["commercial-terms.view"],
  postage: ["postage-policies.view"],
  returns: ["return-intake.view"],
  recovered: ["recovered-inventory.view"],
  payouts: ["payouts.reconcile", "payouts.platform.view"],
  wallets: ["wallet-adjustments.view"],
  support: ["support.manage", "platform-feedback.view"],
  requests: ["support.manage"],
  referenceLookup: ["support.platform.manage"],
  reported: ["reported-content.view"],
  feedback: ["platform-feedback.view"],
  feedbackAttention: ["support.platform.view"],
  projections: ["projection-operations.view"],
  providers: ["provider-connections.view"],
  listingEvidence: ["listing-evidence-policy.view"],
  policy: ["platform-policy.view"],
  insights: ["insights-dashboards.view"],
} as const satisfies Record<string, readonly PermissionKey[]>;

export type AdminSocialDestination = Readonly<{ returnTo: string; policy: keyof typeof policies }>;
export type AdminSocialSurface = "web" | "pilot";

// Match known destination shapes. The pilot also checks its actual mount
// before sending the hint; a surface never changes the permission of a route.
const routes: readonly (readonly [RegExp, AdminSocialDestination["policy"], AdminSocialSurface?])[] = [
  [/^\/access$/, "access"],
  [/^\/access\/accounts(?:\/[^/]+)?$/, "root"],
  [/^\/access\/(?:users|api-keys|sessions)(?:\/[^/]+)?$/, "security"],
  [/^\/access\/(?:memberships|invitations)(?:\/[^/]+)?$/, "memberships"],
  [/^\/catalog$/, "catalog"],
  [
    /^\/catalog\/(?:blueprints|catalog-items|categories|components|dimensions|display-templates|fields|reference-types|reference-records|scope-coverage|scopes)(?:\/[^/]+)?$/,
    "catalog",
  ],
  [/^\/catalog\/(?:providers|source-observations)\/[^/]+$/, "catalog"],
  [/^\/catalog\/integrations(?:\/(?:governance|settings|health))?$/, "catalog"],
  [/^\/catalog\/integrations\/observation-evidence\/[^/]+$/, "catalog", "web"],
  [/^\/catalog\/integrations\/(?:evidence\/[^/]+|import-preview)$/, "catalog", "pilot"],
  [/^\/growth$/, "growth"],
  [/^\/growth\/google-shopping$/, "shopping"],
  [/^\/growth\/(?:waitlist|promo-bar|campaign-analytics)$/, "presence"],
  [/^\/commerce$/, "commerce"],
  [/^\/commerce\/terms(?:\/(?:schedules|agreements)(?:\/[^/]+)?|\/accounts\/[^/]+\/agreements\/new)?$/, "terms"],
  [/^\/commerce\/postage-policies(?:\/[^/]+)?$/, "postage"],
  [/^\/commerce\/return-intake$/, "returns"],
  [/^\/commerce\/recovered-items$/, "recovered"],
  [/^\/commerce\/(?:money-health|payout-operations)$/, "payouts"],
  [/^\/commerce\/wallet-workbench\/[^/]+$/, "wallets"],
  [/^\/support$/, "support"],
  [/^\/support\/(?:requests(?:\/[^/]+)?|ebay-account-deletion)$/, "requests"],
  [/^\/support\/reference-lookup$/, "referenceLookup"],
  [/^\/support\/(?:reported-content(?:\/[^/]+\/[^/]+)?|risk-alerts(?:\/[^/]+)?)$/, "reported"],
  [/^\/support\/(?:platform-feedback(?:\/[^/]+)?|csat)$/, "feedback"],
  [/^\/support\/customer-feedback\/attention$/, "feedbackAttention"],
  [/^\/platform(?:\/(?:operations-attention|projections(?:\/reference)?))?$/, "projections"],
  [/^\/platform\/provider-connections$/, "providers"],
  [/^\/platform\/listing-evidence-policy$/, "listingEvidence"],
  [/^\/platform\/policy-console(?:\/[^/]+)?$/, "policy"],
  [/^\/platform\/insights\/(?:ops-dashboard|offer-economics)$/, "insights"],
];

export function resolveAdminSocialDestination(
  hint: string | null,
  surface: AdminSocialSurface,
): AdminSocialDestination {
  const returnTo = getSafeSameSitePath(hint);
  if (returnTo) {
    const url = new URL(returnTo, "https://auth.chasesets.invalid");
    if (!/%2f|%5c/i.test(url.pathname)) {
      const pathname = url.pathname.replace(/\/$/, "");
      const route = routes.find(([pattern, , owner]) => (!owner || owner === surface) && pattern.test(pathname));
      if (route) return { returnTo: `${url.pathname}${url.search}${url.hash}`, policy: route[1] };
    }
  }
  return { returnTo: "/", policy: "root" };
}

export function readAdminSocialDestination(value: unknown): AdminSocialDestination | null {
  if (!value || typeof value !== "object" || !("policy" in value) || !("returnTo" in value)) return null;
  const { policy, returnTo } = value;
  if (typeof policy !== "string" || !Object.hasOwn(policies, policy) || typeof returnTo !== "string") return null;
  if (getSafeSameSitePath(returnTo) !== returnTo) return null;
  return { policy: policy as AdminSocialDestination["policy"], returnTo };
}

export function canReachAdminSocialDestination(roleKey: string, destination: AdminSocialDestination): boolean {
  if (destination.policy === "root") return roleKey === "platform-admin";
  const permissions = resolveRolePermissions(roleKey);
  return policies[destination.policy].some((permission) => permissions.includes(permission));
}
