import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MarketplaceNotice } from "../components/checkout/marketplace";

describe("MarketplaceNotice", () => {
  it("shows its title, description and action", () => {
    render(
      <MarketplaceNotice
        tone="warning"
        title="This review is on hold"
        description="It shows once the support case ends."
        action={<a href="/support">Open the case</a>}
      />,
    );
    expect(screen.getByText("This review is on hold")).toBeTruthy();
    expect(screen.getByText("It shows once the support case ends.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open the case" }).getAttribute("href")).toBe("/support");
  });

  it("draws nothing for a description or an action it was not given", () => {
    const { container } = render(<MarketplaceNotice title="Saved" />);
    expect(container.textContent).toBe("Saved");
    expect(screen.queryByRole("link")).toBeNull();
  });
});
