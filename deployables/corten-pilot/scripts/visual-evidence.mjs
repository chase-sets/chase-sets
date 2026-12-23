import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export function createVisualEvidenceRecorder({ output, producer, commit = process.env.GITHUB_SHA ?? "local" }) {
  const entries = [];

  async function capture(page, screenshot, metadata = {}) {
    await page.screenshot({ path: screenshot, animations: "disabled", fullPage: metadata.fullPage ?? false });
    const bytes = await readFile(screenshot);
    const browserState = await page.evaluate(() => {
      const root = document.documentElement;
      const explicitTheme = root.getAttribute("data-theme");
      const colorScheme = getComputedStyle(root).colorScheme;
      const theme = ["light", "dark"].includes(explicitTheme ?? "")
        ? explicitTheme
        : colorScheme.includes("dark")
          ? "dark"
          : colorScheme.includes("light")
            ? "light"
            : matchMedia("(prefers-color-scheme: dark)").matches
              ? "dark"
              : "light";
      return {
        theme,
        motion: matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduce" : "no-preference",
        forcedColors: matchMedia("(forced-colors: active)").matches ? "active" : "none",
      };
    });
    const viewport = page.viewportSize();
    if (!metadata.theme || !["light", "dark"].includes(metadata.theme)) {
      throw new Error("visual evidence requires an explicit light or dark theme");
    }
    if (!metadata.state || !["loading", "ready", "empty", "error"].includes(metadata.state)) {
      throw new Error("visual evidence requires an explicit loading, ready, empty, or error state");
    }
    if (browserState.theme !== metadata.theme) {
      throw new Error(
        `visual evidence theme metadata (${metadata.theme}) does not match rendered theme (${browserState.theme})`,
      );
    }
    entries.push({
      route: new URL(page.url()).pathname,
      viewport,
      visual: {
        theme: metadata.theme,
        motion: browserState.motion,
        forcedColors: browserState.forcedColors,
        state: metadata.state,
      },
      theme: metadata.theme ?? "unknown",
      motion: browserState.motion,
      forcedColors: browserState.forcedColors,
      state: metadata.state ?? "ready",
      screenshot: String(screenshot).replaceAll("\\", "/"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }

  async function write() {
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify({ schemaVersion: 1, producer, commit, entries }, null, 2)}\n`);
  }

  return { capture, write, entries };
}
