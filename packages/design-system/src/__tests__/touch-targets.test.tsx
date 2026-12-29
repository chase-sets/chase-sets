import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Checkbox, PasswordInput } from "../components/forms";
import { ChaseRoot } from "../theme/provider";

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

function expectHeightTarget(element: HTMLElement, size: "sm" | "md" = "md") {
  expect(element.className).toContain(`min-h-[var(--control-${size}-height)]`);
}

function expectSquareTarget(element: HTMLElement, size: "sm" | "md" = "md") {
  expectHeightTarget(element, size);
  expect(element.className).toContain(`min-w-[var(--control-${size}-height)]`);
}

describe("design-system touch targets", () => {
  it("keeps every default control size at or above the 44px floor with an explicit compact exception", () => {
    expect(styles).toMatch(/--control-sm-height:\s*2\.75rem;/);
    expect(styles).toMatch(/--control-md-height:\s*2\.75rem;/);
    expect(styles).toMatch(/\[data-density="compact"\][\s\S]*--control-sm-height:\s*1\.75rem;/);
  });

  it("renders interactive controls with effective target sizing on controls instead of glyphs", () => {
    render(
      <ChaseRoot>
        <Checkbox label="Accept terms" />
        <PasswordInput label="Password" />
      </ChaseRoot>,
    );

    expectHeightTarget(screen.getByLabelText("Accept terms").closest("label") as HTMLElement);
    expectSquareTarget(screen.getByRole("button", { name: "Show password" }));
  });
});
