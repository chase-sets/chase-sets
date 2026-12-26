import { describe, expect, it } from "vitest";
import { actionEventTypes, actionFields, actionTargetField, routeActions } from "../domain/contract";
import manifest from "../../../context.json";

describe("issue-7168-ac1-derived-partition", () => {
  // The Corten marketplace serves these pages and sends each command; its own tests hold what each form sends.
  it("gives each of the 16 actions one page and its events", () => {
    const actions = Object.keys(actionFields).sort();
    expect(actions).toHaveLength(16);
    expect(Object.values(routeActions).flat().sort()).toEqual(actions);
    expect(Object.keys(actionEventTypes).sort()).toEqual(actions);
    expect(actions).toEqual(expect.arrayContaining(Object.keys(actionTargetField)));
    expect(manifest.slices).toContain("account-management");
  });
});
