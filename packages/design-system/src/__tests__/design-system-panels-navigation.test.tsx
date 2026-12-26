import { act } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import * as DesignSystem from "../index";
import { LiveRegion } from "../primitives/layout";
import { MarketplaceEmptyState } from "../index";

describe("design system panels, navigation, and shells", () => {
  it("hydrates plain and flow-content empty-state descriptions without replacing parsed nodes", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const cases = [
        {
          element: <MarketplaceEmptyState title="No listings" description="There are no listings to show yet." />,
          expectedStatus: null,
        },
        {
          element: (
            <MarketplaceEmptyState
              title="Nothing here yet"
              description={
                <LiveRegion politeness="polite" atomic>
                  We are preparing your checkout.
                </LiveRegion>
              }
            />
          ),
          expectedStatus: "We are preparing your checkout.",
        },
      ];

      for (const { element, expectedStatus } of cases) {
        const recoverableErrors: unknown[] = [];
        const container = document.createElement("div");
        container.innerHTML = renderToString(element);
        const parsedSection = container.querySelector("section");
        const parsedDescription = container.querySelector("section div.m-0.mx-auto.max-w-xl");
        const parsedStatus = container.querySelector('[role="status"]');
        expect(parsedSection).not.toBeNull();
        expect(parsedDescription).not.toBeNull();
        expect(parsedDescription?.className).toContain("m-0 mx-auto max-w-xl text-sm leading-6 text-secondary");
        if (expectedStatus) expect(parsedStatus).not.toBeNull();

        let root: ReturnType<typeof hydrateRoot> | undefined;
        await act(async () => {
          root = hydrateRoot(container, element, {
            onRecoverableError: (error) => recoverableErrors.push(error),
          });
        });

        expect(recoverableErrors).toEqual([]);
        expect(container.querySelector("section")).toBe(parsedSection);
        expect(container.querySelector("section div.m-0.mx-auto.max-w-xl")).toBe(parsedDescription);
        if (expectedStatus) {
          expect(container.querySelector('[role="status"]')).toBe(parsedStatus);
          expect(parsedStatus?.textContent).toBe(expectedStatus);
        }
        await act(async () => {
          root?.unmount();
        });
      }
    } finally {
      expect(consoleError).not.toHaveBeenCalled();
      consoleError.mockRestore();
    }
  });

  it("keeps removed compat helpers off the root surface", () => {
    const surface = DesignSystem as Record<string, unknown>;

    expect(surface.ThemeToggle).toBeUndefined();
    expect(surface.cn).toBeUndefined();
    expect(surface.UiBadge).toBeUndefined();
    expect(surface.UiCard).toBeUndefined();
  });

  it("renders a title-only marketplace empty state without an empty description", () => {
    const container = document.createElement("div");
    container.innerHTML = renderToString(<MarketplaceEmptyState title="No shipment exceptions recorded." />);
    const section = container.querySelector("section");
    expect(section?.querySelector("h2")?.textContent).toBe("No shipment exceptions recorded.");
    expect(section?.querySelectorAll("div.text-secondary")).toHaveLength(0);
    expect(section?.textContent).toBe("No shipment exceptions recorded.");
  });
  it("renders an empty marketplace state with its recovery action", () => {
    const markup = renderToString(
      <div>
        <MarketplaceEmptyState
          title="No exact matches"
          description="Widen filters or save the search."
          recommendationActions={<a href="/search">Remove PSA 10</a>}
        />
      </div>,
    );

    expect(markup).toContain("No exact matches");
    expect(markup).toContain("Remove PSA 10");
  });
});
