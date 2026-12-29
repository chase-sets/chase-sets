import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { chaseTheme, resolveThemeOverrideStyle } from "../theme/tokens";

function repositoryRoot(): string {
  let candidate = process.cwd();
  while (!existsSync(join(candidate, "pnpm-workspace.yaml"))) {
    const parent = dirname(candidate);
    if (parent === candidate) {
      throw new Error(`Could not locate the repository root from ${process.cwd()}`);
    }
    candidate = parent;
  }
  return candidate;
}

const styles = readFileSync(join(repositoryRoot(), "packages", "design-system", "src", "styles", "styles.css"), "utf8");

function utilitiesLayer(source: string): string {
  const start = source.indexOf("@layer utilities {");
  if (start === -1) {
    throw new Error("Expected an @layer utilities block in styles.css.");
  }
  return source.slice(start);
}

const chaseLogoStops = ["start", "mid", "end"] as const;
const chaseLogoProperty = (stop: (typeof chaseLogoStops)[number]) => `--chase-logo-${stop}`;
const chaseLogoVar = (stop: (typeof chaseLogoStops)[number]) => `var(${chaseLogoProperty(stop)})`;

// The Corten apps and the pilot E2E read this stylesheet rule; the React component is gone.
describe("brand foil text recipe", () => {
  const utilities = utilitiesLayer(styles);
  const ruleBodies = utilities.match(/\.ds-brand-foil-text\s*\{[^}]*\}/g) ?? [];

  it("declares the ds-brand-foil-text recipe exactly once, under @layer utilities, consuming only the three var() stops", () => {
    // The base rule plus its forced-colors branch: two bodies for the one selector.
    expect(ruleBodies).toHaveLength(2);

    const [base] = ruleBodies;
    for (const stop of chaseLogoStops) {
      expect(base).toContain(chaseLogoVar(stop));
    }
    expect(base).toContain("background-clip: text");
    expect(base).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(base).not.toMatch(/\b(?:rgb|hsl|color-mix)\(/);
    expect(base).not.toContain("--dark-");
  });

  it("carries a forced-colors branch on the same selector, restoring CanvasText", () => {
    expect(utilities).toMatch(/@media \(forced-colors: active\)\s*\{\s*\.ds-brand-foil-text\s*\{/);
    const [, forced] = ruleBodies;
    expect(forced).toContain("CanvasText");
    for (const stop of chaseLogoStops) {
      expect(forced).not.toContain(chaseLogoVar(stop));
    }
  });

  it("keeps all three canonical stop names in the light block and both dark remap blocks", () => {
    for (const stop of chaseLogoStops) {
      expect((styles.match(new RegExp(`${chaseLogoProperty(stop)}:`, "g")) ?? []).length).toBeGreaterThanOrEqual(3);
    }
  });
});

it("maps every theme key back to the token it reads", () => {
  const style = Object.entries(resolveThemeOverrideStyle(chaseTheme) as Record<string, string>);
  const values = new Map(style);
  const crossed = style.filter(([, value]) => {
    const token = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
    return token !== undefined && values.has(token) && values.get(token) !== value;
  });
  expect(crossed).toEqual([]);
  for (const stop of chaseLogoStops) expect(values.get(chaseLogoProperty(stop))).toBe(chaseLogoVar(stop));
});
