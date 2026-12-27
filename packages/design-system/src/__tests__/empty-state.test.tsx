import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EmptyState } from "../components/feedback/empty-state";
import { ChaseRoot } from "../theme/provider";

function renderWithRoot(node: ReactNode) {
  return render(<ChaseRoot reducedMotion="never">{node}</ChaseRoot>);
}

describe("EmptyState title", () => {
  it("is a level-2 heading on its own and plain text when it is a status inside a section", () => {
    const { unmount } = renderWithRoot(<EmptyState title="No listings" />);
    expect(screen.getByRole("heading", { level: 2, name: "No listings" })).toBeTruthy();
    unmount();

    renderWithRoot(<EmptyState heading={false} title="No data yet" />);
    expect(screen.getByText("No data yet")).toBeTruthy();
    expect(screen.queryByRole("heading")).toBeNull();
  });
});
