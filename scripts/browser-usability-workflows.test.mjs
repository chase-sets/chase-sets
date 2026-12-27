import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { auditWorkflowPages, cortenPages, workflowMap } from "./browser-usability-workflows.mjs";

const root = new URL("../", import.meta.url);
const sources = execFileSync("git", ["ls-files", "-z", "deployables/corten-pilot/*.rs"], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 10 * 1024 * 1024,
})
  .split("\0")
  .filter(Boolean)
  .map((path) => ({ path, text: readFileSync(new URL(path, root), "utf8") }));
const pages = cortenPages(sources);
const clean = { unmapped: [], unknown: [], contradictory: [], duplicateIds: [], empty: [] };

describe("the workflow map", () => {
  it("reads every app's pages, so that a change in how routes are written can't empty the check", () => {
    for (const page of ["marketplace:/items/{slug}", "admin:/support/requests/{id}", "public:/help/{category}/{slug}"])
      expect(pages).toContain(page);
    const count = (app) => pages.filter((page) => page.startsWith(app)).length;
    expect(count("marketplace:")).toBeGreaterThan(80);
    expect(count("admin:")).toBeGreaterThan(80);
    expect(count("public:")).toBeGreaterThan(20);
  });

  it("goes through every page, and only pages that exist", () => {
    // A new page: add it to the workflow people reach it in, or write the workflow. See
    // docs/contributing/browser-usability.md.
    expect(auditWorkflowPages(pages)).toEqual(clean);
  });

  it("says why a page has no workflow", () => {
    for (const [page, reason] of Object.entries(workflowMap.pagesWithoutWorkflow))
      expect(reason.trim(), page).not.toBe("");
  });

  it("finds a page nobody mapped, a page that is gone, and one listed both ways", () => {
    expect(auditWorkflowPages([...pages, "admin:/new-page"]).unmapped).toEqual(["admin:/new-page"]);
    expect(auditWorkflowPages(pages.filter((page) => page !== "admin:/support/csat")).unknown).toEqual([
      "admin:/support/csat",
    ]);
    const map = {
      ...workflowMap,
      pagesWithoutWorkflow: { ...workflowMap.pagesWithoutWorkflow, "admin:/support/csat": "x" },
    };
    expect(auditWorkflowPages(pages, map).contradictory).toEqual(["admin:/support/csat"]);
  });

  it("tells pages from live parts, writes and files", () => {
    const path = "deployables/corten-pilot/admin/src/app.rs";
    const text = `
      #[route("/a", get = crate::a::page, post(ingest) = crate::a::take)]
      #[route("/a/live", get = crate::a::rows_live)]
      #[route("/a/{id}/live", get = live)]
      #[route("/a/save", post = crate::a::save)]
      #[route("/a.csv", get = crate::a::export)]
      #[route(
          "/a/long",
          get = crate::a::long,
      )]
      #[route(query)]`;
    expect(
      cortenPages([
        { path, text },
        { path: "deployables/corten-pilot/admin/src/tests.rs", text: text.replaceAll("/a", "/t") },
      ]),
    ).toEqual(["admin:/a", "admin:/a/long"]);
  });
});
