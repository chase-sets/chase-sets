import { describe, expect, it } from "vitest";
import type { RoleKey } from "../../../support/runtime-support/common";
import { decideMembership, evolveMembership, initialMembershipState } from "./domain";

describe("membership domain", () => {
  it("grants and revokes a membership", () => {
    const granted = decideMembership(initialMembershipState, {
      type: "GrantMembership",
      membershipId: "mbr_test" as never,
      userId: "usr_test" as never,
      accountId: "acc_test" as never,
      roleKey: "manager",
      assignmentAuthority: { type: "system" },
    });
    const grantedState = granted.reduce(evolveMembership, initialMembershipState);
    const revoked = decideMembership(grantedState, {
      type: "RevokeMembership",
      assignmentAuthority: { type: "system" },
    });
    const revokedState = revoked.reduce(evolveMembership, grantedState);

    expect(grantedState.roleKey).toBe("manager");
    expect(revokedState.status).toBe("revoked");
  });

  it("rejects platform-admin grants without platform bootstrap authority", () => {
    expect(() =>
      decideMembership(initialMembershipState, {
        type: "GrantMembership",
        membershipId: "mbr_test" as never,
        userId: "usr_test" as never,
        accountId: "acc_test" as never,
        roleKey: "platform-admin",
        assignmentAuthority: { type: "actor", roleKey: "owner" },
      }),
    ).toThrow("Platform-admin can only be assigned by platform bootstrap.");

    expect(() =>
      decideMembership(initialMembershipState, {
        type: "GrantMembership",
        membershipId: "mbr_test" as never,
        userId: "usr_test" as never,
        accountId: "acc_test" as never,
        roleKey: "platform-admin",
        assignmentAuthority: { type: "system" },
      }),
    ).toThrow("Platform-admin can only be assigned by platform bootstrap.");
  });

  it("allows explicit platform bootstrap to grant platform-admin", () => {
    const granted = decideMembership(initialMembershipState, {
      type: "GrantMembership",
      membershipId: "mbr_test" as never,
      userId: "usr_test" as never,
      accountId: "acc_test" as never,
      roleKey: "platform-admin",
      assignmentAuthority: { type: "platform-bootstrap" },
    });

    expect(granted[0]).toMatchObject({
      type: "identity.membership.granted",
      data: { roleKey: "platform-admin" },
    });
  });

  it("rejects role changes above the actor role", () => {
    const granted = decideMembership(initialMembershipState, {
      type: "GrantMembership",
      membershipId: "mbr_test" as never,
      userId: "usr_test" as never,
      accountId: "acc_test" as never,
      roleKey: "viewer",
      assignmentAuthority: { type: "system" },
    });
    const grantedState = granted.reduce(evolveMembership, initialMembershipState);

    expect(() =>
      decideMembership(grantedState, {
        type: "ChangeMembershipRole",
        roleKey: "owner",
        assignmentAuthority: { type: "actor", roleKey: "manager" },
      }),
    ).toThrow("Cannot assign a role above the actor's role.");
  });

  describe("acting on someone with a higher role", () => {
    const member = (roleKey: RoleKey, status: "active" | "revoked" = "active") => ({
      ...initialMembershipState,
      id: "mbr_test" as never,
      roleKey,
      status,
    });
    const commands = (roleKey: RoleKey) =>
      [
        [
          "active",
          { type: "ChangeMembershipRole", roleKey: "viewer", assignmentAuthority: { type: "actor", roleKey } },
        ],
        ["active", { type: "RevokeMembership", assignmentAuthority: { type: "actor", roleKey } }],
        ["revoked", { type: "ReinstateMembership", assignmentAuthority: { type: "actor", roleKey } }],
      ] as const;

    it.each(commands("manager"))("refuses a manager when an owner is %s", (status, command) => {
      expect(() => decideMembership(member("owner", status), command)).toThrow(
        "Cannot manage a member whose role is above the actor's role.",
      );
    });

    it.each(commands("owner"))("refuses an owner when a platform admin is %s", (status, command) => {
      expect(() => decideMembership(member("platform-admin", status), command)).toThrow(
        "Cannot manage a member whose role is above the actor's role.",
      );
    });

    it.each(commands("manager"))("allows a manager when another manager is %s", (status, command) => {
      expect(decideMembership(member("manager", status), command)).toHaveLength(1);
    });

    it.each(commands("owner"))("allows an owner when another owner is %s", (status, command) => {
      expect(decideMembership(member("owner", status), command)).toHaveLength(1);
    });
  });
});
