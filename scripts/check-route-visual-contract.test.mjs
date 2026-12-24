import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { checkRouteContract } from "./check-route-visual-contract.mjs";

const read = (file) => readFileSync(path.resolve(file), "utf8");
const maintained = () => JSON.parse(read("packages/design-system/ROUTE_VISUAL_CONTRACT.json"));
const route = (contract, name) => contract.routes.find((candidate) => candidate.name === name);

describe("route visual contract", () => {
  it("accepts the maintained routes and states", () => {
    const script = path.resolve("scripts/check-route-visual-contract.mjs");
    expect(execFileSync(process.execPath, [script], { encoding: "utf8" })).toMatch(
      /15 routes, \d+ drawn states, \d+ required captures/,
    );
  });

  it.each([
    ["a route that left", (c) => c.routes.pop(), "route set changed"],
    ["a route listed twice", (c) => c.routes.push(c.routes[0]), "route set changed"],
    ["a moved route", (c) => (route(c, "browse").path = "/browse"), "route set changed"],
    ["a state left out", (c) => delete route(c, "browse").states.error, "how each state is drawn"],
    ["an unexplained gap", (c) => (route(c, "browse").states.empty = { notApplicable: "n/a" }), "specific reason"],
    [
      "a page with no ready state",
      (c) => (route(c, "browse").states.ready = { notApplicable: "It is always loading, they said." }),
      "always exists",
    ],
    ["a state with no next step", (c) => delete route(c, "browse").states.empty.action, "next step"],
    ["a loading page from nowhere", (c) => (route(c, "browse").states.loading = {}), "page being left"],
    [
      "an empty page that reads as the ready one",
      (c) => (route(c, "browse").states.empty = { ...route(c, "browse").states.ready, shows: undefined }),
      "tells it from the ready page",
    ],
    ["a missing phone theme", (c) => c.cells.splice(2, 1), "phone light no-preference none"],
    ["a cell listed twice", (c) => c.cells.push(c.cells[0]), "listed twice"],
    ["no forced colors on a phone", (c) => c.cells.splice(10, 1), "forcedColors active must cover viewport phone"],
    ["no reduced motion on a desktop", (c) => c.cells.splice(9, 1), "motion reduce must cover viewport desktop"],
    ["no way back to Browse", (c) => (c.returns = []), "Browse, item and Back"],
    ["a dropped capture script", (c) => c.captureScripts.pop(), "capture scripts must be named"],
  ])("refuses %s", (_case, change, message) => {
    const contract = maintained();
    change(contract);
    expect(() => checkRouteContract(contract, read)).toThrow(message);
  });

  it.each(["visualEvidence.capture", "forcedColors", "reducedMotion", "1280", "no-preference"])(
    "refuses a capture script without %s",
    (marker) => {
      const without = (file) => read(file).replaceAll(marker, "");
      expect(() => checkRouteContract(maintained(), without)).toThrow(`lacks ${marker} evidence`);
    },
  );
});
