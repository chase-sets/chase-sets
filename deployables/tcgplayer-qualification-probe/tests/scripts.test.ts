import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
const header = "TCGplayer Id,Total Quantity,Add to Quantity,TCG Marketplace Price,TCG Market Price\r\n";
const row = (id: string, qty: string, add: string, price: string, market = "9.99") =>
  `${id},${qty},${add},${price},${market}\r\n`;
describe("canary comparison and restore guards", () => {
  it("compares only canary seller values and ignores market drift", async () => {
    const dir = await mkdtemp(join(tmpdir(), "probe-compare-"));
    try {
      await writeFile(join(dir, "b.csv"), header + row("1", "2", "0", "0.20", "1.00"));
      await writeFile(join(dir, "c.csv"), header + row("1", "2", "0", "0.20", "2.00"));
      await writeFile(join(dir, "k.csv"), header + row("1", "-1", "0.01", "0.21", "9.00"));
      await expect(
        run(process.execPath, ["compare-staged.mjs", join(dir, "b.csv"), join(dir, "c.csv"), join(dir, "k.csv")]),
      ).resolves.toBeTruthy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("refuses non-canary differences and second restore marker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "probe-restore-"));
    try {
      await writeFile(join(dir, "b.csv"), header + row("1", "2", "0", "0.20") + row("2", "2", "0", "0.30"));
      await writeFile(join(dir, "c.csv"), header + row("1", "1", "0", "0.20") + row("2", "1", "0", "0.30"));
      await writeFile(join(dir, "k.csv"), header + row("1", "1", "0", "0.21"));
      await expect(
        run(process.execPath, [
          "make-restore.mjs",
          join(dir, "b.csv"),
          join(dir, "c.csv"),
          join(dir, "k.csv"),
          join(dir, "r.csv"),
        ]),
      ).rejects.toBeTruthy();
      await writeFile(join(dir, "c.csv"), header + row("1", "1", "0", "0.20") + row("2", "2", "0", "0.30"));
      await run(process.execPath, [
        "make-restore.mjs",
        join(dir, "b.csv"),
        join(dir, "c.csv"),
        join(dir, "k.csv"),
        join(dir, "r.csv"),
      ]);
      await expect(
        run(process.execPath, [
          "make-restore.mjs",
          join(dir, "b.csv"),
          join(dir, "c.csv"),
          join(dir, "k.csv"),
          join(dir, "r.csv"),
        ]),
      ).rejects.toBeTruthy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
