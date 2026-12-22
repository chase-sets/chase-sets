import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { repoRoot } from "./lib/repo.mjs";

const file = path.join(repoRoot, "packages/design-system/ROUTE_VISUAL_CONTRACT.json");
const contract = JSON.parse(readFileSync(file, "utf8"));
const expectedViewports = [
  ["phone-compact", 320, 640],
  ["phone", 390, 844],
  ["tablet", 768, 1024],
  ["desktop", 1280, 900],
];
const expectedRoutes = new Map([
  ["landing", "/"],
  ["browse", "/search"],
  ["buy-cart", "/account/cart"],
  ["item-detail", "/items/:slug"],
  ["seller-inventory", "/account/inventory"],
  ["seller-listings", "/account/listings"],
  ["checkout", "/account/checkout"],
  ["support", "/account/support/:id"],
]);
const requiredAssertions = ["landmark", "focus", "overflow", "actions", "states"];
const requiredScriptRequirements = ["screenshot", "forcedColors", "reducedMotion"];
const allowedStates = new Set(["loading", "ready", "empty", "error"]);
const requiredCaptureDimensions = {
  viewports: ["320", "390", "768", "1280"],
  themes: ["light", "dark"],
  motion: ["reduce", "no-preference"],
  forcedColors: ["none", "active"],
};

function fail(message) {
  throw new Error(`Route visual contract failed: ${message}`);
}

if (contract.contract !== "ink-and-foil-route-visual-reference" || contract.schemaVersion !== 1) {
  fail("unexpected contract identity");
}
if (JSON.stringify(contract.themes) !== JSON.stringify(["light", "dark"])) fail("themes must cover light and dark");
if (JSON.stringify(contract.motion) !== JSON.stringify(["normal", "reduced"]))
  fail("motion must cover normal and reduced");
if (JSON.stringify(contract.forcedColors) !== JSON.stringify(["none", "active"]))
  fail("forced colors must cover none and active");
if (JSON.stringify(contract.states) !== JSON.stringify(["loading", "ready", "empty", "error"]))
  fail("states must cover loading, ready, empty and error");
const expectedCaptureScripts = [
  "deployables/corten-pilot/scripts/smoke-mobile-buyer.mjs",
  "deployables/corten-pilot/scripts/smoke-seller-workbench.mjs",
  "deployables/corten-pilot/scripts/smoke-market-support.mjs",
];
if (JSON.stringify(contract.evidence?.captureScripts) !== JSON.stringify(expectedCaptureScripts))
  fail("evidence must name the maintained buyer, seller and support capture scripts");
if (contract.evidence?.referenceDirectory !== "artifacts/corten-pilot")
  fail("evidence must name the maintained reference directory");
if (
  JSON.stringify(contract.evidence?.requiredDimensions) !==
  JSON.stringify(["viewport", "theme", "motion", "forcedColors", "state"])
)
  fail("evidence must require every visual dimension");
const captureMatrix = contract.evidence?.captureMatrix;
if (!captureMatrix || typeof captureMatrix !== "object" || Array.isArray(captureMatrix)) {
  fail("evidence must declare the executable capture matrix");
}
for (const [dimension, values] of Object.entries(requiredCaptureDimensions)) {
  if (JSON.stringify(captureMatrix[dimension]) !== JSON.stringify(values)) {
    fail(`capture matrix must cover ${dimension}: ${values.join(", ")}`);
  }
}
const scriptRequirements = contract.evidence?.scriptRequirements;
if (!scriptRequirements || typeof scriptRequirements !== "object" || Array.isArray(scriptRequirements)) {
  fail("evidence must declare source requirements for every capture script");
}
if (JSON.stringify(Object.keys(scriptRequirements).sort()) !== JSON.stringify([...expectedCaptureScripts].sort())) {
  fail("evidence script requirements must cover exactly the maintained capture scripts");
}
for (const script of expectedCaptureScripts) {
  const requirements = scriptRequirements[script];
  if (
    !Array.isArray(requirements) ||
    requirements.length === 0 ||
    requirements.some((value) => typeof value !== "string" || !value)
  ) {
    fail(`capture script ${script} needs non-empty source requirements`);
  }
  const source = readFileSync(path.join(repoRoot, script), "utf8");
  for (const requirement of requirements) {
    if (!source.includes(requirement))
      fail(`capture script ${script} is missing required evidence marker ${requirement}`);
  }
}
if (
  !contract.evidence?.routeCoverage ||
  JSON.stringify(Object.keys(contract.evidence.routeCoverage).sort()) !==
    JSON.stringify([...expectedRoutes.keys()].sort())
)
  fail("evidence must map every route to a capture script");
for (const [route, scripts] of Object.entries(contract.evidence.routeCoverage ?? {})) {
  if (
    !Array.isArray(scripts) ||
    scripts.length === 0 ||
    scripts.some((script) => !expectedCaptureScripts.includes(script))
  )
    fail(`route ${route} needs a maintained capture script`);
  for (const script of scripts) {
    if (!existsSync(path.join(repoRoot, script))) fail(`capture script ${script} does not exist`);
    const source = readFileSync(path.join(repoRoot, script), "utf8");
    for (const requirement of requiredScriptRequirements) {
      const marker = requirement === "screenshot" ? "screenshot" : requirement;
      if (!source.toLowerCase().includes(marker.toLowerCase())) fail(`${script} lacks ${requirement} evidence`);
    }
    for (const [dimension, values] of Object.entries(requiredCaptureDimensions)) {
      for (const value of values) {
        if (!source.includes(value)) fail(`${script} lacks executable ${dimension} value ${value}`);
      }
    }
  }
}
if (
  JSON.stringify(contract.viewports.map(({ name, width, height }) => [name, width, height])) !==
  JSON.stringify(expectedViewports)
) {
  fail("viewports must cover the canonical phone, tablet, and desktop sizes");
}
if (contract.routes.length !== expectedRoutes.size) fail("route set changed without updating the expected contract");
for (const route of contract.routes) {
  if (expectedRoutes.get(route.name) !== route.path) fail(`route ${route.name} has an unexpected path`);
  if (!/^[a-z0-9-]+$/.test(route.surfaceRole)) fail(`route ${route.name} needs a semantic surface role`);
  if (JSON.stringify(route.assertions) !== JSON.stringify(requiredAssertions)) {
    fail(`route ${route.name} needs the canonical rendered assertion set`);
  }
  const stateEvidence = route.stateEvidence;
  const stateCoverage = route.stateCoverage;
  if (!stateCoverage || typeof stateCoverage !== "object") {
    fail(`route ${route.name} needs an explicit stateCoverage policy`);
  }
  for (const state of allowedStates) {
    const policy = stateCoverage[state];
    if (policy === "required") {
      if (!Array.isArray(stateEvidence?.[state]) || stateEvidence[state].length === 0) {
        fail(`route ${route.name} requires ${state}-state evidence`);
      }
    } else if (
      !policy ||
      typeof policy !== "object" ||
      policy.status !== "not-applicable" ||
      typeof policy.reason !== "string" ||
      policy.reason.trim().length < 20
    ) {
      fail(`route ${route.name} needs required or an explained not-applicable ${state} policy`);
    }
    if (policy === "required" && !stateEvidence?.[state]) {
      fail(`route ${route.name} needs ${state}-state capture markers`);
    }
  }
  if (!stateEvidence || !Array.isArray(stateEvidence.ready) || stateEvidence.ready.length === 0) {
    fail(`route ${route.name} needs at least one ready-state capture marker`);
  }
  for (const [state, markers] of Object.entries(stateEvidence)) {
    if (!allowedStates.has(state)) fail(`route ${route.name} declares unknown state ${state}`);
    if (!Array.isArray(markers) || markers.length === 0 || markers.some((marker) => typeof marker !== "string")) {
      fail(`route ${route.name} needs non-empty ${state} capture markers`);
    }
    const covered = (contract.evidence.routeCoverage[route.name] ?? []).some((script) => {
      const source = readFileSync(path.join(repoRoot, script), "utf8");
      return markers.every((marker) => source.includes(marker));
    });
    if (!covered) fail(`route ${route.name} state ${state} has no matching capture script markers`);
  }
}
console.log(
  `Route visual contract passed: ${contract.routes.length} routes, ${contract.viewports.length} viewports, ${contract.themes.length} themes, ${contract.motion.length} motion modes, ${contract.forcedColors.length} forced-color modes, ${contract.states.length} states.`,
);
