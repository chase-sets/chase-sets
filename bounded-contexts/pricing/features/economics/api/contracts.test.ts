import { describe, expect, it } from "vitest";
import {
  parseAuthenticatedClearAllEconomicsOverridesRequest,
  parseAuthenticatedClearEconomicsOverrideRequest,
  parseAuthenticatedSetEconomicsOverrideRequest,
} from "./contracts";

describe("authenticated Economics override requests", () => {
  it("retains the scope discriminant when a valid Channel ID matches the native literal", () => {
    const common = {
      currency: "usd",
      expectedVersion: 0,
      factName: "turnaroundDays",
      value: 14,
      setAt: "2026-09-07T06:01:00Z",
    } as const;
    const native = parseAuthenticatedSetEconomicsOverrideRequest(
      { ...common, scope: { kind: "native-marketplace" } },
      "synthetic-owner-account",
    );
    const channel = parseAuthenticatedSetEconomicsOverrideRequest(
      { ...common, scope: { kind: "channel-connection", connectionId: "native-marketplace" } },
      "synthetic-owner-account",
    );

    expect(native.key.scopeKey).toBe("native-marketplace");
    expect(channel.key.scopeKey).toBe("channel-connection:native-marketplace");
    expect(channel.key).not.toEqual(native.key);
  });

  it("refuses an override dated on a day that does not exist", () => {
    const subject = { scope: { kind: "native-marketplace" }, currency: "usd", expectedVersion: 0 };
    const at = "2026-02-30T06:01:00Z";
    expect(() =>
      parseAuthenticatedSetEconomicsOverrideRequest(
        { ...subject, factName: "turnaroundDays", value: 14, setAt: at },
        "synthetic-owner-account",
      ),
    ).toThrow("setAt must be a valid instant.");
    expect(() =>
      parseAuthenticatedClearEconomicsOverrideRequest(
        { ...subject, factName: "turnaroundDays", clearedAt: at },
        "synthetic-owner-account",
      ),
    ).toThrow("clearedAt must be a valid instant.");
    expect(() =>
      parseAuthenticatedClearAllEconomicsOverridesRequest({ ...subject, clearedAt: at }, "synthetic-owner-account"),
    ).toThrow("clearedAt must be a valid instant.");
  });

  it("injects account identity and closes set, clear, and clear-all shapes", () => {
    const subject = {
      scope: { kind: "channel-connection", connectionId: "synthetic-connection-1" },
      currency: "usd",
      expectedVersion: 2,
    };
    expect(
      parseAuthenticatedSetEconomicsOverrideRequest(
        { ...subject, factName: "turnaroundDays", value: 14, setAt: "2026-09-07T06:01:00Z" },
        "synthetic-owner-account",
      ),
    ).toMatchObject({
      key: {
        accountId: "synthetic-owner-account",
        scopeKey: `channel-connection:${subject.scope.connectionId}`,
        currency: "usd",
      },
      command: { type: "SetEconomicsFactOverride", expectedVersion: 2, factName: "turnaroundDays", value: 14 },
    });
    expect(
      parseAuthenticatedClearEconomicsOverrideRequest(
        { ...subject, factName: "turnaroundDays", clearedAt: "2026-09-07T06:02:00Z" },
        "synthetic-owner-account",
      ).command.type,
    ).toBe("ClearEconomicsFactOverride");
    expect(
      parseAuthenticatedClearAllEconomicsOverridesRequest(
        { ...subject, clearedAt: "2026-09-07T06:03:00Z" },
        "synthetic-owner-account",
      ).command.type,
    ).toBe("ClearAllEconomicsFactOverrides");
  });

  it.each([
    {
      accountId: "synthetic-forged",
      scope: { kind: "channel-connection", connectionId: "synthetic-connection-1" },
      currency: "usd",
      expectedVersion: 0,
      factName: "turnaroundDays",
      value: 1,
      setAt: "2026-09-07T06:01:00Z",
    },
    {
      providerKey: "synthetic-forged",
      scope: { kind: "channel-connection", connectionId: "synthetic-connection-1" },
      currency: "usd",
      expectedVersion: 0,
      factName: "turnaroundDays",
      value: 1,
      setAt: "2026-09-07T06:01:00Z",
    },
    {
      scope: { kind: "channel-connection", connectionId: "synthetic-connection-1", providerKey: "synthetic-forged" },
      currency: "usd",
      expectedVersion: 0,
      factName: "turnaroundDays",
      value: 1,
      setAt: "2026-09-07T06:01:00Z",
    },
    {
      scope: { kind: "channel-connection", connectionId: "synthetic-connection-1" },
      currency: "usd",
      expectedVersion: 0,
      factName: "turnaroundDayz",
      value: 1,
      setAt: "2026-09-07T06:01:00Z",
    },
  ])("rejects forged identity coordinates and near-miss fact names %#", (candidate) => {
    expect(() => parseAuthenticatedSetEconomicsOverrideRequest(candidate, "synthetic-owner-account")).toThrow();
  });
});
