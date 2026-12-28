import { resolveRolePermissions, type PermissionKey } from "@chase-sets/auth-context";
import { getSafeSameSitePath } from "../auth-support/same-site-path";
import {
  canReachLegacyAdminSocialDestination,
  resolveLegacyAdminSocialDestination,
  type LegacyAdminSocialDestination,
} from "./legacy-admin-destination";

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
  support: ["support.platform.manage", "platform-feedback.view"],
  requests: ["support.platform.manage"],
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

export type AdminSocialSurface = "web" | "pilot";
type FixedAdminSocialDestination = Readonly<{
  returnTo: string;
  policy: keyof typeof policies;
  surface: AdminSocialSurface;
}>;
export type AdminSocialDestination = FixedAdminSocialDestination | LegacyAdminSocialDestination;

// Match known destination shapes. The caller does not establish the landing's
// eligibility: requests to Auth can bypass the pilot's local relay.
const routes: readonly (readonly [RegExp, FixedAdminSocialDestination["policy"], AdminSocialSurface?])[] = [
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
  [/^\/catalog\/scopes\/attention\/review$/, "catalog", "pilot"],
  [/^\/catalog\/blueprints\/[^/]+\/(?:field-rules|dimension-rules|product-resolution-rules)$/, "catalog", "pilot"],
  [/^\/catalog\/catalog-items\/[^/]+\/(?:publish|fields|contents)$/, "catalog", "pilot"],
  [/^\/catalog\/dimensions\/[^/]+\/options\/[^/]+$/, "catalog", "pilot"],
  [/^\/catalog\/reference-records\/[^/]+\/edit$/, "catalog", "pilot"],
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

// Non-page handlers can shadow an ID shape. They are not sign-in landings.
const pilotNonPages = [
  /^\/catalog\/(?:dimensions|fields|categories|components|blueprints|display-templates|reference-types|reference-records|catalog-items)\/live$/,
  /^\/catalog\/jobs\/[^/]+\/live$/,
  /^\/catalog\/dimensions\/[^/]+\/options\/order$/,
  /^\/platform\/(?:projections|operations-attention)\/live$/,
  /^\/commerce\/payout-operations\/live$/,
  /^\/growth\/(?:google-shopping\/live|waitlist\/export)$/,
  /^\/support\/(?:platform-feedback\/export|requests\/[^/]+\/attachments\/[^/]+)$/,
];

function isPilotLandingHint(returnTo: string, url: URL, pathname: string): boolean {
  if (/[^\x21-\x7e]|#|%(?![0-9a-f]{2})|%(?:[01][0-9a-f]|5c|7f)/i.test(returnTo)) return false;
  if (url.pathname !== returnTo.split("?", 1)[0]) return false;
  try {
    const decodedPath = decodeURIComponent(pathname);
    return !pilotNonPages.some((pattern) => pattern.test(decodedPath));
  } catch {
    return false;
  }
}

export function resolveAdminSocialDestination(
  hint: string | null,
  surface: AdminSocialSurface,
): FixedAdminSocialDestination {
  const returnTo = getSafeSameSitePath(hint);
  if (returnTo) {
    const url = new URL(returnTo, "https://auth.chasesets.invalid");
    const pathname = url.pathname.replace(/\/$/, "");
    if (!/%2f|%5c/i.test(url.pathname) && (surface !== "pilot" || isPilotLandingHint(returnTo, url, pathname))) {
      const route = routes.find(([pattern, , owner]) => (!owner || owner === surface) && pattern.test(pathname));
      if (route)
        return {
          returnTo: surface === "pilot" ? returnTo : `${url.pathname}${url.search}${url.hash}`,
          policy: route[1],
          surface,
        };
    }
  }
  return { returnTo: "/", policy: "root", surface };
}

export function readAdminSocialDestination(value: unknown): AdminSocialDestination | null {
  if (!value || typeof value !== "object" || !("policy" in value) || !("returnTo" in value)) return null;
  const { policy, returnTo } = value;
  const surface = "surface" in value ? value.surface : undefined;
  if (typeof returnTo !== "string" || getSafeSameSitePath(returnTo) !== returnTo) return null;
  if (surface === "legacy") return policy === "legacy" ? resolveLegacyAdminSocialDestination(returnTo) : null;
  if (typeof policy !== "string" || !Object.hasOwn(policies, policy)) return null;
  if (surface !== "pilot" && surface !== "web") return null;
  const resolved = resolveAdminSocialDestination(returnTo, surface);
  if (resolved.returnTo !== returnTo || resolved.policy !== policy) return null;
  return resolved;
}

export function canReachAdminSocialDestination(roleKey: string, destination: AdminSocialDestination): boolean {
  if (destination.surface === "legacy") return canReachLegacyAdminSocialDestination(roleKey, destination);
  if (destination.policy === "root") return roleKey === "platform-admin";
  const permissions = resolveRolePermissions(roleKey);
  return policies[destination.policy].some((permission) => permissions.includes(permission));
}
