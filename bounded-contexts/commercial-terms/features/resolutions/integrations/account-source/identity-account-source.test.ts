import { describe, expect, it, vi } from "vitest";
import { createIdentityCommercialTermsAccountSource } from "./identity-account-source";

const account = {
  id: "acc_01ARYZ6S41TSV4RRFFQ69G5FAV",
  accountType: "business",
  status: "suspended",
} as const;
const startedAt = "2026-11-29T00:00:00.000Z";
const endsAt = "2027-01-28T00:00:00.000Z";

describe("Commercial Terms Identity account source", () => {
  it("looks up the Identity reader at read time, including when it is unavailable", async () => {
    const getAccountState = vi.fn(async (_accountId: string) => account);
    let accounts: { getAccountState: typeof getAccountState } | undefined;
    const getIdentityAccounts = vi.fn(() => accounts);
    const source = createIdentityCommercialTermsAccountSource(getIdentityAccounts);

    expect(getIdentityAccounts).not.toHaveBeenCalled();
    await expect(source.getAccount(account.id)).resolves.toBeNull();

    accounts = { getAccountState };
    await expect(source.getAccount(account.id)).resolves.toMatchObject({ account_id: account.id });
    expect(getAccountState).toHaveBeenCalledExactlyOnceWith(account.id);

    accounts = undefined;
    await expect(source.getAccount(account.id)).resolves.toBeNull();
  });

  it.each([
    { reason: "account absent", state: null },
    { reason: "id absent", state: { ...account, id: null } },
    { reason: "type absent", state: { ...account, accountType: null } },
  ])("returns null when $reason", async ({ state }) => {
    const source = createIdentityCommercialTermsAccountSource(() => ({ getAccountState: async () => state }));

    await expect(source.getAccount(account.id)).resolves.toBeNull();
  });

  it.each([
    { foundersWindow: null, expectedStart: null, expectedEnd: null },
    { foundersWindow: { startedAt, endsAt }, expectedStart: startedAt, expectedEnd: endsAt },
    { foundersWindow: { startedAt, endsAt: null }, expectedStart: startedAt, expectedEnd: null },
    { foundersWindow: { startedAt: null, endsAt }, expectedStart: null, expectedEnd: endsAt },
  ])("maps the account with Founders dates $expectedStart and $expectedEnd", async (testCase) => {
    const source = createIdentityCommercialTermsAccountSource(() => ({
      getAccountState: async () => ({ ...account, foundersWindow: testCase.foundersWindow }),
    }));

    await expect(source.getAccount("acc_01ARYZ6S41TSV4RRFFQ69G5FAW")).resolves.toStrictEqual({
      account_id: account.id,
      account_type: "business",
      status: "suspended",
      founders_window_started_at: testCase.expectedStart,
      founders_window_ends_at: testCase.expectedEnd,
    });
  });

  it("propagates Identity read errors unchanged", async () => {
    const error = new Error("Identity read failed");
    const source = createIdentityCommercialTermsAccountSource(() => ({
      getAccountState: async () => {
        throw error;
      },
    }));

    await expect(source.getAccount(account.id)).rejects.toBe(error);
  });
});
