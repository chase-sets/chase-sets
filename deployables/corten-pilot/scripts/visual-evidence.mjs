import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Runs in the page. The computed color scheme is what was painted, so an attribute that
 * disagrees with it (a stylesheet that did not load) is reported as a conflict. Forced colors
 * replace the page's scheme with the system's, so there the attribute has no say.
 */
function renderedVisualState() {
  const root = document.documentElement;
  const schemes = getComputedStyle(root).colorScheme.split(/\s+/);
  const [light, dark] = [schemes.includes("light"), schemes.includes("dark")];
  const prefersDark = matchMedia("(prefers-color-scheme: dark)").matches;
  const theme = dark && (!light || prefersDark) ? "dark" : "light";
  const attribute = root.getAttribute("data-theme");
  const forced = matchMedia("(forced-colors: active)").matches;
  return {
    theme,
    conflict: !forced && attribute !== null && attribute !== theme ? attribute : null,
    motion: matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduce" : "no-preference",
    forcedColors: forced ? "active" : "none",
  };
}

/**
 * Chromium refuses a capture until the page's first frame is drawn, which closing another page just
 * before can hold up. Such a refusal writes no picture, so ask again until `within` ms have passed;
 * any other failure is the caller's at once.
 */
export async function screenshotOnceDrawn(page, options, within = 10_000) {
  const deadline = Date.now() + within;
  for (;;) {
    try {
      return await page.screenshot(options);
    } catch (error) {
      if (!/Unable to capture screenshot/.test(error?.message) || Date.now() >= deadline) throw error;
    }
    await delay(100);
  }
}

/**
 * Pictures are named from the manifest's own folder, so evidence downloaded somewhere else still
 * holds together. `reference` ties a capture to its route in ROUTE_VISUAL_CONTRACT.json.
 */
export function createVisualEvidenceRecorder({
  output,
  producer,
  commit = process.env.GITHUB_SHA ?? "local",
  firstFrameWithin = 10_000,
}) {
  const entries = [];

  async function capture(page, screenshot, metadata = {}) {
    if (!metadata.theme || !["light", "dark"].includes(metadata.theme)) {
      throw new Error("visual evidence requires an explicit light or dark theme");
    }
    if (!metadata.state || !["loading", "ready", "empty", "error"].includes(metadata.state)) {
      throw new Error("visual evidence requires an explicit loading, ready, empty, or error state");
    }
    const file = relative(dirname(resolve(output)), resolve(screenshot)).replaceAll("\\", "/");
    if (entries.some((entry) => entry.screenshot === file)) {
      throw new Error(`visual evidence already holds a capture at ${file}`);
    }
    const rendered = await page.evaluate(renderedVisualState);
    if (rendered.conflict !== null) {
      throw new Error(
        `visual evidence data-theme (${rendered.conflict}) does not match rendered theme (${rendered.theme})`,
      );
    }
    if (rendered.theme !== metadata.theme) {
      throw new Error(
        `visual evidence theme metadata (${metadata.theme}) does not match rendered theme (${rendered.theme})`,
      );
    }
    // Written only once the capture is accepted, so a refusal never replaces an earlier picture.
    await screenshotOnceDrawn(
      page,
      { path: screenshot, animations: "disabled", fullPage: metadata.fullPage ?? false },
      firstFrameWithin,
    );
    const bytes = await readFile(screenshot);
    const entry = {
      ...(metadata.reference ? { reference: metadata.reference } : {}),
      route: new URL(page.url()).pathname,
      viewport: page.viewportSize(),
      visual: {
        theme: rendered.theme,
        motion: rendered.motion,
        forcedColors: rendered.forcedColors,
        state: metadata.state,
      },
      screenshot: file,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    entries.push(entry);
    return entry;
  }

  async function write(more = {}) {
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, `${JSON.stringify({ schemaVersion: 2, producer, commit, entries, ...more }, null, 2)}\n`);
  }

  return { capture, write, entries };
}

/** A manifest whose every capture is named, taken once and unchanged since. */
export async function readVisualEvidence(manifestPath, expectedCommit) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.schemaVersion, 2, "unsupported visual evidence schema");
  if (expectedCommit) assert.equal(manifest.commit, expectedCommit, "visual evidence commit does not match release");
  assert.ok(manifest.entries?.length > 0, "visual evidence contains no captures");
  const screenshots = new Set();
  for (const entry of manifest.entries) {
    assert.match(entry.route, /^\//, "capture route must be a path");
    assert.ok(entry.viewport?.width && entry.viewport?.height, "capture viewport is missing");
    const { theme, motion, forcedColors, state } = entry.visual ?? {};
    assert.ok(["light", "dark"].includes(theme), "capture theme is invalid");
    assert.ok(["reduce", "no-preference"].includes(motion), "capture motion is invalid");
    assert.ok(["active", "none"].includes(forcedColors), "capture forced-colors state is invalid");
    assert.ok(["loading", "ready", "empty", "error"].includes(state), "capture state is invalid");
    // One route can hold several captures in the same state (a sheet, a scrolled section). Each is its own file.
    assert(!screenshots.has(entry.screenshot), `duplicate visual evidence screenshot: ${entry.screenshot}`);
    screenshots.add(entry.screenshot);
    const bytes = await readFile(resolve(dirname(manifestPath), entry.screenshot));
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      entry.sha256,
      `screenshot hash mismatch: ${entry.screenshot}`,
    );
  }
  return manifest;
}
