import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const file = new URL("../../../packages/design-system/ROUTE_VISUAL_CONTRACT.json", import.meta.url);

export const readRouteContract = () => JSON.parse(readFileSync(file, "utf8"));

/** Fails with `message` once `ms` have passed. Playwright's own limits do not end a wait on a frozen page. */
export async function within(ms, work, message) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The states a route draws, each with what it takes to draw it. A loading page is on its way to the ready one. */
export function drawnStates(route) {
  return Object.entries(route.states)
    .filter(([, how]) => !how.notApplicable)
    .map(([state, how]) => (state === "loading" ? { ...route.states.ready, ...how, state } : { ...how, state }));
}

const dimensions = ({ width, height }, { theme, motion, forcedColors }) =>
  [`${width}x${height}`, theme, motion, forcedColors].join(" ");

/** Every capture the contract requires, as text a person can look for. */
export function requiredCaptures(contract) {
  const viewports = new Map(contract.viewports.map((viewport) => [viewport.name, viewport]));
  return contract.routes.flatMap((route) =>
    drawnStates(route).flatMap(({ state }) =>
      contract.cells.map((cell) => `${route.name} ${state} ${dimensions(viewports.get(cell.viewport), cell)}`),
    ),
  );
}

const captured = ({ reference, viewport, visual }) => `${reference} ${visual.state} ${dimensions(viewport, visual)}`;

/**
 * Refuses evidence with a required capture or return missing, one the contract does not name (a
 * renamed route would otherwise look covered), or a page that did not come back where it was left.
 */
export function assertRouteEvidence(contract, manifests) {
  const found = new Set(manifests.flatMap((manifest) => manifest.entries.filter((e) => e.reference).map(captured)));
  const required = requiredCaptures(contract);
  const missing = required.filter((capture) => !found.has(capture));
  assert.deepEqual(missing, [], `${missing.length} of ${required.length} required captures are missing`);
  const unknown = [...found].filter((capture) => !required.includes(capture));
  assert.deepEqual(unknown, [], "captures the contract does not name");

  const returns = manifests.flatMap((manifest) => manifest.returns ?? []);
  for (const { from, to, viewports } of contract.returns) {
    for (const viewport of viewports) {
      const name = `${from} to ${to} and back on ${viewport}`;
      const result = returns.find((r) => r.from === from && r.to === to && r.viewport === viewport);
      assert(result, `missing return: ${name}`);
      assert(result.scrollBefore > 0, `${name} never left the top of the page`);
      assert(Math.abs(result.scrollAfter - result.scrollBefore) <= 1, `${name} lost its place`);
      assert.equal(result.focusReturned, true, `${name} lost its focus`);
      const pictured = manifests.some((manifest) => manifest.entries.some((e) => e.screenshot === result.screenshot));
      assert(pictured, `${name} has no picture`);
    }
  }
  return required.length;
}
