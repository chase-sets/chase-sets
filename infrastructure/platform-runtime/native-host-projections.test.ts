import { describe, expect, it } from "vitest";
import {
  discoveryNativeHostRequired,
  isNativeHostProjectionGroup,
  nativeHostProjectionGroups,
  withoutNativeHostProjections,
} from "./native-host-projections";

describe("native Discovery host projection ownership", () => {
  it.each([
    ["production", "public", true],
    ["staging", "public", true],
    ["preview", "proof", true],
    ["staging", "landing", false],
    ["dev", "public", false],
    ["local", "public", false],
    ["test", "public", false],
    [null, "public", false],
    [undefined, undefined, false],
  ] as const)("requires the host in %s with the %s profile: %s", (environment, profile, required) => {
    expect(discoveryNativeHostRequired(environment, profile)).toBe(required);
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
