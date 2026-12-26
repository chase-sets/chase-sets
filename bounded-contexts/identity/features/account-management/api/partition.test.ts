import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { actionEventTypes, actionFields, actionTargetField, routeActions } from "../domain/contract";
import manifest from "../../../context.json";

const root = path.resolve(import.meta.dirname, "../../..");

describe("issue-7168-ac1-derived-partition", () => {
  // The Corten marketplace serves these pages and its own tests hold what each form sends.
  it("gives each of the 16 actions one page, one client call and its events", () => {
    const actions = Object.keys(actionFields).sort();
    expect(actions).toHaveLength(16);
    expect(Object.values(routeActions).flat().sort()).toEqual(actions);
    expect(Object.keys(actionEventTypes).sort()).toEqual(actions);
    expect(actions).toEqual(expect.arrayContaining(Object.keys(actionTargetField)));
    const client = readFileSync(path.join(root, "support/shell-support/api/client.ts"), "utf8");
    expect((client.match(/return ownerResponse<T>/g) ?? []).length).toBe(16);
    expect(manifest.slices).toContain("account-management");
  });
});
