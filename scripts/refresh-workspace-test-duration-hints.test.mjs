import { describe, expect, it } from "vitest";
import { readRunWorkspacesSummaries, refreshDurationHints } from "./refresh-workspace-test-duration-hints.mjs";

function summary(tasks) {
  return {
    schemaVersion: "run-workspaces-summary/v1",
    scriptName: "test:unit",
    concurrency: 4,
    eligibleCount: tasks.length,
    completedCount: tasks.length,
    passedCount: tasks.filter((task) => task.outcome === "passed").length,
    failedCount: tasks.filter((task) => task.outcome === "failed").length,
    elapsedMs: 1,
    unhintedTasks: [],
    tasks,
  };
}

function task(workspace, actualDurationMs, outcome = "passed") {
  return {
    workspace,
    script: "test:unit",
    estimatedDurationSeconds: 5,
    usedFallback: false,
    actualDurationMs,
    outcome,
  };
}

const registry = {
  schemaVersion: "workspace-test-duration-hints/v1",
  entries: [
    { workspace: "@chase-sets/catalog", script: "test:unit", estimatedDurationSeconds: 289 },
    { workspace: "@chase-sets/channels", script: "test:unit", estimatedDurationSeconds: 5 },
  ],
};

describe("refresh workspace test duration hints", () => {
  it("replaces every hint with the measured time, rounded up to a second", () => {
    const log = [
      "2026-12-24T20:00:00.0000000Z unrelated",
      `2026-12-24T20:00:01.0000000Z RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary([task("@chase-sets/channels", 194_001)]))}`,
      `2026-12-24T20:00:02.0000000Z RUN_WORKSPACES_SUMMARY ${JSON.stringify(summary([task("@chase-sets/catalog", 0)]))}`,
    ].join("\r\n");

    expect(refreshDurationHints(registry, readRunWorkspacesSummaries(log))).toEqual({
      ...registry,
      entries: [
        { ...registry.entries[0], estimatedDurationSeconds: 1 },
        { ...registry.entries[1], estimatedDurationSeconds: 195 },
      ],
    });
  });

  it("refreshes a script that ran in every workspace, adds its new suites and keeps a script that did not", () => {
    const db = (workspace, actualDurationMs) => ({ ...task(workspace, actualDurationMs), script: "test:db" });
    const hint = (workspace, script, estimatedDurationSeconds) => ({ workspace, script, estimatedDurationSeconds });
    const before = {
      ...registry,
      entries: [
        ...registry.entries,
        hint("@chase-sets/catalog", "test:db", 657),
        hint("@chase-sets/inventory", "test:db", 284),
      ],
    };
    const summaries = [
      summary([task("@chase-sets/catalog", 1_000)]),
      summary([db("@chase-sets/inventory", 656_000), db("@chase-sets/authenticity", 4_000)]),
      summary([db("@chase-sets/catalog", 982_000)]),
    ];

    expect(refreshDurationHints(before, summaries).entries).toEqual([
      ...registry.entries,
      hint("@chase-sets/authenticity", "test:db", 4),
      hint("@chase-sets/catalog", "test:db", 982),
      hint("@chase-sets/inventory", "test:db", 656),
    ]);
  });

  it("adds the partitions of a split DB suite, and keeps the hints when one is missing", () => {
    const part = (script, actualDurationMs) => ({ ...task("@chase-sets/catalog", actualDurationMs), script });
    const before = {
      ...registry,
      entries: [
        ...registry.entries,
        { workspace: "@chase-sets/catalog", script: "test:db", estimatedDurationSeconds: 982 },
      ],
    };
    const partitions = new Map([["@chase-sets/catalog", ["test:db:1", "test:db:2"]]]);
    const unit = summary([task("@chase-sets/catalog", 1_000), task("@chase-sets/channels", 1_000)]);
    const refresh = (...parts) =>
      refreshDurationHints(before, [unit, ...parts.map((entry) => summary([entry]))], partitions).entries.at(-1);
    expect(refresh(part("test:db:1", 432_000), part("test:db:2", 255_000)).estimatedDurationSeconds).toBe(687);
    expect(refresh(part("test:db:1", 432_000)).estimatedDurationSeconds).toBe(982);
  });

  it("refuses a run that skipped, failed or repeated a workspace", () => {
    const catalog = task("@chase-sets/catalog", 1);
    const channels = task("@chase-sets/channels", 1);

    expect(() => refreshDurationHints(registry, [summary([catalog])])).toThrow("tested every workspace");
    expect(() => refreshDurationHints(registry, [summary([catalog, { ...channels, outcome: "failed" }])])).toThrow(
      "one passed result",
    );
    expect(() => refreshDurationHints(registry, [summary([catalog, channels]), summary([channels])])).toThrow(
      "one passed result",
    );
  });
});
