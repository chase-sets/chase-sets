import { describe, expect, it } from "vitest";
import { batchImportRefusal, isBatchImportRefusal, notConfirmed, type BatchImportCredits } from "./import-credits";

const enough: BatchImportCredits = { needs: 2, limit: 4, asked: 2, left: 2 };

describe("what a batch may still ask a paid provider for", () => {
  it("allows an import that uses up exactly what is left", () => {
    expect(batchImportRefusal(enough)).toBeNull();
  });

  it.each<[string, Partial<BatchImportCredits>, string]>([
    [
      "an import of unknown cost",
      { needs: null },
      "How many Scrydex requests this import takes is not known. Count the set, then confirm a new batch.",
    ],
    ["a batch of unknown use", { asked: null }, "How many Scrydex requests this batch has made is not known."],
    [
      "an import past the batch's limit",
      { asked: 3 },
      "This import takes 2 Scrydex requests. The batch may make 4 and has used 3.",
    ],
    [
      "a batch without a limit",
      { limit: 0, asked: 0 },
      "This import takes 2 Scrydex requests. The batch may make 0 and has used 0.",
    ],
    [
      "a month of unknown use",
      { left: null },
      "How many Scrydex credits are left this month is not known. Preview the batch again to read them.",
    ],
    ["an import past the month", { left: 1 }, "This import takes 2 Scrydex requests, and 1 are left this month."],
    ["a month that is overdrawn", { left: -7 }, "This import takes 2 Scrydex requests, and 0 are left this month."],
  ])("refuses %s, and knows the reason again", (_case, given, reason) => {
    expect(batchImportRefusal({ ...enough, ...given })).toBe(reason);
    expect(isBatchImportRefusal(reason)).toBe(true);
  });

  it("knows the refusal of what was not confirmed as one", () => expect(isBatchImportRefusal(notConfirmed)).toBe(true));

  it.each([null, undefined, "", "Provider failed.", "Scope Sync Run ended failed."])(
    "does not take %s for a refusal",
    (reason) => expect(isBatchImportRefusal(reason)).toBe(false),
  );
});
