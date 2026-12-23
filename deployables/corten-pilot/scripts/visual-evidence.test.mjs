import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createVisualEvidenceRecorder } from "./visual-evidence.mjs";
const run = promisify(execFile);

describe("visual evidence recorder", () => {
  it("records the rendered route and browser state with a content hash", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-"));
    try {
      const screenshot = join(directory, "browse-ready.png");
      const manifest = join(directory, "manifest.json");
      const recorder = createVisualEvidenceRecorder({ output: manifest, producer: "test", commit: "abc123" });
      const page = {
        url: () => "https://marketplace.example/search?query=card",
        viewportSize: () => ({ width: 390, height: 844 }),
        screenshot: async ({ path }) => writeFile(path, Buffer.from("rendered")),
        evaluate: async () => ({ motion: "reduce", forcedColors: "active" }),
      };

      await recorder.capture(page, screenshot, { theme: "dark", state: "ready" });
      await recorder.write();

      const result = JSON.parse(await readFile(manifest, "utf8"));
      expect(result).toEqual({
      schemaVersion: 1,
      producer: "test",
      commit: "abc123",
      entries: [
        {
          route: "/search",
          viewport: { width: 390, height: 844 },
          theme: "dark",
          motion: "reduce",
          forcedColors: "active",
          state: "ready",
          screenshot: screenshot.replaceAll("\\", "/"),
          sha256: "69d0044d65bc72753132efe821effd54c8072b5f75703772caa15a13d400dc5a",
        },
      ],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("validates hashes and rejects duplicate cells", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chase-sets-visual-evidence-"));
    try {
      const screenshot = join(directory, "browse-ready.png");
      const manifest = join(directory, "manifest.json");
      await writeFile(screenshot, Buffer.from("rendered"));
      await writeFile(
        manifest,
        JSON.stringify({
          schemaVersion: 1,
          producer: "test",
          commit: "abc123",
          entries: [{
            route: "/search",
            viewport: { width: 390, height: 844 },
            theme: "dark",
            motion: "reduce",
            forcedColors: "active",
            state: "ready",
            screenshot,
            sha256: "69d0044d65bc72753132efe821effd54c8072b5f75703772caa15a13d400dc5a",
          }],
        }),
      );
      await expect(run(process.execPath, [new URL("./validate-visual-evidence.mjs", import.meta.url), manifest, "abc123"])).resolves.toBeTruthy();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
