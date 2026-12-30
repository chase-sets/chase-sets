import { actsAsPlatformAdmin } from "@chase-sets/auth-context";
import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import { submitAccountManagement } from "../../account-management/api/route-support";
import type { AccountManagementServices } from "../../account-management/api/runtime";
import { parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import { conflictResponse } from "@chase-sets/http/responses";
import type { IdentityApiEnv } from "../../../api";
import {
  canAssignRole,
  canManageRole,
  formatGrantableRoleKeys,
  parseGrantableRoleKey,
  parseRoleKey,
  type GrantableRoleKey,
  type RoleAssignmentAuthority,
  type RoleKey,
} from "../../../support/runtime-support/common";
import { membershipForReader, membershipReader } from "./reader";
import type { MembershipServices } from "./runtime";

type MembershipAccountReader = Readonly<{
  getAccountState: (accountId: string) => Promise<Readonly<{ status: string }> | null>;
}>;

function canManageMembership(
  actor: IdentityApiEnv["Variables"]["actor"],
  membership: Readonly<{ user_id: string; account_id: string }>,
) {
  return !actor || actsAsPlatformAdmin(actor) || actor.accountId === membership.account_id;
}

/** Changing, removing or restoring a member also needs a role at least as high as theirs. */
function canChangeMember(
  actor: IdentityApiEnv["Variables"]["actor"],
  membership: Readonly<{ user_id: string; account_id: string; role_key: string }>,
) {
  if (!canManageMembership(actor, membership)) return false;
  if (!actor) return true;
  const actorRole = parseRoleKey(actor.roleKey);
  const memberRole = parseRoleKey(membership.role_key);
  return actorRole !== null && memberRole !== null && canManageRole(actorRole, memberRole);
}

function forbidden() {
  return {
    error: {
      code: "authorization_forbidden",
      message: t("identity.features.memberships.api.route.forbidden"),
    },
  };
}

function invalidRoleKey() {
  return {
    error: {
      code: "validation_failed",
      message: t("identity.features.memberships.api.route.role.key.invalid", {
        validRoleKeys: formatGrantableRoleKeys(),
      }),
    },
  };
}

function actorRoleKey(actor: IdentityApiEnv["Variables"]["actor"]): RoleKey | null {
  return actor ? parseRoleKey(actor.roleKey) : null;
}

function assignmentAuthority(actor: IdentityApiEnv["Variables"]["actor"]): RoleAssignmentAuthority {
  const roleKey = actorRoleKey(actor);
  return roleKey ? { type: "actor", roleKey } : { type: "system" };
}

function canAssignRequestedRole(actor: IdentityApiEnv["Variables"]["actor"], roleKey: GrantableRoleKey) {
  const roleKeyForActor = actorRoleKey(actor);
  return !actor || (roleKeyForActor ? canAssignRole(roleKeyForActor, roleKey) : false);
}

function removesActiveOwner(
  membership: Readonly<{ role_key: string; status: string }>,
  requestedRoleKey?: GrantableRoleKey,
) {
  return membership.status === "active" && membership.role_key === "owner" && requestedRoleKey !== "owner";
}

async function wouldRemoveLastOwner(
  services: MembershipServices,
  accounts: MembershipAccountReader,
  membership: Readonly<{ account_id: string; role_key: string; status: string }>,
  requestedRoleKey?: GrantableRoleKey,
) {
  if (!removesActiveOwner(membership, requestedRoleKey)) {
    return false;
  }

  const account = await accounts.getAccountState(membership.account_id);
  if (account?.status === "closed") {
    return false;
  }

  return (await services.countActiveOwnersForAccount(membership.account_id)) <= 1;
}

function lastOwnerConflict() {
  return conflictResponse(t("identity.features.memberships.api.route.last.owner"));
}

export function membershipRoutes(
  services: MembershipServices,
  accounts: MembershipAccountReader,
  accountManagement?: AccountManagementServices,
) {
  const app = new Hono<IdentityApiEnv>();

  app.post("/", async (c) => {
    const body = await c.req.json();
    const membershipId = parseTypedIdBoundary(body.membershipId, "mbr", "membershipId");
    const userId = parseTypedIdBoundary(body.userId, "usr", "userId");
    const accountId = parseTypedIdBoundary(body.accountId, "acc", "accountId");
    if (
      !canManageMembership(c.var.actor, {
        user_id: userId,
        account_id: accountId,
      })
    ) {
      return c.json(forbidden(), 403);
    }
    const roleKey = parseGrantableRoleKey(body.roleKey);
    if (!roleKey) {
      return c.json(invalidRoleKey(), 400);
    }
    if (!canAssignRequestedRole(c.var.actor, roleKey)) {
      return c.json(forbidden(), 403);
    }
    const result = await services.commandHandler({
      streamId: `identity.membership-${membershipId}`,
      command: {
        type: "GrantMembership",
        membershipId,
        userId,
        accountId,
        roleKey,
        assignmentAuthority: assignmentAuthority(c.var.actor),
      },
      context: c.get("context"),
    });
    return c.json({ id: membershipId, version: result.version, status: result.state.status }, 201);
  });

  app.put("/:id/role", async (c) => {
    const membershipId = parseTypedIdBoundary(c.req.param("id"), "mbr", "membershipId");
    if (c.req.header("Idempotency-Key") !== undefined) {
      const attempted = await submitAccountManagement(
        c,
        accountManagement,
        "change-role",
        membershipId,
        await c.req.json(),
      );
      if (attempted) return attempted;
    }
    const membership = await services.getMembership(membershipId);
    if (!membership) {
      return c.json(
        { error: { code: "not_found", message: t("identity.features.memberships.api.route.membership.not.found") } },
        404,
      );
    }
    if (!canChangeMember(c.var.actor, membership)) {
      return c.json(forbidden(), 403);
    }
    const body = await c.req.json();
    const roleKey = parseGrantableRoleKey(body.roleKey);
    if (!roleKey) {
      return c.json(invalidRoleKey(), 400);
    }
    if (!canAssignRequestedRole(c.var.actor, roleKey)) {
      return c.json(forbidden(), 403);
    }
    if (await wouldRemoveLastOwner(services, accounts, membership, roleKey)) {
      return c.json(lastOwnerConflict(), 409);
    }
    const result = await services.commandHandler({
      streamId: `identity.membership-${membershipId}`,
      command: { type: "ChangeMembershipRole", roleKey, assignmentAuthority: assignmentAuthority(c.var.actor) },
      context: c.get("context"),
    });
    return c.json({ id: membershipId, version: result.version, status: result.state.status });
  });

  app.post("/:id/revoke", async (c) => {
    const membershipId = parseTypedIdBoundary(c.req.param("id"), "mbr", "membershipId");
    const attempted = await submitAccountManagement(c, accountManagement, "revoke", membershipId, {});
    if (attempted) return attempted;
    const membership = await services.getMembership(membershipId);
    if (!membership) {
      return c.json(
        { error: { code: "not_found", message: t("identity.features.memberships.api.route.membership.not.found") } },
        404,
      );
    }
    if (!canChangeMember(c.var.actor, membership)) {
      return c.json(forbidden(), 403);
    }
    if (await wouldRemoveLastOwner(services, accounts, membership)) {
      return c.json(lastOwnerConflict(), 409);
    }
    const result = await services.commandHandler({
      streamId: `identity.membership-${membershipId}`,
      command: { type: "RevokeMembership", assignmentAuthority: assignmentAuthority(c.var.actor) },
      context: c.get("context"),
    });
    return c.json({ id: membershipId, version: result.version, status: result.state.status });
  });

  app.post("/:id/reinstate", async (c) => {
    const membershipId = parseTypedIdBoundary(c.req.param("id"), "mbr", "membershipId");
    const attempted = await submitAccountManagement(c, accountManagement, "reinstate", membershipId, {});
    if (attempted) return attempted;
    const membership = await services.getMembership(membershipId);
    if (!membership) {
      return c.json(
        { error: { code: "not_found", message: t("identity.features.memberships.api.route.membership.not.found") } },
        404,
      );
    }
    if (!canChangeMember(c.var.actor, membership)) {
      return c.json(forbidden(), 403);
    }
    const result = await services.commandHandler({
      streamId: `identity.membership-${membershipId}`,
      command: { type: "ReinstateMembership", assignmentAuthority: assignmentAuthority(c.var.actor) },
      context: c.get("context"),
    });
    return c.json({ id: membershipId, version: result.version, status: result.state.status });
  });

  app.get("/", async (c) => {
    const actor = c.var.actor;
    if (!actor) return c.json(forbidden(), 403);
    const { search, status, limit, offset, accountId } = c.req.query();
    // Anyone but a platform admin lists exactly their account's memberships; search and the account filter are staff's.
    const result = await services.listMemberships({
      ...(actsAsPlatformAdmin(actor)
        ? { search, accountId: accountId?.trim() || undefined }
        : { accountId: actor.accountId }),
      status,
      limit: Number(limit) || undefined,
      offset: Number(offset) || undefined,
      reader: membershipReader(actor),
    });
    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
      withheld: result.withheld,
    });
  });

  app.get("/:id", async (c) => {
    const membership = await services.getMembership(c.req.param("id"));
    if (!membership) {
      return c.json(
        { error: { code: "not_found", message: t("identity.features.memberships.api.route.membership.not.found") } },
        404,
      );
    }
    const actor = c.var.actor;
    const seen =
      actor && canManageMembership(actor, membership) ? membershipForReader(membershipReader(actor), membership) : null;
    return seen ? c.json(seen) : c.json(forbidden(), 403);
  });

  return app;
}
