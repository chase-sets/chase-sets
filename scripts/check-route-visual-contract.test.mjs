import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

describe("route visual contract", () => {
  it("accepts the maintained route and state matrix", () => {
    const script = path.resolve("scripts/check-route-visual-contract.mjs");
    expect(execFileSync(process.execPath, [script], { encoding: "utf8" })).toMatch(
      /8 routes, 4 viewports, 2 themes, 2 motion modes, 2 forced-color modes, 4 states/,
    );
  });

  it("requires buyer, seller and support capture scripts", () => {
    const contract = JSON.parse(
      readFileSync(path.resolve("packages/design-system/ROUTE_VISUAL_CONTRACT.json"), "utf8"),
    );
    expect(contract.evidence.captureScripts).toEqual([
      "deployables/corten-pilot/scripts/smoke-mobile-buyer.mjs",
      "deployables/corten-pilot/scripts/smoke-seller-workbench.mjs",
      "deployables/corten-pilot/scripts/smoke-market-support.mjs",
    ]);
    expect(contract.evidence.routeCoverage["seller-inventory"]).toEqual([
      "deployables/corten-pilot/scripts/smoke-seller-workbench.mjs",
    ]);
    expect(contract.evidence.routeCoverage["seller-listings"]).toEqual([
      "deployables/corten-pilot/scripts/smoke-seller-workbench.mjs",
    ]);
    expect(contract.evidence.routeCoverage.support).toEqual([
      "deployables/corten-pilot/scripts/smoke-market-support.mjs",
    ]);
    expect(contract.evidence.scriptRequirements).toMatchObject({
      "deployables/corten-pilot/scripts/smoke-mobile-buyer.mjs": expect.arrayContaining([
        "visualEvidence.capture",
        "forcedColors",
        "reducedMotion",
      ]),
      "deployables/corten-pilot/scripts/smoke-seller-workbench.mjs": expect.arrayContaining([
        "visualEvidence.capture",
        "forcedColors",
        "reducedMotion",
      ]),
      "deployables/corten-pilot/scripts/smoke-market-support.mjs": expect.arrayContaining([
        "visualEvidence.capture",
        "forcedColors",
        "reducedMotion",
      ]),
    });
  });

  it("requires executable visual evidence hooks", () => {
    const contract = JSON.parse(
      readFileSync(path.resolve("packages/design-system/ROUTE_VISUAL_CONTRACT.json"), "utf8"),
    );
    for (const markers of Object.values(contract.evidence.scriptRequirements)) {
      expect(markers).toEqual(expect.arrayContaining(["visualEvidence.capture", "forcedColors", "reducedMotion"]));
    }
  });

  it("requires every capture script to name the full executable matrix", () => {
    const contract = JSON.parse(
      readFileSync(path.resolve("packages/design-system/ROUTE_VISUAL_CONTRACT.json"), "utf8"),
    );
    expect(contract.evidence.captureMatrix).toEqual({
      viewports: ["320", "390", "768", "1280"],
      themes: ["light", "dark"],
      motion: ["reduce", "no-preference"],
      forcedColors: ["none", "active"],
    });
    for (const script of contract.evidence.captureScripts) {
      const source = readFileSync(path.resolve(script), "utf8");
      for (const value of ["320", "390", "768", "1280", "light", "dark", "reduce", "no-preference", "none", "active"]) {
        expect(source).toContain(value);
      }
    }
  });

  it("requires every capture script to name the full executable matrix", () => {
    const contract = JSON.parse(
      readFileSync(path.resolve("packages/design-system/ROUTE_VISUAL_CONTRACT.json"), "utf8"),
    );
    expect(contract.evidence.captureMatrix).toEqual({
      viewports: ["320", "390", "768", "1280"],
      themes: ["light", "dark"],
      motion: ["reduce", "no-preference"],
      forcedColors: ["none", "active"],
    });
    for (const script of contract.evidence.captureScripts) {
      const source = readFileSync(path.resolve(script), "utf8");
      for (const value of ["320", "390", "768", "1280", "light", "dark", "reduce", "no-preference", "none", "active"]) {
        expect(source).toContain(value);
      }
    }
  });

  it("requires every route to declare its rendered interaction assertions", () => {
    const contract = JSON.parse(
      readFileSync(path.resolve("packages/design-system/ROUTE_VISUAL_CONTRACT.json"), "utf8"),
    );
    for (const route of contract.routes) {
      expect(route.assertions).toEqual(["landmark", "focus", "overflow", "actions", "states"]);
    }
  });

  it("requires every route to name concrete capture markers for rendered states", () => {
    const contract = JSON.parse(
      readFileSync(path.resolve("packages/design-system/ROUTE_VISUAL_CONTRACT.json"), "utf8"),
    );
    for (const route of contract.routes) {
      expect(route.stateEvidence.loading).toContain("recordLoadingEvidence");
      expect(route.stateEvidence.ready.length).toBeGreaterThan(0);
      for (const [state, markers] of Object.entries(route.stateEvidence)) {
        expect(["loading", "ready", "empty", "error"]).toContain(state);
        expect(markers.every((marker) => typeof marker === "string" && marker.length > 0)).toBe(true);
      }
    }
  });

  it("requires every contract state to be evidenced or explicitly explained as not applicable", () => {
    const contract = JSON.parse(
      readFileSync(path.resolve("packages/design-system/ROUTE_VISUAL_CONTRACT.json"), "utf8"),
    );
    for (const route of contract.routes) {
      expect(Object.keys(route.stateCoverage).sort()).toEqual(["empty", "error", "loading", "ready"]);
      for (const state of Object.keys(route.stateCoverage)) {
        const policy = route.stateCoverage[state];
        if (policy === "required") expect(route.stateEvidence[state].length).toBeGreaterThan(0);
        else expect(policy).toMatchObject({ status: "not-applicable" });
      }
    }
  });
});
