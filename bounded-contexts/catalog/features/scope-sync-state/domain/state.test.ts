import { describe, expect, it } from "vitest";
import {
  catalogScopeSyncUnitIsFastForwardable,
  computeCatalogSyncScopeKey,
  deriveCatalogScopeSyncUnitState,
  type CatalogScopeSyncUnitObservedStatus,
} from "./state";

describe("deriveCatalogScopeSyncUnitState", () => {
  it("maps a normal success path to settled", () => {
    const path: readonly CatalogScopeSyncUnitObservedStatus[] = ["queued", "running", "completed"];
    const states = path.map(deriveCatalogScopeSyncUnitState);

    expect(states).toEqual(["pending", "running", "settled"]);
  });

  it("maps a failed provider to failed, independent of siblings", () => {
    expect(deriveCatalogScopeSyncUnitState("failed")).toBe("failed");
    expect(deriveCatalogScopeSyncUnitState("cancelled")).toBe("failed");
    expect(deriveCatalogScopeSyncUnitState("enqueue-failed")).toBe("failed");
  });

  it("recovers a failed provider through retry without needing to know about other units", () => {
    const path: readonly CatalogScopeSyncUnitObservedStatus[] = ["failed", "queued", "retried", "completed"];
    const states = path.map(deriveCatalogScopeSyncUnitState);

    expect(states).toEqual(["failed", "pending", "running", "settled"]);
  });

  it("maps a fast-forwarded reuse of a prior settled job to settled", () => {
    expect(deriveCatalogScopeSyncUnitState("reused-settled-job")).toBe("settled");
  });

  it("maps a stale claim to stale, distinct from failed", () => {
    expect(deriveCatalogScopeSyncUnitState("stale")).toBe("stale");
  });

  it("marks a finished provider attempt with failed outcomes as failed, not running", () => {
    const path: readonly CatalogScopeSyncUnitObservedStatus[] = [
      "queued",
      "running",
      "partial",
      "retried",
      "completed",
    ];
    expect(path.map(deriveCatalogScopeSyncUnitState)).toEqual(["pending", "running", "failed", "running", "settled"]);
  });
});

describe("catalogScopeSyncUnitIsFastForwardable", () => {
  const childScope = { provider: "tcgdex", setId: "sv4-5" };

  it("is fast-forwardable only when settled and the child execution scope is unchanged", () => {
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: childScope,
        currentChildExecutionScope: { ...childScope },
      }),
    ).toBe(true);
  });

  it("is not fast-forwardable when not settled", () => {
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "pending",
        storedChildExecutionScope: childScope,
        currentChildExecutionScope: childScope,
      }),
    ).toBe(false);
  });

  it("is not fast-forwardable when the child execution scope has drifted (e.g. a mapping changed)", () => {
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: childScope,
        currentChildExecutionScope: { ...childScope, setId: "sv4-6" },
      }),
    ).toBe(false);
  });

  it("is not fast-forwardable when the profile content digest changed", () => {
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: { ...childScope, profileContentDigest: "before" },
        currentChildExecutionScope: { ...childScope, profileContentDigest: "after" },
        legacyRowFastForwards: true,
      }),
    ).toBe(false);
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: { ...childScope, profileContentDigest: "same" },
        currentChildExecutionScope: { ...childScope, profileContentDigest: "same" },
      }),
    ).toBe(true);
  });

  it("re-imports a row recorded before the digest unless the legacy row may fast-forward", () => {
    const current = { ...childScope, profileContentDigest: "current" };
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: childScope,
        currentChildExecutionScope: current,
      }),
    ).toBe(false);
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: childScope,
        currentChildExecutionScope: current,
        legacyRowFastForwards: true,
      }),
    ).toBe(true);
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: childScope,
        currentChildExecutionScope: { ...current, setId: "sv4-6" },
        legacyRowFastForwards: true,
      }),
    ).toBe(false);
  });

  it("does not treat a digest missing from the current plan as a match for a recorded one", () => {
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: { ...childScope, profileContentDigest: "recorded" },
        currentChildExecutionScope: childScope,
        legacyRowFastForwards: true,
      }),
    ).toBe(false);
  });

  it("is not fast-forwardable when either scope is unknown", () => {
    expect(
      catalogScopeSyncUnitIsFastForwardable({
        state: "settled",
        storedChildExecutionScope: null,
        currentChildExecutionScope: childScope,
      }),
    ).toBe(false);
  });
});

describe("computeCatalogSyncScopeKey", () => {
  it("is stable for the same descriptor", () => {
    const descriptor = {
      productDomain: "trading-card",
      productForm: "single-card",
      languageCode: "en",
      referenceKind: "expansion",
      scopeRecordId: "scope_paldean_fates",
    };

    expect(computeCatalogSyncScopeKey(descriptor)).toBe(computeCatalogSyncScopeKey({ ...descriptor }));
  });

  it("is whitespace-insensitive on the scope record id", () => {
    const descriptor = {
      productDomain: "trading-card",
      productForm: "single-card",
      languageCode: "en",
      referenceKind: "expansion",
      scopeRecordId: "scope_paldean_fates",
    };

    expect(computeCatalogSyncScopeKey(descriptor)).toBe(
      computeCatalogSyncScopeKey({ ...descriptor, scopeRecordId: "  scope_paldean_fates  " }),
    );
  });

  it("keeps distinct scope records on distinct keys even when case differs", () => {
    const lower = computeCatalogSyncScopeKey({
      productDomain: "trading-card",
      productForm: "single-card",
      languageCode: "en",
      referenceKind: "set",
      scopeRecordId: "scope_paldean_fates",
    });
    const upper = computeCatalogSyncScopeKey({
      productDomain: "trading-card",
      productForm: "single-card",
      languageCode: "en",
      referenceKind: "set",
      scopeRecordId: "SCOPE_PALDEAN_FATES",
    });

    expect(lower).not.toBe(upper);
  });

  it("differs when the scope record changes", () => {
    const first = computeCatalogSyncScopeKey({
      productDomain: "trading-card",
      productForm: "single-card",
      languageCode: "en",
      referenceKind: "expansion",
      scopeRecordId: "scope_paldean_fates",
    });
    const second = computeCatalogSyncScopeKey({
      productDomain: "trading-card",
      productForm: "single-card",
      languageCode: "en",
      referenceKind: "expansion",
      scopeRecordId: "scope_obsidian_flames",
    });

    expect(first).not.toBe(second);
  });
});
