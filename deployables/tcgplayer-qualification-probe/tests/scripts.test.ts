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

// The Move to Live window: Staged is a sparse list of staged rows, not a copy of Live.
const live: readonly Row[] = [
  ["11", "", "1.00", "4", "0", "0.2000"],
  ["12", "", "1.00", "6", "0", "1.4900"],
  ["13", "Signed", "1.00", "9", "0", "3.3300"],
  ["14", "", "1.00", "2", "0", "0.5000"],
  ["15", "", "1.00", "7", "0", "2.0000"],
];
/** What somebody else staged before the window: a waiting price, a row with nothing pending and a row Live lacks. */
const foreign: readonly Row[] = [
  ["13", "Signed", "1.00", "9", "0", "3.5000"],
  ["14", "", "1.00", "2", "0", "0.5000"],
  ["19", "", "1.00", "3", "0", "9.0000"],
];
const drifted = (rows: readonly Row[]) => rows.map((row) => change([row], row[0], 2, "2.00")[0]!);
const ADD = 4;
const PRICE = 5;
async function sparse(
  current: Readonly<{ live?: readonly Row[]; staged?: readonly Row[]; stagedBaseline?: readonly Row[] }>,
) {
  dir = await mkdtemp(join(tmpdir(), "probe-scripts-"));
  const at = (name: string) => join(dir, name);
  await writeFile(at("live-baseline.csv"), csv(live));
  await writeFile(at("staged-baseline.csv"), csv(current.stagedBaseline ?? foreign));
  await writeFile(at("live-current.csv"), csv(current.live ?? live));
  await writeFile(at("staged-current.csv"), csv(current.staged ?? foreign));
  await writeFile(at("canary.csv"), csv(canary));
  return {
    at,
    precheck: [
      "--sparse",
      at("live-baseline.csv"),
      at("staged-baseline.csv"),
      at("staged-baseline.csv"),
      at("canary.csv"),
    ],
    closing: [
      "--sparse",
      at("live-baseline.csv"),
      at("staged-baseline.csv"),
      at("staged-current.csv"),
      at("canary.csv"),
    ],
    restore: [
      "--sparse",
      at("live-baseline.csv"),
      at("live-current.csv"),
      at("staged-baseline.csv"),
      at("staged-current.csv"),
      at("canary.csv"),
      at("restore.csv"),
    ],
  };
}
const inputs = ["live-baseline.csv", "staged-baseline.csv", "live-current.csv", "staged-current.csv", "canary.csv"];
const made = async () => (await readdir(dir)).filter((name) => !inputs.includes(name)).sort();
const facts = (text: string) => Object.fromEntries(text.split("; ").map((fact) => fact.split("=") as [string, string]));

describe("canary rows for a sparse Staged list", () => {
  it("never names a row Staged already holds", async () => {
    const f = await sparse({ stagedBaseline: [...foreign, ["11", "", "1.00", "4", "0", "0.2500"]] });
    expect(await script("make-canary.mjs", f.at("live-baseline.csv"), f.at("made.csv"))).toEqual({
      code: 0,
      out: "canary=written; rows=2; ids=11,12; priceDelta=+0.01; quantity=-1",
    });
    // Rows 11, 13 and 14 are waiting in Staged, so the canary is the next two eligible Live rows.
    expect(
      await script("make-canary.mjs", f.at("live-baseline.csv"), f.at("made.csv"), f.at("staged-baseline.csv")),
    ).toEqual({
      code: 0,
      out: "canary=written; rows=2; ids=12,15; priceDelta=+0.01; quantity=-1; stagedRowsExcluded=4",
    });
    expect(await readFile(f.at("made.csv"), "utf8")).toBe(
      csv([
        ["12", "", "1.00", "6", "-1", "1.50"],
        ["15", "", "1.00", "7", "-1", "2.01"],
      ]),
    );
  });
});

describe("sparse Staged comparison", () => {
  it("admits a window when the canary rows are Live rows Staged does not hold and foreign totals follow Live", async () => {
    const f = await sparse({});
    expect(await script("compare-staged.mjs", ...f.precheck)).toEqual({
      code: 0,
      out: "equal=yes; admissible=yes; liveRows=5; stagedBaselineRows=3; stagedCurrentRows=3; foreignRows=3; foreignRowsOnLive=2; foreignRowsPendingPrice=1; foreignRowsPendingQuantity=0; foreignTotalsNotLive=0; canaryRowsNotOnLive=0; canaryRowsInStagedBaseline=0; foreignRowsDiffering=0; rowsAddedOrMissing=0; canaryRowsInStaged=0; canaryRowsNotSettled=0; headerChanged=no",
    });
  });

  it.each([
    [
      "a canary row is waiting in Staged",
      [...foreign, ["11", "", "1.00", "4", "0", "0.2000"] as Row],
      { canaryRowsInStagedBaseline: "1" },
    ],
    [
      "a foreign row has a quantity delta waiting",
      change(change(foreign, "13", ADD, "2"), "13", TOTAL, "11"),
      { foreignRowsPendingQuantity: "1", foreignTotalsNotLive: "1" },
    ],
    [
      "a foreign row has a quantity delta waiting that its total does not count",
      change(foreign, "13", ADD, "2"),
      { foreignRowsPendingQuantity: "1", foreignTotalsNotLive: "0" },
    ],
    [
      "a foreign row's quantity delta cannot be read",
      change(foreign, "14", ADD, "x"),
      { foreignRowsPendingQuantity: "1", foreignTotalsNotLive: "0" },
    ],
    [
      "a foreign row's total is not its Live quantity",
      change(foreign, "14", TOTAL, "3"),
      { foreignTotalsNotLive: "1" },
    ],
    ["no foreign row is on Live", foreign.slice(2), { foreignRowsOnLive: "0" }],
  ] as const)("does not admit a window when %s", async (_label, stagedBaseline, counts) => {
    const f = await sparse({ stagedBaseline });
    const result = await script("compare-staged.mjs", ...f.precheck);
    expect(result.code).toBe(2);
    expect(facts(result.out)).toMatchObject({ admissible: "no", ...counts });
  });

  it("closes a window when Staged holds the foreign rows unchanged, with the canary rows gone or settled", async () => {
    const gone = await sparse({ staged: drifted(foreign) });
    expect(facts((await script("compare-staged.mjs", ...gone.closing)).out)).toMatchObject({
      equal: "yes",
      admissible: "yes",
      canaryRowsInStaged: "0",
      canaryRowsNotSettled: "0",
    });
    const settled = await sparse({ staged: [...drifted(foreign), ...live.slice(0, 2)] });
    const result = await script("compare-staged.mjs", ...settled.closing);
    expect(result.code).toBe(0);
    expect(facts(result.out)).toMatchObject({
      equal: "yes",
      stagedCurrentRows: "5",
      canaryRowsInStaged: "2",
      canaryRowsNotSettled: "0",
    });
  });

  it.each([
    ["a canary is still waiting", [...foreign, afterCanary[0]!], { canaryRowsNotSettled: "1" }],
    [
      "a restore is still waiting",
      [...foreign, ["11", "", "1.00", "4", "1", "0.2000"] as Row],
      { canaryRowsNotSettled: "1" },
    ],
    [
      "a canary row stayed at the canary price",
      [...foreign, ["11", "", "1.00", "3", "0", "0.2100"] as Row],
      { canaryRowsNotSettled: "1" },
    ],
    ["a foreign row's waiting price changed", change(foreign, "13", PRICE, "3.6000"), { foreignRowsDiffering: "1" }],
    ["a foreign row left Staged", foreign.slice(1), { rowsAddedOrMissing: "1" }],
    [
      "another row was staged",
      [...foreign, ["15", "", "1.00", "7", "0", "2.1000"] as Row],
      { rowsAddedOrMissing: "1" },
    ],
  ] as const)("does not close a window when %s", async (_label, staged, counts) => {
    const f = await sparse({ staged });
    const result = await script("compare-staged.mjs", ...f.closing);
    expect(result.code).toBe(2);
    expect(facts(result.out)).toMatchObject({ equal: "no", ...counts });
  });
});

describe("one-time restore for a sparse Staged list", () => {
  const written = (counts: string, move: string, rows: number) =>
    `restore=written; rows=${rows}; ${counts}; move=${move}; values=live-baseline; prices=strict-two-place`;

  it("cancels a canary that is still only waiting in Staged, with nothing to move", async () => {
    const f = await sparse({ staged: [...foreign, ...afterCanary.slice(0, 2)] });
    expect(await script("make-restore.mjs", ...f.restore)).toEqual({
      code: 0,
      out: written(
        "compensationRows=2; canaryRestoreRows=0; foreignRestoreRows=0; restoresWaiting=0; rowsSold=0",
        "not-needed",
        2,
      ),
    });
    expect(await readFile(f.at("restore.csv"), "utf8")).toBe(
      csv([
        ["11", "", "1.00", "4", "1", "0.20"],
        ["12", "", "1.00", "6", "1", "1.49"],
      ]),
    );
  });

  it("returns a canary that is on Live, whether its row left Staged or stayed there", async () => {
    const onLive = change(
      change(change(change(live, "11", TOTAL, "3"), "11", PRICE, "0.2100"), "12", TOTAL, "5"),
      "12",
      PRICE,
      "1.5000",
    );
    for (const staged of [foreign, [...foreign, ["11", "", "1.00", "3", "0", "0.2100"] as Row]]) {
      const f = await sparse({ live: onLive, staged });
      expect(await script("make-restore.mjs", ...f.restore)).toEqual({
        code: 0,
        out: written(
          "compensationRows=0; canaryRestoreRows=2; foreignRestoreRows=0; restoresWaiting=0; rowsSold=0",
          "needed",
          2,
        ),
      });
      // The Live baseline's own rows, with the unit back and the baseline price.
      expect(await readFile(f.at("restore.csv"), "utf8")).toBe(
        csv([
          ["11", "", "1.00", "4", "1", "0.20"],
          ["12", "", "1.00", "6", "1", "1.49"],
        ]),
      );
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns a foreign row a move published to its Live baseline price, and never puts a sale back", async () => {
    // Row 13 shows on Live the price Staged held for it. Row 11's canary is on Live with its restore waiting,
    // which only needs its move. A unit of row 15 sold.
    const f = await sparse({
      live: change(
        change(change(change(live, "13", PRICE, "3.5000"), "11", TOTAL, "3"), "11", PRICE, "0.2100"),
        "15",
        TOTAL,
        "6",
      ),
      staged: [...foreign, ["11", "", "1.00", "4", "1", "0.2000"]],
    });
    expect(await script("make-restore.mjs", ...f.restore)).toEqual({
      code: 0,
      out: written(
        "compensationRows=0; canaryRestoreRows=0; foreignRestoreRows=1; restoresWaiting=1; rowsSold=1",
        "needed",
        1,
      ),
    });
    // No delta for the foreign row: only its Live baseline price goes back.
    expect(await readFile(f.at("restore.csv"), "utf8")).toBe(csv([["13", "Signed", "1.00", "9", "0", "3.33"]]));
    expect(await script("make-restore.mjs", ...f.restore)).toEqual({
      code: 2,
      out: "restore=refused; reason=one-shot-marker-present",
    });
    const left = await made();
    expect(left.filter((name) => name.endsWith(".csv"))).toEqual(["restore.csv"]);
    expect(left.filter((name) => !name.endsWith(".csv"))).toHaveLength(1);
  });

  it("returns a published foreign row that left Staged, and reads a sale in Staged as no change", async () => {
    const left = await sparse({ live: change(live, "13", PRICE, "3.5000"), staged: foreign.slice(1) });
    expect(await script("make-restore.mjs", ...left.restore)).toEqual({
      code: 0,
      out: written(
        "compensationRows=0; canaryRestoreRows=0; foreignRestoreRows=1; restoresWaiting=0; rowsSold=0",
        "needed",
        1,
      ),
    });
    expect(await readFile(left.at("restore.csv"), "utf8")).toBe(csv([["13", "Signed", "1.00", "9", "0", "3.33"]]));
    await rm(dir, { recursive: true, force: true });
    // A unit of a foreign row sold, and a foreign row with nothing waiting left Staged: nothing to return.
    const quiet = await sparse({
      live: change(live, "13", TOTAL, "8"),
      staged: [change(foreign, "13", TOTAL, "8")[0]!, foreign[2]!],
    });
    expect(await script("make-restore.mjs", ...quiet.restore)).toEqual({
      code: 0,
      out: "restore=not-needed; compensationRows=0; canaryRestoreRows=0; foreignRestoreRows=0; restoresWaiting=0; rowsSold=1; move=not-needed",
    });
    expect(await made()).toEqual([]);
  });

  it.each([
    [
      "a row nobody staged changed price on Live",
      { live: change(live, "15", PRICE, "2.1000") },
      "live-row-changed-unexplained",
    ],
    [
      "a foreign row shows a price on Live that Staged did not hold",
      { live: change(live, "13", PRICE, "3.4000") },
      "live-row-changed-unexplained",
    ],
    ["a quantity rose on Live", { live: change(live, "14", TOTAL, "3") }, "live-row-changed-unexplained"],
    ["a row's title changed on Live", { live: change(live, "13", TITLE, "Unsigned") }, "live-row-changed-unexplained"],
    ["a row left Live", { live: live.slice(0, 4) }, "live-rows-added-or-missing"],
    [
      "another row was staged",
      { staged: [...foreign, ["15", "", "1.00", "7", "0", "2.1000"] as Row] },
      "staged-rows-added",
    ],
    // Somebody staged a newer price for a published foreign row: the restore must not write over it.
    [
      "a published foreign row holds a newer price in Staged",
      { live: change(live, "13", PRICE, "3.5000"), staged: change(foreign, "13", PRICE, "3.7500") },
      "staged-rows-changed",
    ],
    [
      "a foreign row's title changed in Staged",
      { staged: change(foreign, "14", TITLE, "Altered") },
      "staged-rows-changed",
    ],
    ["a foreign row's total rose in Staged", { staged: change(foreign, "19", TOTAL, "4") }, "staged-rows-changed"],
    ["a foreign row was given a quantity delta", { staged: change(foreign, "14", ADD, "1") }, "staged-rows-changed"],
    [
      "a foreign row left Staged while Live still shows its baseline price",
      { staged: foreign.slice(1) },
      "staged-rows-missing",
    ],
    ["a row only Staged held is gone", { staged: foreign.slice(0, 2) }, "staged-rows-missing"],
    [
      "a foreign row had a quantity delta waiting before the window",
      { stagedBaseline: change(foreign, "13", ADD, "1"), staged: change(foreign, "13", ADD, "1") },
      "foreign-quantity-pending",
    ],
    [
      "a canary row was waiting in Staged before the window",
      { stagedBaseline: [...foreign, ["12", "", "1.00", "6", "0", "1.4900"] as Row] },
      "canary-row-not-admissible",
    ],
    [
      "a canary row shows another price on Live",
      { live: change(live, "11", PRICE, "0.2500") },
      "canary-row-unrecognized",
    ],
    [
      "a canary row changed in a column the canary never touched",
      { live: change(live, "12", TITLE, "Retitled") },
      "canary-row-unrelated-column-diff",
    ],
  ] as const)("refuses and writes nothing when %s", async (_label, current, reason) => {
    const f = await sparse(current);
    expect(await script("make-restore.mjs", ...f.restore)).toEqual({
      code: 2,
      out: "restore=refused; reason=" + reason,
    });
    expect(await made()).toEqual([]);
  });

  it("writes nothing and spends nothing when nothing of the window is left, and says when only a move is", async () => {
    const clean = await sparse({ live: change(live, "15", TOTAL, "6"), staged: [...foreign, ...live.slice(0, 2)] });
    expect(await script("make-restore.mjs", ...clean.restore)).toEqual({
      code: 0,
      out: "restore=not-needed; compensationRows=0; canaryRestoreRows=0; foreignRestoreRows=0; restoresWaiting=0; rowsSold=1; move=not-needed",
    });
    expect(await made()).toEqual([]);
    await rm(dir, { recursive: true, force: true });
    const waiting = await sparse({
      live: change(change(live, "12", TOTAL, "5"), "12", PRICE, "1.5000"),
      staged: [...foreign, ["12", "", "1.00", "6", "1", "1.4900"]],
    });
    expect(await script("make-restore.mjs", ...waiting.restore)).toEqual({
      code: 0,
      out: "restore=not-needed; compensationRows=0; canaryRestoreRows=0; foreignRestoreRows=0; restoresWaiting=1; rowsSold=0; move=needed",
    });
    expect(await made()).toEqual([]);
  });
});
