import * as commercialTerms from "@chase-sets/commercial-terms/server";
import { createIdentityCommercialTermsAccountSource } from "@chase-sets/commercial-terms/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformApiHost } from "../src/app";
import { getPlatformApiContextsForRuntimeProfile } from "../src/config";

describe("Checkout Commercial Terms host dependency", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses to construct Checkout without the Commercial Terms pool", () => {
    const query = vi.fn(async () => ({ rows: [] }));

    expect(() =>
      createPlatformApiHost({
        runtimeProfile: "public",
        pools: { checkout: { query } as never },
      }),
    ).toThrow("Checkout requires a Commercial Terms resolver backed by the Commercial Terms database.");
    expect(query).not.toHaveBeenCalled();
  });

  it("reads the current mounted Identity account capability through the Commercial Terms source", async () => {
    const query = vi.fn(async () => {
      throw new Error("Unexpected database access.");
    });
    const createResolver = vi.spyOn(commercialTerms, "createCommercialTermsHostResolver");
    const runtime = createPlatformApiHost({
      runtimeProfile: "landing",
      pools: Object.fromEntries(
        getPlatformApiContextsForRuntimeProfile("landing").map((name) => [name, { query, connect: query }]),
      ),
      hostPorts: {
        capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
      },
    });
    const getIdentityAccounts = createResolver.mock.calls[0]?.[2];
    if (!getIdentityAccounts) throw new Error("Commercial Terms did not receive an Identity account reader.");
    const source = createIdentityCommercialTermsAccountSource(getIdentityAccounts);

    const accountId = "acc_01ARYZ6S41TSV4RRFFQ69G5FAV";
    const getAccountState = vi.fn(async () => ({ id: accountId, accountType: "business", status: "active" }));
    const accounts = { getAccountState };
    const readMountedIdentity = vi
      .fn<() => unknown>()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({ accounts })
      .mockReturnValueOnce({ accounts: { getAccountState: "invalid" } });
    Object.defineProperty(runtime.services, "identity", { get: readMountedIdentity });

    await expect(source.getAccount(accountId)).resolves.toBeNull();
    await expect(source.getAccount(accountId)).resolves.toEqual({
      account_id: accountId,
      account_type: "business",
      status: "active",
      founders_window_started_at: null,
      founders_window_ends_at: null,
    });
    await expect(source.getAccount(accountId)).resolves.toBeNull();
    expect(readMountedIdentity).toHaveBeenCalledTimes(3);
    expect(getAccountState).toHaveBeenCalledExactlyOnceWith(accountId);
    expect(getAccountState.mock.contexts).toEqual([accounts]);
    expect(query).not.toHaveBeenCalled();
  });
});
