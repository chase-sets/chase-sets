import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createVisualEvidenceRecorder } from "../deployables/corten-pilot/scripts/visual-evidence.mjs";

const run = promisify(execFile);

describe("visual evidence recorder", () => {
  it("records and validates rendered route state with a content hash", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-"));
    try {
      const screenshot = join(directory, "browse-ready.png");
      const manifest = join(directory, "manifest.json");
      const recorder = createVisualEvidenceRecorder({ output: manifest, producer: "test", commit: "abc123" });
      const page = {
        url: () => "https://marketplace.example/search?query=card",
        viewportSize: () => ({ width: 390, height: 844 }),
        screenshot: async ({ path }) => writeFile(path, Buffer.from("rendered")),
        evaluate: async () => ({ theme: "dark", motion: "reduce", forcedColors: "active" }),
      };
      await recorder.capture(page, screenshot, { theme: "dark", state: "ready" });
      await recorder.write();
      const result = JSON.parse(await readFile(manifest, "utf8"));
      expect(result.entries[0]).toMatchObject({
        route: "/search",
        viewport: { width: 390, height: 844 },
        visual: { theme: "dark", motion: "reduce", forcedColors: "active", state: "ready" },
        theme: "dark",
        motion: "reduce",
        forcedColors: "active",
        state: "ready",
        sha256: "69d0044d65bc72753132efe821effd54c8072b5f75703772caa15a13d400dc5a",
      });
      await expect(
        run(process.execPath, [
          fileURLToPath(new URL("../deployables/corten-pilot/scripts/validate-visual-evidence.mjs", import.meta.url)),
          manifest,
          "abc123",
        ]),
      ).resolves.toBeTruthy();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a theme label that does not match the rendered document", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-theme-"));
    try {
      const screenshot = join(directory, "browse-ready.png");
      const recorder = createVisualEvidenceRecorder({ output: join(directory, "manifest.json"), producer: "test" });
      const page = {
        url: () => "https://marketplace.example/search",
        viewportSize: () => ({ width: 390, height: 844 }),
        screenshot: async ({ path }) => writeFile(path, Buffer.from("rendered")),
        evaluate: async () => ({ theme: "light", motion: "no-preference", forcedColors: "none" }),
      };

      await expect(recorder.capture(page, screenshot, { theme: "dark", state: "ready" })).rejects.toThrow(
        "does not match rendered theme",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
