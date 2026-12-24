import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createVisualEvidenceRecorder } from "../deployables/corten-pilot/scripts/visual-evidence.mjs";

const run = promisify(execFile);
const validator = fileURLToPath(
  new URL("../deployables/corten-pilot/scripts/validate-visual-evidence.mjs", import.meta.url),
);

/** A page whose evaluate runs the recorder's own reading of the document against these answers. */
function renderedPage({ colorScheme, attribute = null, matching = [] }) {
  vi.stubGlobal("document", { documentElement: { getAttribute: () => attribute } });
  vi.stubGlobal("getComputedStyle", () => ({ colorScheme }));
  vi.stubGlobal("matchMedia", (query) => ({ matches: matching.includes(query) }));
  return {
    url: () => "https://marketplace.example/search?query=card",
    viewportSize: () => ({ width: 390, height: 844 }),
    screenshot: async ({ path }) => writeFile(path, Buffer.from("rendered")),
    evaluate: async (read) => read(),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("visual evidence recorder", () => {
  it("records and validates rendered route state with a content hash", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-"));
    try {
      const screenshot = join(directory, "browse-ready.png");
      const manifest = join(directory, "manifest.json");
      const recorder = createVisualEvidenceRecorder({ output: manifest, producer: "test", commit: "abc123" });
      const page = renderedPage({
        colorScheme: "light dark",
        attribute: "dark",
        matching: ["(prefers-color-scheme: dark)", "(prefers-reduced-motion: reduce)", "(forced-colors: active)"],
      });
      await recorder.capture(page, screenshot, { theme: "dark", state: "ready" });
      await recorder.write();
      const result = JSON.parse(await readFile(manifest, "utf8"));
      expect(result.entries[0]).toMatchObject({
        route: "/search",
        viewport: { width: 390, height: 844 },
        visual: { theme: "dark", motion: "reduce", forcedColors: "active", state: "ready" },
        sha256: "69d0044d65bc72753132efe821effd54c8072b5f75703772caa15a13d400dc5a",
      });
      await expect(run(process.execPath, [validator, manifest, "abc123"])).resolves.toBeTruthy();

      delete result.entries[0].visual;
      await writeFile(manifest, JSON.stringify(result));
      await expect(run(process.execPath, [validator, manifest, "abc123"])).rejects.toThrow("capture theme is invalid");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ["dark", [], "dark"],
    ["light", ["(prefers-color-scheme: dark)"], "light"],
    ["light dark", [], "light"],
    ["light dark", ["(prefers-color-scheme: dark)"], "dark"],
    ["normal", ["(prefers-color-scheme: dark)"], "light"],
  ])("reads the painted theme when none is named (%s, %j)", async (colorScheme, matching, theme) => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-system-"));
    try {
      const recorder = createVisualEvidenceRecorder({ output: join(directory, "manifest.json"), producer: "test" });
      const page = renderedPage({ colorScheme, matching });
      await recorder.capture(page, join(directory, "system.png"), { theme, state: "ready" });
      expect(recorder.entries[0].visual.theme).toBe(theme);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("records the system's palette under forced colors, whatever theme the page names", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-forced-"));
    try {
      const recorder = createVisualEvidenceRecorder({ output: join(directory, "manifest.json"), producer: "test" });
      const page = renderedPage({
        colorScheme: "light dark",
        attribute: "dark",
        matching: ["(forced-colors: active)"],
      });
      const screenshot = join(directory, "forced.png");
      await expect(recorder.capture(page, screenshot, { theme: "dark", state: "ready" })).rejects.toThrow(
        "theme metadata",
      );
      await recorder.capture(page, screenshot, { theme: "light", state: "ready" });
      expect(recorder.entries[0].visual).toMatchObject({ theme: "light", forcedColors: "active" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "a wrong label",
      { colorScheme: "light", attribute: "light" },
      { theme: "dark", state: "ready" },
      "theme metadata",
    ],
    [
      "an unpainted theme",
      { colorScheme: "normal", attribute: "dark" },
      { theme: "dark", state: "ready" },
      "data-theme",
    ],
    ["no state", { colorScheme: "dark" }, { theme: "dark" }, "explicit loading, ready, empty, or error state"],
  ])("refuses %s and keeps the earlier picture", async (_case, rendered, metadata, message) => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-theme-"));
    try {
      const screenshot = join(directory, "browse-ready.png");
      const recorder = createVisualEvidenceRecorder({ output: join(directory, "manifest.json"), producer: "test" });
      await writeFile(screenshot, "earlier");

      await expect(recorder.capture(renderedPage(rendered), screenshot, metadata)).rejects.toThrow(message);
      expect(await readFile(screenshot, "utf8")).toBe("earlier");
      expect(recorder.entries).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses a second capture at the same path and keeps the first picture", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-duplicate-"));
    try {
      const screenshot = join(directory, "browse-ready.png");
      const manifest = join(directory, "manifest.json");
      const recorder = createVisualEvidenceRecorder({ output: manifest, producer: "test", commit: "abc123" });
      const page = renderedPage({ colorScheme: "light" });
      await recorder.capture(page, screenshot, { theme: "light", state: "ready" });
      page.screenshot = async ({ path }) => writeFile(path, "later");

      await expect(recorder.capture(page, screenshot, { theme: "light", state: "empty" })).rejects.toThrow(
        "already holds a capture",
      );
      expect(await readFile(screenshot, "utf8")).toBe("rendered");
      expect(recorder.entries).toHaveLength(1);

      const [entry] = recorder.entries;
      const twice = { schemaVersion: 2, producer: "test", commit: "abc123", entries: [entry, entry] };
      await writeFile(manifest, JSON.stringify(twice));
      await expect(run(process.execPath, [validator, manifest, "abc123"])).rejects.toThrow(
        "duplicate visual evidence screenshot",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("waits for a page's first frame, for a while", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-frame-"));
    try {
      const refusal = "page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot";
      const page = renderedPage({ colorScheme: "light" });
      const drawn = page.screenshot;
      const screenshot = join(directory, "browse.png");
      const ready = { theme: "light", state: "ready" };
      const output = join(directory, "manifest.json");

      const recorder = createVisualEvidenceRecorder({ output, producer: "test" });
      page.screenshot = vi
        .fn(drawn)
        .mockRejectedValueOnce(new Error(refusal))
        .mockRejectedValueOnce(new Error(refusal));
      await recorder.capture(page, screenshot, ready);
      expect(page.screenshot).toHaveBeenCalledTimes(3);
      expect(await readFile(screenshot, "utf8")).toBe("rendered");

      const impatient = createVisualEvidenceRecorder({ output, producer: "test", firstFrameWithin: 0 });
      page.screenshot = vi.fn().mockRejectedValue(new Error(refusal));
      await expect(impatient.capture(page, screenshot, ready)).rejects.toThrow("Unable to capture screenshot");
      expect(impatient.entries).toEqual([]);

      const other = createVisualEvidenceRecorder({ output, producer: "test" });
      page.screenshot = vi.fn().mockRejectedValue(new Error("Target page has been closed"));
      await expect(other.capture(page, screenshot, ready)).rejects.toThrow("Target page has been closed");
      expect(page.screenshot).toHaveBeenCalledTimes(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts several captures of one route in the same state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-states-"));
    try {
      const manifest = join(directory, "manifest.json");
      const recorder = createVisualEvidenceRecorder({ output: manifest, producer: "test", commit: "abc123" });
      const page = renderedPage({ colorScheme: "light" });
      await recorder.capture(page, join(directory, "browse.png"), { theme: "light", state: "ready" });
      await recorder.capture(page, join(directory, "browse-filters.png"), { theme: "light", state: "ready" });
      await recorder.write();
      await expect(run(process.execPath, [validator, manifest, "abc123"])).resolves.toBeTruthy();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
