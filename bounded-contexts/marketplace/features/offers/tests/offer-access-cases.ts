import {
  resolveAgentOAuthScopedPermissions,
  resolveRolePermissions,
  type AgentOAuthScope,
  type ResolvedActor,
} from "@chase-sets/auth-context";

const owner = resolveRolePermissions("owner");

function agent(...scopes: readonly AgentOAuthScope[]) {
  return {
    permissions: resolveAgentOAuthScopedPermissions(scopes, owner),
    agentGrant: { grantId: "agt_1", scopes } as unknown as ResolvedActor["agentGrant"],
  };
}

/**
 * Who may read what an account lets its Offers do and be charged for, and who may change it. A signed-in person may
 * submit an Offer whatever their role, an agent only when it may change Offers, and a guest at checkout never.
 */
export const offerAccessCases: readonly Readonly<{
  who: string;
  access: Partial<ResolvedActor>;
  reads: boolean;
  writes: boolean;
}>[] = [
  ...(["owner", "manager"] as const).map((roleKey) => ({
    who: roleKey,
    access: { roleKey, permissions: resolveRolePermissions(roleKey) },
    reads: true,
    writes: true,
  })),
  ...(["fulfillment", "viewer"] as const).map((roleKey) => ({
    who: roleKey,
    access: { roleKey, permissions: resolveRolePermissions(roleKey) },
    reads: true,
    writes: false,
  })),
  {
    who: "platform-admin, who holds no Offer permission",
    access: { roleKey: "platform-admin", permissions: resolveRolePermissions("platform-admin") },
    reads: false,
    writes: false,
  },
  {
    who: "an owner who has not confirmed their email",
    access: {
      permissions: owner.filter((permission) => permission !== "offers.manage"),
      withheldPermissions: [{ permission: "offers.manage", reason: "email_verification_required" }],
    },
    reads: true,
    writes: true,
  },
  {
    // The user stays the test's own: the policy and payment routes refuse a user their context does not name first.
    who: "a guest at checkout",
    access: {
      sessionId: "guest:gct_1",
      sessionProvenance: "guest-checkout",
      membershipId: "guest:gct_1",
      roleKey: "guest-buyer",
      permissions: ["guest-checkout.manage"],
    },
    reads: false,
    writes: false,
  },
  {
    who: "an agent allowed to read listings and the catalog",
    access: agent("listings:read", "catalog:read"),
    reads: false,
    writes: false,
  },
  { who: "an agent allowed to read offers", access: agent("offers:read"), reads: true, writes: false },
  { who: "an agent allowed to change offers", access: agent("offers:read", "offers:write"), reads: true, writes: true },
];
