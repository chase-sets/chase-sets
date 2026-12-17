import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  auditBrowserUsabilityRoutes,
  browserUsabilityGoalModules,
  validateBrowserUsabilityGoalModules,
} from "./browser-usability-goals.mjs";

// The Corten apps serve every surface's pages, so no tracked route module remains and no surface has a route
// scope. The controls add a synthetic surface whose scope and exclusion name untracked synthetic routes.
const excludedRoute = "bounded-contexts/catalog/routes/admin/synthetic-coverage-layout.tsx";
const controlScope = "^bounded-contexts/catalog/routes/admin/synthetic-coverage-";
const controlSurface = "synthetic-control";
const controlModules = [
  ...browserUsabilityGoalModules,
  {
    id: controlSurface,
    routeScope: [controlScope],
    excludedRoutes: [{ path: excludedRoute, reason: "layout-only" }],
    goals: [],
  },
];

const trackedFiles = execFileSync("git", ["ls-files", "-z"], {
  cwd: new URL("../", import.meta.url),
  encoding: "utf8",
  maxBuffer: 10 * 1024 * 1024,
})
  .split("\0")
  .filter(Boolean);

function assertRouteCoverage(files, modules = browserUsabilityGoalModules) {
  const { coverage } = auditBrowserUsabilityRoutes(files, modules);
  const offenses = [
    ...coverage.unscoped.map((path) => `${path} (surface: unscoped): no route scope`),
    ...coverage.invalid.map(({ path, surfaces, reason }) => `${path} (surface: ${surfaces.join(", ")}): ${reason}`),
    ...Object.entries(coverage.surfaces).flatMap(([surface, { unclaimed }]) =>
      unclaimed.map((path) => `${path} (surface: ${surface}): unclaimed`),
    ),
  ];
  if (offenses.length) {
    throw new Error(
      `Browser usability route coverage failed:\n${offenses.join("\n")}\n` +
        "Claim each route in a goal's routes map or record an exclusion in excludedRoutes with a reason. " +
        "See docs/contributing/browser-usability.md.",
    );
  }
}

describe("browser usability route coverage", () => {
  it("omitting the control scope exposes the unscoped route and out-of-scope exclusion", () => {
    expect(() => validateBrowserUsabilityGoalModules(controlModules)).not.toThrow();
    expect(auditBrowserUsabilityRoutes([excludedRoute], controlModules).coverage).toMatchObject({
      unscoped: [],
      invalid: [],
      surfaces: { [controlSurface]: { inScope: 1, excluded: 1, unclaimed: [] } },
    });
    const modules = controlModules.map((surface) =>
      surface.id === controlSurface
        ? { ...surface, routeScope: surface.routeScope.filter((pattern) => pattern !== controlScope) }
        : surface,
    );
    expect(trackedFiles).not.toContain(excludedRoute);
    expect(auditBrowserUsabilityRoutes([excludedRoute], modules).coverage.unscoped).toEqual([excludedRoute]);
    expect(() => validateBrowserUsabilityGoalModules(modules)).toThrow(`Exclusion outside scope: ${excludedRoute}`);
  });

  it("omitting an exclusion exposes the unclaimed route without changing its scope", () => {
    const modules = controlModules.map((surface) =>
      surface.id === controlSurface
        ? { ...surface, excludedRoutes: surface.excludedRoutes.filter(({ path }) => path !== excludedRoute) }
        : surface,
    );
    expect(() => validateBrowserUsabilityGoalModules(modules)).not.toThrow();
    expect(auditBrowserUsabilityRoutes([excludedRoute], modules).coverage).toMatchObject({
      unscoped: [],
      invalid: [],
      surfaces: { [controlSurface]: { inScope: 1, excluded: 0, unclaimed: [excludedRoute] } },
    });
  });

  it("claims and excludes only route modules that are tracked", () => {
    const claimedOrExcluded = browserUsabilityGoalModules.flatMap((surface) => [
      ...surface.goals.flatMap((goal) => Object.keys(goal.routes ?? {})),
      ...surface.excludedRoutes.map(({ path }) => path),
    ]);
    expect(claimedOrExcluded.filter((path) => !trackedFiles.includes(path))).toEqual([]);
  });

  it("accounts for every tracked route in the live tree", () => {
    expect(() => assertRouteCoverage(trackedFiles)).not.toThrow();
  });

  it("rejects a synthetic unscoped route, and an unclaimed one with its surface and both fixes", () => {
    const unscoped = "bounded-contexts/catalog/routes/admin/synthetic-unscoped.tsx";
    expect(trackedFiles).not.toContain(unscoped);
    expect(() => assertRouteCoverage([...trackedFiles, unscoped])).toThrow(
      `Browser usability route coverage failed:\n${unscoped} (surface: unscoped): no route scope\n`,
    );
    const route = "bounded-contexts/catalog/routes/admin/synthetic-coverage-unclaimed.tsx";
    expect(trackedFiles).not.toContain(route);
    expect(() => assertRouteCoverage([...trackedFiles, route], controlModules)).toThrow(
      `Browser usability route coverage failed:\n${route} (surface: ${controlSurface}): unclaimed\n` +
        "Claim each route in a goal's routes map or record an exclusion in excludedRoutes with a reason. " +
        "See docs/contributing/browser-usability.md.",
    );
  });
});
