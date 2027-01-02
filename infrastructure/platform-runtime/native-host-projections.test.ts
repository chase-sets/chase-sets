import { describe, expect, it } from "vitest";
import {
  discoveryNativeHostRequired,
  isNativeHostProjectionGroup,
  nativeHostProjectionGroups,
  withoutNativeHostProjections,
} from "./native-host-projections";

describe("native Discovery host projection ownership", () => {
  it.each([
    ["public", true],
    ["proof", true],
    [null, true],
    [undefined, true],
    ["landing", false],
  ] as const)("requires the host in every environment with the %s profile: %s", (profile, required) => {
    expect(discoveryNativeHostRequired(profile)).toBe(required);
  });

  it("owns exactly the Discovery category and search groups", () => {
    expect(nativeHostProjectionGroups).toEqual([
      { targetContextName: "discovery", projectionName: "discovery-category-projection" },
      { targetContextName: "discovery", projectionName: "discovery-search-item-projection" },
    ]);
    expect(
      isNativeHostProjectionGroup({
        targetContextName: "discovery",
        projectionName: "discovery-item-detail-projection",
      }),
    ).toBe(false);
    expect(
      isNativeHostProjectionGroup({ targetContextName: "catalog", projectionName: "discovery-category-projection" }),
    ).toBe(false);
  });

  it("drops the host's groups, subscriptions and handler sets and keeps everything else", () => {
    const runtime = {
      services: { kept: true },
      projectionGroups: [
        { targetContextName: "discovery", projectionName: "discovery-category-projection" },
        { targetContextName: "discovery", projectionName: "discovery-item-detail-projection" },
        { targetContextName: "catalog", projectionName: "catalog-item-projection" },
      ],
      subscriptionRunners: [
        { targetContextName: "discovery", projectionName: "discovery-search-item-projection", checkpointKey: "search" },
        { targetContextName: "discovery", projectionName: "discovery-item-detail-projection", checkpointKey: "detail" },
      ],
      mountedContexts: [
        {
          contextName: "discovery",
          projectionHandlerSets: [
            { projectionName: "discovery-category-projection" },
            { projectionName: "discovery-search-item-projection" },
            { projectionName: "discovery-market-projection" },
          ],
        },
        { contextName: "catalog", projectionHandlerSets: [{ projectionName: "discovery-category-projection" }] },
      ],
    };

    expect(withoutNativeHostProjections(runtime)).toEqual({
      services: { kept: true },
      projectionGroups: [
        { targetContextName: "discovery", projectionName: "discovery-item-detail-projection" },
        { targetContextName: "catalog", projectionName: "catalog-item-projection" },
      ],
      subscriptionRunners: [
        { targetContextName: "discovery", projectionName: "discovery-item-detail-projection", checkpointKey: "detail" },
      ],
      mountedContexts: [
        { contextName: "discovery", projectionHandlerSets: [{ projectionName: "discovery-market-projection" }] },
        { contextName: "catalog", projectionHandlerSets: [{ projectionName: "discovery-category-projection" }] },
      ],
    });
  });

  it("takes a group by its own declaration, without a list", () => {
    const key = { targetContextName: "authenticity", projectionName: "cases" };
    expect(isNativeHostProjectionGroup(key)).toBe(false);
    expect(isNativeHostProjectionGroup({ ...key, subscriptionRunners: [{}, { nativeHost: false }] })).toBe(false);
    expect(isNativeHostProjectionGroup({ ...key, subscriptionRunners: [{}, { nativeHost: true }] })).toBe(true);

    const handled = { targetContextName: "authenticity", projectionName: "notes", subscriptionRunners: [{}] };
    const runtime = {
      projectionGroups: [{ ...key, subscriptionRunners: [{ nativeHost: true }] }, handled],
      subscriptionRunners: [
        { ...key, nativeHost: true },
        { targetContextName: "authenticity", projectionName: "notes" },
      ],
      mountedContexts: [
        {
          contextName: "authenticity",
          projectionHandlerSets: [{ projectionName: "cases", nativeHost: true }, { projectionName: "notes" }],
        },
      ],
    };
    expect(withoutNativeHostProjections(runtime)).toEqual({
      projectionGroups: [handled],
      subscriptionRunners: [{ targetContextName: "authenticity", projectionName: "notes" }],
      mountedContexts: [{ contextName: "authenticity", projectionHandlerSets: [{ projectionName: "notes" }] }],
    });
  });

  it("returns a runtime that mounts none of the host's groups unchanged, even without handler sets", () => {
    const runtime = {
      projectionGroups: [{ targetContextName: "catalog", projectionName: "catalog-item-projection" }],
      subscriptionRunners: [],
      mountedContexts: [{ contextName: "catalog" }],
    };
    expect(withoutNativeHostProjections(runtime)).toBe(runtime);
  });

  it("filters a context with handler sets and keeps one without them", () => {
    const runtime = {
      projectionGroups: [{ targetContextName: "discovery", projectionName: "discovery-category-projection" }],
      subscriptionRunners: [],
      mountedContexts: [
        { contextName: "catalog" },
        { contextName: "discovery", projectionHandlerSets: [{ projectionName: "discovery-category-projection" }] },
      ],
    };
    expect(withoutNativeHostProjections(runtime)).toEqual({
      projectionGroups: [],
      subscriptionRunners: [],
      mountedContexts: [{ contextName: "catalog" }, { contextName: "discovery", projectionHandlerSets: [] }],
    });
  });
});
