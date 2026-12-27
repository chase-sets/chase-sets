// @vitest-environment jsdom
import { forwardRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { LinkButton } from "../components/actions";
import { ChaseRoot } from "../theme/provider";
import type { LinkAdapterProps, LinkComponent } from "../theme/link-adapter";
import { RouterLinkAdapter } from "../components/forms/router-form";

const CustomLink: LinkComponent = forwardRef<HTMLAnchorElement, LinkAdapterProps>(function CustomLink(
  { href, children, ...rest },
  ref,
) {
  return (
    <a ref={ref} href={href} data-custom-adapter="true" {...rest}>
      {children}
    </a>
  );
});

describe("LinkAdapter", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders LinkButton hrefs as plain anchors by default", () => {
    render(
      <div>
        <LinkButton href="/checkout">Checkout</LinkButton>
      </div>,
    );

    expect(screen.getByRole("link", { name: "Checkout" }).tagName).toBe("A");
    expect(screen.getByRole("link", { name: "Checkout" }).getAttribute("href")).toBe("/checkout");
  });

  it("renders through the link component ChaseRoot registers instead of a raw anchor", () => {
    render(
      <ChaseRoot linkComponent={CustomLink}>
        <LinkButton href="/checkout">Checkout</LinkButton>
      </ChaseRoot>,
    );

    expect(screen.getByRole("link", { name: "Checkout" }).getAttribute("data-custom-adapter")).toBe("true");
  });

  it("keeps link buttons as real anchors (href intact for middle-click/cmd-click) when routed through RouterLinkAdapter", async () => {
    const router = createMemoryRouter(
      [
        {
          path: "/catalog",
          element: (
            <ChaseRoot linkComponent={RouterLinkAdapter}>
              <LinkButton href="/checkout">Go to checkout</LinkButton>
            </ChaseRoot>
          ),
        },
        { path: "/checkout", element: <div>Checkout page</div> },
      ],
      { initialEntries: ["/catalog"] },
    );

    render(<RouterProvider router={router} />);

    const buttonLink = screen.getByRole("link", { name: "Go to checkout" });

    // Real anchors, so keyboard activation and modified clicks (middle-click,
    // cmd/ctrl-click to open a new tab) keep working exactly as they do today.
    expect(buttonLink.getAttribute("href")).toBe("/checkout");

    fireEvent.click(buttonLink);

    expect(router.state.location.pathname).toBe("/checkout");
    expect(await screen.findByText("Checkout page")).toBeTruthy();
  });
});
