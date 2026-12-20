import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exec = promisify(execFile);
/** Runs one of the package's scripts the way the runbook does. */
async function script(name: string, ...args: string[]) {
  try {
    const { stdout } = await exec(process.execPath, ["--import", "tsx", name, ...args], { cwd: packageRoot });
    return { code: 0, out: stdout.trim() };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { code: failed.code ?? -1, out: (failed.stdout ?? "").trim() };
  }
}

type Row = readonly [id: string, title: string, market: string, total: string, add: string, price: string];
const header = "TCGplayer Id,Title,TCG Market Price,Total Quantity,Add to Quantity,TCG Marketplace Price";
const csv = (rows: readonly Row[]) => [header, ...rows.map((row) => row.join(","))].join("\r\n") + "\r\n";
const baseline: readonly Row[] = [
  ["11", "", "1.00", "4", "0", "0.2000"],
  ["12", "", "1.00", "6", "0", "1.4900"],
  ["13", "Signed", "1.00", "9", "0", "3.3300"],
];
const canary: readonly Row[] = [
  ["11", "", "1.00", "4", "-1", "0.21"],
  ["12", "", "1.00", "6", "-1", "1.50"],
];
/** Staged after the canary, with the market column drifted: the pending delta is already in the total. */
const afterCanary: readonly Row[] = [
  ["11", "", "2.00", "3", "-1", "0.2100"],
  ["12", "", "2.00", "5", "-1", "1.5000"],
  ["13", "Signed", "2.00", "9", "0", "3.3300"],
];
const change = (rows: readonly Row[], id: string, at: number, value: string) =>
  rows.map((row) =>
    row[0] === id ? (row.map((cell, index) => (index === at ? value : cell)) as unknown as Row) : row,
  );
const TITLE = 1;
const TOTAL = 3;

let dir = "";
afterEach(async () => {
  if (dir.startsWith(tmpdir())) await rm(dir, { recursive: true, force: true });
  dir = "";
});
async function files(current: readonly Row[]) {
  dir = await mkdtemp(join(tmpdir(), "probe-scripts-"));
  const at = (name: string) => join(dir, name);
  await writeFile(at("baseline.csv"), csv(baseline));
  await writeFile(at("current.csv"), csv(current));
  await writeFile(at("canary.csv"), csv(canary));
  return { at, three: [at("baseline.csv"), at("current.csv"), at("canary.csv")] as const };
}
const created = async () =>
  (await readdir(dir)).filter((name) => !["baseline.csv", "current.csv", "canary.csv"].includes(name)).sort();

describe("closing comparison", () => {
  it("is equal when only provider market columns drifted", async () => {
    const f = await files(baseline.map((row) => change([row], row[0], 2, "2.00")[0]!));
    expect(await script("compare-staged.mjs", ...f.three)).toEqual({
      code: 0,
      out: "equal=yes; canaryRows=2; baselineRows=3; currentRows=3; canaryRowsDiffering=0; canaryRowsOtherColumns=0; otherRowsDiffering=0; rowsAddedOrMissing=0; headerChanged=no",
    });
  });

  it("is unequal while the canary is still pending", async () => {
    const f = await files(afterCanary);
    const result = await script("compare-staged.mjs", ...f.three);
    expect(result.code).toBe(2);
    expect(result.out).toContain("equal=no; ");
    expect(result.out).toContain("canaryRowsDiffering=2; canaryRowsOtherColumns=0; otherRowsDiffering=0");
  });

  it.each([
    ["another row's seller column changed", change(baseline, "13", TITLE, "Unsigned"), "otherRowsDiffering=1"],
    ["another row's quantity changed", change(baseline, "13", TOTAL, "8"), "otherRowsDiffering=1"],
    [
      "a canary row changed in a column the canary never touched",
      change(baseline, "11", TITLE, "Retitled"),
      "canaryRowsOtherColumns=1",
    ],
    ["a row is gone", baseline.slice(0, 2), "rowsAddedOrMissing=1"],
    ["a row was added", [...baseline, ["14", "", "1.00", "1", "0", "0.5000"] as Row], "rowsAddedOrMissing=1"],
  ] as const)("is unequal when %s, though the canary values are back", async (_label, current, count) => {
    const f = await files(current);
    const result = await script("compare-staged.mjs", ...f.three);
    expect(result.code).toBe(2);
    expect(result.out).toContain("equal=no; ");
    expect(result.out).toContain(count);
  });
});

describe("one-time restore", () => {
  it("writes each canary row with its baseline values and the delta that returns it", async () => {
    const f = await files(afterCanary);
    expect(await script("make-restore.mjs", ...f.three, f.at("restore.csv"))).toEqual({
      code: 0,
      out: "restore=written; rows=2; values=baseline; prices=strict-two-place",
    });
    // Not the current row: the baseline's own total and market column, plus the delta and a two-place price.
    expect(await readFile(f.at("restore.csv"), "utf8")).toBe(
      csv([
        ["11", "", "1.00", "4", "1", "0.20"],
        ["12", "", "1.00", "6", "1", "1.49"],
      ]),
    );
  });

  it.each([
    ["another row's seller column changed", change(afterCanary, "13", TITLE, "Unsigned"), "non-canary-row-diff"],
    ["another row's quantity changed", change(afterCanary, "13", TOTAL, "8"), "non-canary-row-diff"],
    [
      "a canary row changed in a column the canary never touched",
      change(afterCanary, "12", TITLE, "Retitled"),
      "canary-row-unrelated-column-diff",
    ],
    ["a row is gone", afterCanary.slice(0, 2), "rows-added-or-missing"],
    ["a canary row is gone", afterCanary.slice(1), "rows-added-or-missing"],
  ] as const)("refuses and writes nothing when %s", async (_label, current, reason) => {
    const f = await files(current);
    expect(await script("make-restore.mjs", ...f.three, f.at("restore.csv"))).toEqual({
      code: 2,
      out: "restore=refused; reason=" + reason,
    });
    expect(await created()).toEqual([]);
    // A refusal spends nothing: the corrected inputs still produce the one restore.
    await writeFile(f.at("current.csv"), csv(afterCanary));
    expect((await script("make-restore.mjs", ...f.three, f.at("restore.csv"))).out).toContain("restore=written");
  });

  it("writes one restore per baseline and canary rows, whatever output path a later run names", async () => {
    const f = await files(afterCanary);
    expect((await script("make-restore.mjs", ...f.three, f.at("restore.csv"))).code).toBe(0);
    const refused = { code: 2, out: "restore=refused; reason=one-shot-marker-present" };
    expect(await script("make-restore.mjs", ...f.three, f.at("restore2.csv"))).toEqual(refused);
    expect(await script("make-restore.mjs", ...f.three, f.at("restore.csv"))).toEqual(refused);
    // The same baseline under another name is the same baseline.
    await copyFile(f.at("baseline.csv"), f.at("baseline-copy.csv"));
    expect(
      await script("make-restore.mjs", f.at("baseline-copy.csv"), f.three[1], f.three[2], f.at("restore3.csv")),
    ).toEqual(refused);
    const left = await created();
    expect(left.filter((name) => name.endsWith(".csv"))).toEqual(["baseline-copy.csv", "restore.csv"]);
    expect(left.filter((name) => !name.endsWith(".csv"))).toHaveLength(1);
  });

  it("writes nothing and spends nothing when Staged already equals the baseline", async () => {
    const f = await files(baseline);
    expect(await script("make-restore.mjs", ...f.three, f.at("restore.csv"))).toEqual({
      code: 0,
      out: "restore=not-needed",
    });
    expect(await created()).toEqual([]);
  });
});
