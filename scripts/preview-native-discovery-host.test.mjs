import { describe, expect, it } from "vitest";
import { assessNativeDiscoveryHost } from "./preview-native-discovery-host.mjs";

describe("preview native Discovery host check", () => {
  const live = {
    discoveryCategoryHost: { mode: "native", running: true, restarts: 0 },
    discoverySearchHost: { mode: "native" },
  };

  it("passes only when both groups run on a live native host", () => {
    expect(assessNativeDiscoveryHost(live)).toEqual({ done: true });
    expect(
      assessNativeDiscoveryHost({ ...live, discoveryCategoryHost: { mode: "native", running: false, restarts: 1 } }),
    ).toEqual({ done: false, reason: "the category host is not running yet" });
  });

  it("fails a fallback to TypeScript instead of waiting it out", () => {
    expect(assessNativeDiscoveryHost({ ...live, discoveryCategoryHost: { mode: "native", fallback: true } })).toEqual({
      failed: "the category projection fell back to TypeScript",
    });
    expect(assessNativeDiscoveryHost({ ...live, discoverySearchHost: { mode: "native", fallback: true } })).toEqual({
      failed: "the search projection fell back to TypeScript",
    });
    expect(assessNativeDiscoveryHost({ ...live, discoveryCategoryHost: { mode: "off" } }).failed).toBe(
      "the category host mode is off",
    );
    expect(assessNativeDiscoveryHost({ ...live, discoverySearchHost: { mode: "off" } }).failed).toBe(
      "the search host mode is off",
    );
    expect(assessNativeDiscoveryHost({}).failed).toBe("the worker reports no Discovery host status");
    expect(
      assessNativeDiscoveryHost({ ...live, discoveryCategoryHost: { mode: "native", running: true, restarts: 2 } }),
    ).toEqual({ failed: "the category host restarted 2 times" });
  });
});
