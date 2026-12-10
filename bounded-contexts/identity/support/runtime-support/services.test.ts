import { describe, expect, it } from "vitest";
import { readIdentityAccounts, readIdentityOperatorMemberships } from "./services";

describe("readIdentityAccounts", () => {
  it("returns the mounted account reader unchanged", () => {
    const accounts = { getAccountState: async (_accountId: string) => null };

    expect(readIdentityAccounts({ accounts })).toBe(accounts);
  });

  it.each([
    { kind: "absent services", services: undefined },
    { kind: "null services", services: null },
    { kind: "non-object services", services: "invalid" },
    { kind: "missing accounts", services: {} },
    { kind: "null accounts", services: { accounts: null } },
    { kind: "non-object accounts", services: { accounts: "invalid" } },
    { kind: "missing reader", services: { accounts: {} } },
    { kind: "non-callable reader", services: { accounts: { getAccountState: "invalid" } } },
  ])("returns undefined for $kind", ({ services }) => {
    expect(readIdentityAccounts(services)).toBeUndefined();
  });
});

describe("readIdentityOperatorMemberships", () => {
  it("returns the mounted Membership reader with its original receiver", async () => {
    const memberships = {
      state: null,
      async getMembershipState(membershipId: string) {
        expect(this).toBe(memberships);
        expect(membershipId).toBe("mbr_operator");
        return this.state;
      },
    };

    const reader = readIdentityOperatorMemberships({ memberships });
    expect(reader).toBe(memberships);
    await expect(reader.getMembershipState("mbr_operator")).resolves.toBeNull();
  });

  it.each([
    { kind: "absent services", services: undefined },
    { kind: "null services", services: null },
    { kind: "non-object services", services: "invalid" },
    { kind: "missing memberships", services: {} },
    { kind: "null memberships", services: { memberships: null } },
    { kind: "non-object memberships", services: { memberships: "invalid" } },
    { kind: "missing reader", services: { memberships: {} } },
    { kind: "non-callable reader", services: { memberships: { getMembershipState: "invalid" } } },
  ])("throws the host composition error for $kind", ({ services }) => {
    expect(() => readIdentityOperatorMemberships(services)).toThrow(
      new Error("Identity services are not composed on this host."),
    );
  });
});
