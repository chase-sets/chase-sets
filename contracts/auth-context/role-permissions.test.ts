import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PERMISSION_KEYS, PERMISSION_PRESETS, ROLE_PERMISSIONS, type PermissionKey } from "./index";

const PLATFORM_ONLY_PERMISSIONS = [
  "catalog.manage",
  "catalog.view",
  "commercial-terms.manage",
  "commercial-terms.view",
  "google-shopping.manage",
  "google-shopping.view",
  "insights-dashboards.view",
  "listing-evidence-policy.view",
  "payouts.manage",
  "payouts.reconcile",
  "platform-policy.view",
  "postage-policies.manage",
  "postage-policies.view",
  "projection-operations.operate",
  "projection-operations.rebuild",
  "projection-operations.view",
  "public-presence.manage",
  "public-presence.view",
  "return-intake.manage",
  "return-intake.view",
] as const satisfies readonly PermissionKey[];
const platformOnly = new Set<string>(PLATFORM_ONLY_PERMISSIONS);
const newPlatformGrants = [
  "security.platform.manage",
  "support.platform.manage",
  "support.platform.view",
] as const satisfies readonly PermissionKey[];

const feedbackPrivacyGrants = [
  "customer-feedback.privacy.audit-feedback-privacy",
  "customer-feedback.privacy.export-sensitive-feedback",
  "customer-feedback.privacy.manage-feedback-holds",
  "customer-feedback.privacy.redact-feedback",
  "customer-feedback.privacy.view-comments",
] as const satisfies readonly PermissionKey[];

type PreMoveFixture = Readonly<{
  source: Readonly<{ commit: string; path: string; blob: string; export: string }>;
  rolePermissions: Readonly<Record<string, readonly string[]>>;
}>;

// Generated once from Auth's AUTH_ROLE_PERMISSIONS at the base commit of the
// move (#3467); `source` names the exact blob it was exported from.
const preMove: PreMoveFixture = JSON.parse(
  readFileSync(new URL("./pre-move-auth-role-permissions.fixture.json", import.meta.url), "utf8"),
);
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

function gitGrep(args: readonly string[]): readonly string[] {
  const result = spawnSync("git", ["grep", "--no-color", ...args], { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git grep failed: ${result.stderr || result.error?.message}`);
  }
  return result.stdout.split("\n").filter(Boolean);
}

function assertAuthorizedPermissionChanges(roles: Readonly<Record<string, readonly string[]>>) {
  expect({
    ...roles,
    "platform-admin": roles["platform-admin"]!.filter(
      (key) =>
        !feedbackPrivacyGrants.some((permission) => permission === key) &&
        !newPlatformGrants.some((permission) => permission === key),
    ),
  }).toEqual({
    ...Object.fromEntries(
      Object.entries(preMove.rolePermissions).map(([role, grants]) => [
        role,
        grants.filter((key) => !platformOnly.has(key)),
      ]),
    ),
    "platform-admin": [
      "payout-review-holds.manage",
      "payouts.manage",
      "payouts.reconcile",
      ...preMove.rolePermissions["platform-admin"]!,
    ],
  });
}

describe("canonical role-to-permission table", () => {
  it("preserves the historical grants except for the authorized changes", () => {
    expect(preMove.source).toEqual({
      commit: "15e1e56fc71665b8aabb699c8f00688233136be8",
      path: "bounded-contexts/auth/support/auth-support/constants.ts",
      blob: "0c4214790c27b9937e91f09e565c5c9f298bd8b1",
      export: "AUTH_ROLE_PERMISSIONS",
    });
    assertAuthorizedPermissionChanges(ROLE_PERMISSIONS);
  });

  it.each(["deleted hold", "owner hold", "unrelated grant", "restored owner catalog", "deleted seller grant"] as const)(
    "rejects an unauthorized historical permission delta: %s",
    (change) => {
      const roles: Record<keyof typeof ROLE_PERMISSIONS, readonly string[]> = { ...ROLE_PERMISSIONS };
      if (change === "deleted hold") {
        roles["platform-admin"] = roles["platform-admin"].filter((key) => key !== "payout-review-holds.manage");
      } else if (change === "owner hold") {
        roles.owner = [...roles.owner, "payout-review-holds.manage"];
      } else if (change === "unrelated grant") {
        roles["platform-admin"] = [...roles["platform-admin"], "unrelated.manage"];
      } else if (change === "restored owner catalog") {
        roles.owner = [...roles.owner, "catalog.manage"];
      } else {
        roles.owner = roles.owner.filter((key) => key !== "orders.view");
      }
      expect(() => assertAuthorizedPermissionChanges(roles)).toThrow();
    },
  );

  it("is the only role-to-permission table and PermissionKey declaration", () => {
    expect(
      // The native membership runners' Rust tests quote the TypeScript declaration to parse it; they declare nothing.
      gitGrep([
        "-E",
        "ROLE_PERMISSIONS = |type PermissionKey =",
        "--",
        "bounded-contexts",
        "contracts",
        ":!*.test.*",
        ":!*.rs",
      ]),
    ).toEqual([
      "contracts/auth-context/index.ts:export type PermissionKey = (typeof PERMISSION_KEYS)[number];",
      "contracts/auth-context/index.ts:export const ROLE_PERMISSIONS = {",
    ]);
  });

  it("declares each permission key once and grants only declared keys", () => {
    expect(new Set(PERMISSION_KEYS).size).toBe(PERMISSION_KEYS.length);
    const declared = new Set<string>(PERMISSION_KEYS);
    expect(
      [...Object.values(ROLE_PERMISSIONS), ...Object.values(PERMISSION_PRESETS)]
        .flat()
        .filter((permission) => !declared.has(permission)),
    ).toEqual([]);
  });

  it("declares the guest checkout cookie name only in this contract", () => {
    expect(
      gitGrep([
        "-F",
        '= "chase_sets_guest_checkout"',
        "--",
        "bounded-contexts/*.ts",
        "contracts/*.ts",
        ":!*.test.*",
        // The privacy policy quotes the declaration as its source.
        ":!bounded-contexts/public-presence/features/policies/domain/privacy-policy-product-truth.ts",
      ]),
    ).toEqual([
      'contracts/auth-context/index.ts:export const AUTH_GUEST_CHECKOUT_COOKIE_NAME = "chase_sets_guest_checkout";',
    ]);
  });
});

describe("role permission grants", () => {
  it.each([...PLATFORM_ONLY_PERMISSIONS, ...newPlatformGrants])(
    "grants %s once to platform-admin and never to another role or preset",
    (key) => {
      for (const [role, grants] of Object.entries(ROLE_PERMISSIONS)) {
        expect(grants.filter((grant) => grant === key)).toEqual(role === "platform-admin" ? [key] : []);
      }
      for (const grants of Object.values(PERMISSION_PRESETS)) {
        expect(grants).not.toContain(key);
      }
    },
  );

  it("declares payout review hold management once and grants it only once to platform-admin, never a preset", () => {
    expect(PERMISSION_KEYS.filter((key) => key === "payout-review-holds.manage")).toEqual([
      "payout-review-holds.manage",
    ]);
    for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      expect(permissions.filter((permission) => permission === "payout-review-holds.manage")).toEqual(
        role === "platform-admin" ? ["payout-review-holds.manage"] : [],
      );
    }
    for (const permissions of Object.values(PERMISSION_PRESETS)) {
      expect(permissions).not.toContain("payout-review-holds.manage");
    }
  });

  it("grants each feedback privacy capability once to platform-admin only, never through presets", () => {
    const feedbackPrivacy = (keys: readonly string[]) =>
      keys.filter((key) => key.startsWith("customer-feedback.privacy."));
    expect(feedbackPrivacy(PERMISSION_KEYS)).toEqual(feedbackPrivacyGrants);
    for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      expect(feedbackPrivacy(permissions)).toEqual(role === "platform-admin" ? feedbackPrivacyGrants : []);
    }
    for (const permissions of Object.values(PERMISSION_PRESETS)) {
      expect(feedbackPrivacy(permissions)).toEqual([]);
    }
  });

  it("grants reported-content operator authority to platform-admin only", () => {
    for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      expect(permissions.filter((permission) => permission === "reported-content.view")).toEqual(
        role === "platform-admin" ? ["reported-content.view"] : [],
      );
    }
    for (const permissions of Object.values(PERMISSION_PRESETS)) {
      expect(permissions).not.toContain("reported-content.view");
    }
  });

  it("grants platform payout reads once to platform-admin and never through a preset", () => {
    for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      expect(permissions.filter((permission) => permission === "payouts.platform.view")).toEqual(
        role === "platform-admin" ? ["payouts.platform.view"] : [],
      );
    }
    for (const permissions of Object.values(PERMISSION_PRESETS)) {
      expect(permissions).not.toContain("payouts.platform.view");
    }
  });

  it("grants commercial agreement management only to platform admins", () => {
    for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      expect(permissions.filter((permission) => permission === "commercial-terms.agreements.manage")).toEqual(
        role === "platform-admin" ? ["commercial-terms.agreements.manage"] : [],
      );
    }
  });

  it("grants return intake only to platform admins", () => {
    for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      expect(permissions.filter((permission) => permission.startsWith("return-intake.")).sort()).toEqual(
        role === "platform-admin" ? ["return-intake.manage", "return-intake.view"] : [],
      );
    }
    for (const permissions of Object.values(PERMISSION_PRESETS)) {
      expect(permissions.filter((permission) => permission.startsWith("return-intake."))).toEqual([]);
    }
  });

  it("grants provider connections only to platform admins", () => {
    for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      expect((permissions as readonly string[]).includes("provider-connections.view")).toBe(role === "platform-admin");
    }
  });

  it("grants platform admins the explicit admin-web surface permissions", () => {
    expect(ROLE_PERMISSIONS["platform-admin"]).toEqual(
      expect.arrayContaining([
        "accounts.manage",
        "accounts.view",
        "catalog.manage",
        "catalog.view",
        "commercial-terms.manage",
        "commercial-terms.view",
        "memberships.manage",
        "memberships.view",
        "postage-policies.manage",
        "postage-policies.view",
        "projection-operations.operate",
        "projection-operations.rebuild",
        "projection-operations.view",
        "platform-feedback.manage",
        "platform-feedback.view",
        "public-presence.manage",
        "public-presence.view",
        "security.manage",
        "support.manage",
        "support.view",
      ]),
    );
  });

  it("grants owner authority for buying and selling workflows by default", () => {
    expect(ROLE_PERMISSIONS.owner).toEqual(
      expect.arrayContaining([
        "inventory.manage",
        "inventory.view",
        "listings.manage",
        "listings.view",
        "offers.manage",
        "offers.view",
        "orders.manage",
        "orders.view",
        "payouts.view",
      ]),
    );
  });

  it("restricts platform-policy.manage to platform-admin (m110 #4291 policy console)", () => {
    expect(ROLE_PERMISSIONS["platform-admin"]).toContain("platform-policy.manage");
    expect(ROLE_PERMISSIONS.owner).not.toContain("platform-policy.manage");
    expect(ROLE_PERMISSIONS.manager).not.toContain("platform-policy.manage");
    expect(ROLE_PERMISSIONS.fulfillment).not.toContain("platform-policy.manage");
    expect(ROLE_PERMISSIONS.viewer).not.toContain("platform-policy.manage");

    expect(ROLE_PERMISSIONS["platform-admin"]).toContain("platform-policy.view");
    expect(ROLE_PERMISSIONS.owner).not.toContain("platform-policy.view");
    expect(ROLE_PERMISSIONS.manager).not.toContain("platform-policy.view");
    expect(ROLE_PERMISSIONS.fulfillment).not.toContain("platform-policy.view");
    expect(ROLE_PERMISSIONS.viewer).not.toContain("platform-policy.view");
  });

  it("grants the legacy operator wallet-mutation authority to no role, keeping it separate from account payout permissions", () => {
    // The legacy operator mutation routes (refund-debit/dispute-hold/dispute-release)
    // still require this dedicated authority. It must never be resolved onto a role
    // until those routes retire in favor of the typed Wallet Adjustment lifecycle, so
    // no owner/manager (or any other role) can post to an arbitrary wallet.
    for (const permissions of Object.values(ROLE_PERMISSIONS)) {
      expect(permissions).not.toContain("wallet-adjustments.operate");
    }
    // Platform admins hold payouts.manage, but that must never carry the
    // authority to post a cash-equivalent ledger entry to an arbitrary wallet.
    expect(ROLE_PERMISSIONS["platform-admin"]).toContain("payouts.manage");
  });

  it("grants the platform Wallet Adjustment authority (ADR 0020) to platform-admin only", () => {
    const walletAdjustmentPermissions = [
      "wallet-adjustments.approve",
      "wallet-adjustments.create",
      "wallet-adjustments.reverse",
      "wallet-adjustments.view",
    ] as const;

    for (const permission of walletAdjustmentPermissions) {
      expect(ROLE_PERMISSIONS["platform-admin"]).toContain(permission);
    }
    for (const [roleKey, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      if (roleKey === "platform-admin") {
        continue;
      }
      for (const permission of walletAdjustmentPermissions) {
        expect(permissions).not.toContain(permission);
      }
    }
    // Owner/manager can request payouts, but the platform Wallet Adjustment
    // authority must never ride along with account-scoped payout authority.
    expect(ROLE_PERMISSIONS.owner).toContain("payouts.request");
    expect(ROLE_PERMISSIONS.manager).toContain("payouts.request");
  });

  it("restricts customer feedback operator capabilities to platform-staff, with export granted separately (#5145)", () => {
    const operatorCapabilities = [
      "platform-feedback.view",
      "platform-feedback.manage",
      "platform-feedback.export",
    ] as const;

    for (const capability of operatorCapabilities) {
      expect(ROLE_PERMISSIONS["platform-admin"]).toContain(capability);
    }
    // Ordinary account roles never enumerate/export/mutate customer feedback --
    // submitting one's own experience feedback is an authenticated-subject
    // authority, not a role capability.
    for (const [roleKey, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      if (roleKey === "platform-admin") {
        continue;
      }
      for (const capability of operatorCapabilities) {
        expect(permissions).not.toContain(capability);
      }
    }
    // Ordinary roles keep their non-feedback grants intact.
    expect(ROLE_PERMISSIONS.owner).toContain("support.manage");
    expect(ROLE_PERMISSIONS.fulfillment).toContain("support.manage");
    expect(ROLE_PERMISSIONS.viewer).toContain("support.view");
  });

  it("separates Listing Evidence Policy review from drafting, validation, and activation", () => {
    const elevated = [
      "listing-evidence-policy.draft",
      "listing-evidence-policy.validate",
      "listing-evidence-policy.activate",
    ] as const;

    expect(ROLE_PERMISSIONS["platform-admin"]).toEqual(
      expect.arrayContaining(["listing-evidence-policy.view", ...elevated]),
    );
    for (const permission of ["listing-evidence-policy.view", ...elevated]) {
      expect(ROLE_PERMISSIONS.owner).not.toContain(permission);
      expect(ROLE_PERMISSIONS.manager).not.toContain(permission);
    }
  });

  it("keeps payout scheduling as an authority permission instead of an account capability", () => {
    expect(ROLE_PERMISSIONS["platform-admin"]).toContain("payouts.manage");
    expect(ROLE_PERMISSIONS["platform-admin"]).toContain("payouts.reconcile");
    expect(ROLE_PERMISSIONS.owner).toContain("payouts.request");
    expect(ROLE_PERMISSIONS.owner).toContain("payouts.setup");
    expect(ROLE_PERMISSIONS.viewer).toContain("payouts.view");
    expect(ROLE_PERMISSIONS.viewer).not.toContain("payouts.manage");
    expect(ROLE_PERMISSIONS.viewer).not.toContain("payouts.reconcile");
    expect(ROLE_PERMISSIONS.viewer).not.toContain("payouts.request");
    expect(ROLE_PERMISSIONS.viewer).not.toContain("payouts.setup");
  });

  it("grants account-scoped Channel Connection authority without granting platform-admin", () => {
    expect(ROLE_PERMISSIONS.owner).toEqual(expect.arrayContaining(["channels.view", "channels.manage"]));
    expect(ROLE_PERMISSIONS.manager).toEqual(expect.arrayContaining(["channels.view", "channels.manage"]));
    expect(ROLE_PERMISSIONS.fulfillment).toContain("channels.view");
    expect(ROLE_PERMISSIONS.viewer).toContain("channels.view");
    expect(ROLE_PERMISSIONS.fulfillment).not.toContain("channels.manage");
    expect(ROLE_PERMISSIONS.viewer).not.toContain("channels.manage");
    expect(ROLE_PERMISSIONS["platform-admin"]).not.toContain("channels.view");
    expect(ROLE_PERMISSIONS["platform-admin"]).not.toContain("channels.manage");
  });
});

describe("pricing preset contract", () => {
  const expected: Record<string, readonly string[]> = {
    owner: ["pricing.manage", "pricing.view"],
    manager: ["pricing.manage", "pricing.view"],
    fulfillment: ["pricing.view"],
    viewer: ["pricing.view"],
    "platform-admin": [],
  };
  it("grants pricing permissions to the intended account roles", () => {
    for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
      const pricing = permissions.filter((key) => key.startsWith("pricing.")).sort();
      expect(pricing).toEqual(expected[role as keyof typeof expected]);
      for (const key of ["pricing.view", "pricing.manage"]) {
        expect(new Set<string>(permissions).has(key), role + ":" + key).toBe(expected[role]!.includes(key));
      }
    }
  });
});
