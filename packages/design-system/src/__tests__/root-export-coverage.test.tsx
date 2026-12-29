import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Banner, Button, EmptyState } from "../index";

describe("root export coverage smoke tests", () => {
  it("renders Banner and EmptyState actions from the root export", () => {
    render(
      <>
        <Banner
          tone="warning"
          title="Shipment needs review"
          description="Confirm the package weight before buying postage."
          actions={<Button tone="secondary">Review weight</Button>}
        />
        <EmptyState
          title="No shipments ready"
          description="Create a label or refresh the queue."
          actions={<Button>Create label</Button>}
        />
      </>,
    );

    expect(screen.getByRole("alert").textContent).toContain("Shipment needs review");
    expect(screen.getByRole("button", { name: "Review weight" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "No shipments ready" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create label" })).toBeTruthy();
  });
});
