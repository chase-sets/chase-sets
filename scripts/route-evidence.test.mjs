import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";
import {
  assertRouteEvidence,
  drawnStates,
  readRouteContract,
  requiredCaptures,
  within,
} from "../deployables/corten-pilot/scripts/route-evidence.mjs";

const run = promisify(execFile);
const validator = fileURLToPath(
  new URL("../deployables/corten-pilot/scripts/validate-route-evidence.mjs", import.meta.url),
);
const commit = "0123456789abcdef0123456789abcdef01234567";
const contract = readRouteContract();

/** Evidence with everything the contract asks for, as the capture script writes it. */
function complete() {
  const viewports = Object.fromEntries(contract.viewports.map(({ name, width, height }) => [name, { width, height }]));
  const sha256 = createHash("sha256").update("picture").digest("hex");
  const entry = (route, reference, state, { viewport, theme, motion, forcedColors }) => ({
    ...(reference ? { reference } : {}),
    route,
    viewport: viewports[viewport],
    visual: { theme, motion, forcedColors, state },
    screenshot: `${reference ?? "return"}-${[state, viewport, theme, motion, forcedColors].join("-")}.png`,
    sha256,
  });
  const entries = contract.routes.flatMap((route) =>
    drawnStates(route).flatMap(({ state }) => contract.cells.map((cell) => entry(route.path, route.name, state, cell))),
  );
  const returns = contract.returns.flatMap(({ from, to, viewports: on }) =>
    on.map((viewport) => {
      const cell = { viewport, theme: "light", motion: "no-preference", forcedColors: "none" };
      const picture = entry("/search", undefined, "ready", cell);
      entries.push(picture);
      const { screenshot } = picture;
      return { from, to, viewport, scrollBefore: 420, scrollAfter: 420, focusReturned: true, screenshot };
    }),
  );
  return { schemaVersion: 2, producer: "test", commit, entries, returns };
}

describe("route evidence", () => {
  it("names a page that stops answering instead of waiting for it", async () => {
    await expect(within(20, new Promise(() => {}), "the page stopped answering")).rejects.toThrow(
      "the page stopped answering",
    );
    await expect(within(1000, Promise.resolve("drawn"), "late")).resolves.toBe("drawn");
    await expect(within(1000, Promise.reject(new Error("no heading")), "late")).rejects.toThrow("no heading");
  });

  it("accepts a capture of every route, state and cell, from one run or several", () => {
    const whole = complete();
    const count = requiredCaptures(contract).length;
    expect(count).toBeGreaterThan(500);
    expect(assertRouteEvidence(contract, [whole])).toBe(count);
    const [first, second] = [whole.entries.slice(0, 12), whole.entries.slice(12)];
    const parts = [
      { ...whole, entries: first, returns: [] },
      { ...whole, entries: second },
    ];
    expect(assertRouteEvidence(contract, parts)).toBe(count);
  });

  it.each([
    ["a missing capture", (m) => m.entries.shift(), "1 of"],
    ["a capture of a page the contract does not name", (m) => (m.entries[0].reference = "old-name"), "are missing"],
    [
      "an extra page the contract does not name",
      (m) => m.entries.push({ ...m.entries[0], reference: "old-name" }),
      "does not name",
    ],
    ["a return never made", (m) => m.returns.pop(), "missing return"],
    ["a return that lost its place", (m) => (m.returns[0].scrollAfter = 0), "lost its place"],
    ["a return from the top of the page", (m) => (m.returns[0].scrollBefore = 0), "never left the top"],
    ["a return that lost its focus", (m) => (m.returns[0].focusReturned = false), "lost its focus"],
    ["a return without a picture", (m) => (m.returns[0].screenshot = "gone.png"), "has no picture"],
  ])("refuses %s", (_case, change, message) => {
    const manifest = complete();
    change(manifest);
    expect(() => assertRouteEvidence(contract, [manifest])).toThrow(message);
  });
});

describe("route evidence files", () => {
  let directory;
  afterEach(() => rm(directory, { recursive: true, force: true }));

  async function written(manifest) {
    directory = await mkdtemp(join(tmpdir(), "chase-sets-route-evidence-"));
    await Promise.all(manifest.entries.map(({ screenshot }) => writeFile(join(directory, screenshot), "picture")));
    await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
    return join(directory, "manifest.json");
  }

  it("validates wherever the files are, for their own commit only", async () => {
    const manifest = await written(complete());
    const moved = `${directory}-moved`;
    await rename(directory, moved);
    directory = moved;
    const there = join(moved, "manifest.json");
    expect(manifest).not.toBe(there);
    await expect(run(process.execPath, [validator, commit, there])).resolves.toMatchObject({
      stdout: expect.stringContaining(`route captures for ${commit}`),
    });
    await expect(run(process.execPath, [validator, "f".repeat(40), there])).rejects.toThrow("does not match release");
    await expect(run(process.execPath, [validator, "main", there])).rejects.toThrow("usage:");
  });

  it("refuses a picture that changed after it was taken", async () => {
    const manifest = complete();
    const file = await written(manifest);
    await writeFile(join(directory, manifest.entries[0].screenshot), "another picture");
    await expect(run(process.execPath, [validator, commit, file])).rejects.toThrow("screenshot hash mismatch");
  });
});

describe("release pictures workflow", () => {
  const workflow = async (name) =>
    parse(await readFile(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"));

  it("looks for a new release itself, because a deploy the release bot starts triggers nothing", async () => {
    const { on, concurrency, jobs } = await workflow("release-route-pictures.yml");
    expect(Object.keys(on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(on.schedule).toHaveLength(1);
    // One set at a time, and every look runs: none is filtered out before it reads the marker.
    expect(concurrency).toEqual({ group: "release-route-pictures", "cancel-in-progress": false });
    expect(jobs.released.if).toBeUndefined();
  });

  it("draws the released commit once unless asked by hand", async () => {
    const { jobs } = await workflow("release-route-pictures.yml");
    const look = jobs.released.steps.find((step) => step.id === "release").run;
    expect(look).toContain("git/ref/heads/production");
    expect(look).toContain('[ "$GITHUB_EVENT_NAME" != "workflow_dispatch" ]');
    expect(look).toContain("artifacts?name=route-pictures-$commit");
    expect(jobs.pictures.if).toBe("needs.released.outputs.pictured == 'false'");
    expect(jobs.pictures.steps[0].with.ref).toBe("production");
    const kept = jobs.pictures.steps.at(-1).with.name;
    expect(kept.startsWith("route-pictures-${{ steps.source.outputs.commit }}")).toBe(true);
  });
});
