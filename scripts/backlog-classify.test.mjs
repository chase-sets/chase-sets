import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BacklogClassificationInputError, classified, isEpic, isTrackingOnly } from "./backlog-classify.mjs";

const EXECUTABLE_MILESTONE = "Wave 1";
const FULL_LABELS = ["priority:p1", "area:ops", "kind:tech-debt"];

function input(overrides = {}) {
  return {
    number: 6169,
    state: "open",
    labels: FULL_LABELS,
    issueTypeName: "Slice",
    milestoneTitle: EXECUTABLE_MILESTONE,
    milestoneDescription: '<!-- outcome: {"version":1,"track":"wave","order":1,"status":"committed"} -->',
    blockedByCount: 0,
    hasParent: false,
    ...overrides,
  };
}

describe("validated backlog classification contract", () => {
  it.each([
    ["number", "6169"],
    ["state", "unknown"],
    ["labels", ["priority:p1", null]],
    ["issueTypeName", 1],
    ["milestoneTitle", false],
    ["blockedByCount", -1],
    ["hasParent", null],
  ])("rejects a mistyped or unknown %s", (field, value) => {
    expect(() => classified(input({ [field]: value }))).toThrowError(
      expect.objectContaining({ name: "BacklogClassificationInputError", field }),
    );
  });

  it.each(["number", "state", "labels", "issueTypeName", "milestoneTitle", "blockedByCount", "hasParent"])(
    "rejects a missing %s",
    (field) => {
      const candidate = input();
      delete candidate[field];
      expect(() => classified(candidate)).toThrowError(
        expect.objectContaining({ name: "BacklogClassificationInputError", field }),
      );
    },
  );

  it("rejects a null or non-object input with the named error", () => {
    for (const candidate of [null, undefined, []]) {
      expect(() => classified(candidate)).toThrow(BacklogClassificationInputError);
    }
  });

  it("performs no network I/O", () => {
    const source = readFileSync(new URL("./backlog-classify.mjs", import.meta.url), "utf8");
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\bgraphql\s*\(/i);
  });
});

describe("classification behavior", () => {
  it.each(["Wave 9", "Mobile 4"])("does not classify an untagged %s", (milestoneTitle) => {
    expect(classified(input({ milestoneTitle, milestoneDescription: null }))).toBe(false);
  });
  it("uses the description authority to exclude candidates and admit renamed committed outcomes", () => {
    const metadata = (status) => `<!-- outcome: {"version":1,"track":"commerce","order":10,"status":"${status}"} -->`;
    const candidate = input({
      milestoneNumber: 200,
      milestoneTitle: "Seller pilot",
      milestoneDescription: metadata("candidate"),
    });
    expect(classified(candidate)).toBe(false);
    expect(classified({ ...candidate, milestoneDescription: metadata("committed") })).toBe(true);
    expect(classified({ ...candidate, milestoneDescription: metadata("committed"), milestoneState: "closed" })).toBe(
      false,
    );
    expect(() => classified({ ...candidate, milestoneDescription: "<!-- outcome: broken -->" })).toThrow(
      "OUTCOME_METADATA_MALFORMED",
    );
  });
  it("requires all three label families in every combination", () => {
    const [priority, area, kind] = FULL_LABELS;
    for (const labels of [[], [priority], [area], [kind], [priority, area], [priority, kind], [area, kind]]) {
      expect(classified(input({ labels })), labels.join(", ")).toBe(false);
    }
    expect(classified(input({ labels: FULL_LABELS }))).toBe(true);
  });

  it("requires an executable milestone", () => {
    expect(classified(input({ milestoneTitle: null }))).toBe(false);
    expect(classified(input({ milestoneTitle: "Operations" }))).toBe(false);
    expect(classified(input({ milestoneTitle: "Deferred / Incubation" }))).toBe(false);
  });

  it("excludes tracking-only work and closed issues", () => {
    expect(classified(input({ labels: [...FULL_LABELS, "status:tracking-only"] }))).toBe(false);
    expect(isTrackingOnly(input({ labels: [...FULL_LABELS, "status:tracking-only"] }))).toBe(true);
    expect(classified(input({ state: "closed" }))).toBe(false);
  });

  it("uses native Epic type as the only Epic signal", () => {
    expect(classified(input({ issueTypeName: "Epic" }))).toBe(false);
    expect(isEpic(input({ issueTypeName: "Epic" }))).toBe(true);
    expect(classified(input({ issueTypeName: null, labels: [...FULL_LABELS, "kind:epic"] }))).toBe(true);
    expect(isEpic(input({ issueTypeName: null, labels: [...FULL_LABELS, "kind:epic"] }))).toBe(false);
    expect(classified(input({ issueTypeName: "Slice", labels: [...FULL_LABELS, "kind:epic"] }))).toBe(true);
  });

  it("fails closed for an unknown native issue type", () => {
    expect(classified(input({ issueTypeName: "Unknown" }))).toBe(false);
    expect(classified(input({ milestoneTitle: "" }))).toBe(false);
  });

  it("does not make parent attachment a classification gate", () => {
    expect(classified(input({ hasParent: false }))).toBe(true);
    expect(classified(input({ hasParent: true }))).toBe(true);
  });
});
