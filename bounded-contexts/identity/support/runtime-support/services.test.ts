import { describe, expect, it } from "vitest";
import { readIdentityAccounts } from "./services";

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
