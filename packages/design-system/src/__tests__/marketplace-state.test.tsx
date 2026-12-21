// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MarketplaceState } from "../components/commerce/marketplace-state";

describe("MarketplaceState", () => {
  afterEach(() => cleanup());

  it("gives loading one polite busy status", () => {
    render(<MarketplaceState kind="loading" title="Loading browse" />);
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText("Loading browse")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps empty distinct from unavailable", () => {
    const { rerender } = render(<MarketplaceState kind="empty" title="No matches" />);
    expect(screen.getByRole("heading", { name: "No matches" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    rerender(<MarketplaceState kind="unavailable" title="Market data unavailable" />);
    expect(screen.getByRole("status").textContent).toContain("Market data unavailable");
    expect(screen.queryByRole("heading", { name: "No matches" })).toBeNull();
  });

  it("uses an assertive alert for errors and preserves recovery actions", () => {
    render(
      <MarketplaceState
        kind="error"
        title="Browse failed"
        description="Try again."
        actions={<button type="button">Retry</button>}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("Browse failed");
    expect(screen.getByRole("alert").textContent).toContain("Try again.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});
