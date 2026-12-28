import { readFileSync } from "node:fs";

/** What people do on the sites, by who does it, and the pages each workflow goes through. */
export const workflowMap = JSON.parse(
  readFileSync(new URL("./browser-usability-goals/workflows.json", import.meta.url), "utf8"),
);

const APP_SOURCE = /^deployables\/corten-pilot\/(admin|marketplace|public)\/src\/.+\.rs$/;

/**
 * The pages the Corten apps serve, as `app:route`: each `#[route("...", get = ...)]` except the live
 * parts of a page (a handler named `live` or `..._live`) and files (a route ending in an extension).
 */
export function cortenPages(sources) {
  const pages = new Set();
  for (const { path, text } of sources) {
    const app = APP_SOURCE.exec(path)?.[1];
    if (!app || path.endsWith("/tests.rs")) continue;
    for (const [, route, options] of text.matchAll(/#\[route\(\s*"([^"]+)"((?:[^()]|\([^()]*\))*)\)\]/g)) {
      const handler = /\bget\s*=\s*([\w:]+)/.exec(options)?.[1];
      if (!handler || /(^|:|_)live$/.test(handler) || /\.[a-z]+$/.test(route)) continue;
      pages.add(`${app}:${route}`);
    }
  }
  return [...pages].sort();
}

/** Pages no workflow goes through, and entries of the map that name no page or name one twice. */
export function auditWorkflowPages(pages, map = workflowMap) {
  const served = new Set(pages);
  const workflows = Object.values(map.groups).flatMap((group) => group.workflows);
  const claimed = new Set(workflows.flatMap((workflow) => workflow.pages));
  const excused = Object.keys(map.pagesWithoutWorkflow);
  const ids = workflows.map(({ id }) => id);
  return {
    unmapped: pages.filter((page) => !claimed.has(page) && !excused.includes(page)),
    unknown: [...claimed, ...excused].filter((page) => !served.has(page)),
    contradictory: excused.filter((page) => claimed.has(page)),
    duplicateIds: ids.filter((id, index) => ids.indexOf(id) !== index),
    empty: workflows.filter(({ task, pages: own }) => !task?.trim() || !own.length).map(({ id }) => id),
  };
}
