import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "./lib/repo.mjs";

const STATES = ["loading", "ready", "empty", "error"];
const VIEWPORTS = [
  ["phone-compact", 320, 640],
  ["phone", 390, 844],
  ["tablet", 768, 1024],
  ["desktop", 1280, 900],
];
// Adding a page here and to the contract is a decision; a page that quietly left the contract is not.
const ROUTES = {
  landing: "/",
  home: "/",
  browse: "/search",
  "item-detail": "/items/:slug",
  "buy-cart": "/account/cart",
  checkout: "/checkout/buy/session/:id",
  payment: "/account/payments/:id",
  "sell-list": "/account/sell-list",
  "sale-review": "/checkout/sell/session/:id",
  "seller-inventory": "/account/inventory",
  imports: "/account/inventory/imports",
  "seller-listings": "/account/listings",
  "seller-desk": "/account/desk",
  "pricing-health": "/account/desk/pricing-health",
  support: "/account/support",
  "support-case": "/account/support/:id",
};
const CAPTURE_SCRIPTS = [
  "deployables/corten-pilot/scripts/smoke-mobile-buyer.mjs",
  "deployables/corten-pilot/scripts/smoke-seller-workbench.mjs",
  "deployables/corten-pilot/scripts/smoke-market-support.mjs",
];
const SCRIPT_MARKERS = ["visualEvidence.capture", "forcedColors", "reducedMotion"].concat(
  ["320", "390", "768", "1280"],
  ["light", "dark", "reduce", "no-preference", "none", "active"],
);

function fail(message) {
  throw new Error(`Route visual contract failed: ${message}`);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const said = (value) => typeof value === "string" && value.trim() !== "";

function checkCells(cells) {
  const names = cells.map(({ viewport, theme, motion, forcedColors }) =>
    [viewport, theme, motion, forcedColors].join(" "),
  );
  if (new Set(names).size !== names.length) fail("a cell is listed twice");
  for (const [viewport] of VIEWPORTS) {
    for (const theme of ["light", "dark"]) {
      const plain = `${viewport} ${theme} no-preference none`;
      if (!names.includes(plain)) fail(`cells must include ${plain}`);
    }
  }
  for (const [dimension, value] of [
    ["motion", "reduce"],
    ["forcedColors", "active"],
  ]) {
    const covering = cells.filter((cell) => cell[dimension] === value);
    for (const [other, needed] of [
      ["viewport", ["phone", "desktop"]],
      ["theme", ["light", "dark"]],
    ]) {
      for (const one of needed) {
        if (!covering.some((cell) => cell[other] === one)) fail(`${dimension} ${value} must cover ${other} ${one}`);
      }
    }
  }
}

function checkState(route, state, how) {
  const name = `route ${route.name} ${state}`;
  if (how.notApplicable !== undefined) {
    if (!["empty", "error"].includes(state)) fail(`${name} always exists`);
    if (!said(how.notApplicable) || how.notApplicable.trim().length < 20) fail(`${name} needs a specific reason`);
    return;
  }
  if (state === "loading") {
    if (!how.leaving?.startsWith("/")) fail(`${name} needs the page being left`);
    return;
  }
  if (!how.address?.startsWith("/")) fail(`${name} needs an address`);
  if (!said(how.heading)) fail(`${name} needs its heading`);
  if (!said(how.action)) fail(`${name} needs the next step it offers`);
  const { ready } = route.states;
  const differs = said(how.shows) || how.heading !== ready.heading || (how.status ?? 200) !== 200;
  if (state !== "ready" && !differs && how.action === ready.action) {
    fail(`${name} names nothing that tells it from the ready page`);
  }
}

/** Refuses a contract that would let a page, a state or a way of viewing it go without pictures. */
export function checkRouteContract(contract, readScript) {
  if (contract.contract !== "ink-and-foil-route-visual-reference" || contract.schemaVersion !== 2) {
    fail("unexpected contract identity");
  }
  const viewports = contract.viewports.map(({ name, width, height }) => [name, width, height]);
  if (!same(viewports, VIEWPORTS)) fail("viewports must cover the canonical phone, tablet, and desktop sizes");
  if (!same(contract.states, STATES)) fail("states must cover loading, ready, empty and error");
  checkCells(contract.cells);

  const routes = Object.fromEntries(contract.routes.map((route) => [route.name, route.path]));
  if (!same(routes, ROUTES) || contract.routes.length !== Object.keys(ROUTES).length) {
    fail("route set changed without updating the expected contract");
  }
  for (const route of contract.routes) {
    if (!["public", "marketplace"].includes(route.host)) fail(`route ${route.name} needs its host`);
    if (route.surfaceRole !== null && !/^[a-z0-9-]+$/.test(route.surfaceRole ?? "")) {
      fail(`route ${route.name} needs a semantic surface role, or null where its page has none`);
    }
    if (!same(Object.keys(route.states), STATES)) fail(`route ${route.name} must say how each state is drawn`);
    for (const state of STATES) checkState(route, state, route.states[state]);
  }

  const back = contract.returns.find(({ from, to }) => from === "browse" && to === "item-detail");
  if (!same(back?.viewports, ["phone", "desktop"])) fail("Browse, item and Back must be recorded on phone and desktop");

  if (!same(contract.captureScripts, CAPTURE_SCRIPTS)) {
    fail("the maintained buyer, seller and support capture scripts must be named");
  }
  for (const script of CAPTURE_SCRIPTS) {
    const source = readScript(script);
    for (const marker of SCRIPT_MARKERS) if (!source.includes(marker)) fail(`${script} lacks ${marker} evidence`);
  }
  const drawn = contract.routes.flatMap((route) => Object.values(route.states)).filter((how) => !how.notApplicable);
  return { routes: contract.routes.length, states: drawn.length, captures: drawn.length * contract.cells.length };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const read = (file) => readFileSync(path.join(repoRoot, file), "utf8");
  const contract = JSON.parse(read("packages/design-system/ROUTE_VISUAL_CONTRACT.json"));
  const { routes, states, captures } = checkRouteContract(contract, read);
  console.log(`Route visual contract passed: ${routes} routes, ${states} drawn states, ${captures} required captures.`);
}
