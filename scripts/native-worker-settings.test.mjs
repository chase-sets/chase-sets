import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildCases, casesPath, deployedEntries, elsewhere, general, nodeOnly } from "./native-worker-settings.mjs";

const { file, asked } = buildCases();

describe("the native worker's settings", () => {
  it("are held to what the TypeScript worker makes of the same variables today", () => {
    const kept = JSON.parse(readFileSync(casesPath, "utf8"));
    // Otherwise: node --import tsx ./scripts/native-worker-settings.mjs --write, then the tests of that crate.
    expect(kept).toEqual(JSON.parse(JSON.stringify(file)));
  });

  it("start in each deployed environment", () => {
    const deployed = file.cases.filter(({ name }) => name.startsWith("deployed: "));
    expect(deployed.map(({ name, refusal }) => [name, refusal])).toEqual([
      ["deployed: production", undefined],
      ["deployed: staging", undefined],
      ["deployed: preview", undefined],
    ]);
  });

  it("leave to Node only what Node reads", () => {
    expect(Object.keys(nodeOnly).filter((name) => !asked.has(name))).toEqual([]);
  });

  it("know each variable a deployed worker is given", () => {
    const names = new Set(Object.values(deployedEntries()).flatMap((entries) => entries.map(({ name }) => name)));
    const isElsewhere = (name) => elsewhere.some((pattern) => pattern.test(name));
    expect([...names].filter((name) => !asked.has(general(name)) && !isElsewhere(name))).toEqual([]);
    expect([...names].filter((name) => asked.has(general(name)) && isElsewhere(name))).toEqual([]);
    expect(elsewhere.filter((pattern) => ![...names].some((name) => pattern.test(name)))).toEqual([]);
  });
});
