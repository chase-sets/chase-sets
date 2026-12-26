import { fireEvent, render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CurrencyInput } from "../components/forms";
import { ChaseRoot } from "../theme/provider";
import { Image } from "../components/data-display";
import { CheckoutSummaryLineItem, CheckoutSummaryPanel, CheckoutTotals, PriceBreakdown } from "../index";
import { Center, EmbeddedProviderSurface, Grid, IconRow, LiveRegion } from "../primitives/layout";
import { Heading, Text } from "../primitives/typography";

describe("Image primitive", () => {
  it("lazy-loads by default and exposes a loading hint", () => {
    const markup = renderToString(<Image src="/card.jpg" alt="Charizard" />);

    expect(markup).toContain('loading="lazy"');
    expect(markup).toContain('alt="Charizard"');
    expect(markup).toContain('src="/card.jpg"');
  });

  it("honours an eager loading override", () => {
    const markup = renderToString(<Image src="/card.jpg" alt="Charizard" loading="eager" />);

    expect(markup).toContain('loading="eager"');
  });

  it("shows a skeleton placeholder until the image loads", () => {
    const { container } = render(<Image src="/card.jpg" alt="Charizard" />);

    expect(container.querySelector(".animate-pulse")).toBeTruthy();
    const image = screen.getByAltText("Charizard");
    expect(image.className).toContain("opacity-0");

    fireEvent.load(image);

    expect(container.querySelector(".animate-pulse")).toBeNull();
    expect(screen.getByAltText("Charizard").className).toContain("opacity-100");
  });

  /**
   * JSDOM never dispatches a `load` event for an <img>, and it always reports
   * `complete === false` / `naturalWidth === 0`. To model an SSR image whose load
   * settled before React's synthetic handlers attached, we stub the prototype getters
   * the component's mount effect reads, render, then restore the originals. `byHref`
   * lets a single render expose different states per source (for the fallback path).
   */
  function withStubbedImageState(
    byHref: (href: string) => { complete: boolean; naturalWidth: number },
    run: () => void,
  ) {
    const proto = HTMLImageElement.prototype;
    const originalComplete = Object.getOwnPropertyDescriptor(proto, "complete");
    const originalNaturalWidth = Object.getOwnPropertyDescriptor(proto, "naturalWidth");

    Object.defineProperty(proto, "complete", {
      configurable: true,
      get(this: HTMLImageElement) {
        return byHref(this.getAttribute("src") ?? "").complete;
      },
    });
    Object.defineProperty(proto, "naturalWidth", {
      configurable: true,
      get(this: HTMLImageElement) {
        return byHref(this.getAttribute("src") ?? "").naturalWidth;
      },
    });

    try {
      run();
    } finally {
      restore(proto, "complete", originalComplete);
      restore(proto, "naturalWidth", originalNaturalWidth);
    }
  }

  function restore(target: object, key: string, descriptor: PropertyDescriptor | undefined) {
    if (descriptor) {
      Object.defineProperty(target, key, descriptor);
    } else {
      delete (target as Record<string, unknown>)[key];
    }
  }

  it("clears the skeleton when the image completed before hydration attached onLoad", () => {
    // The on-mount effect must reconcile from the live <img> rather than wait for onLoad.
    withStubbedImageState(
      () => ({ complete: true, naturalWidth: 1 }),
      () => {
        const { container } = render(<Image src="/card.jpg" alt="Charizard" />);

        const image = screen.getByAltText("Charizard");
        expect(image.className).toContain("opacity-100");
        expect(image.className).not.toContain("opacity-0");
        expect(container.querySelector(".animate-pulse")).toBeNull();
      },
    );
  });

  it("keeps the skeleton for an image that is still downloading at mount", () => {
    // An incomplete <img> must stay covered by the skeleton until it actually loads.
    withStubbedImageState(
      () => ({ complete: false, naturalWidth: 0 }),
      () => {
        const { container } = render(<Image src="/card.jpg" alt="Charizard" />);

        const image = screen.getByAltText("Charizard");
        expect(image.className).toContain("opacity-0");
        expect(container.querySelector(".animate-pulse")).toBeTruthy();

        fireEvent.load(image);

        expect(screen.getByAltText("Charizard").className).toContain("opacity-100");
        expect(container.querySelector(".animate-pulse")).toBeNull();
      },
    );
  });

  it("falls back when the image errored before hydration attached onError", () => {
    // The primary source completed with zero natural width (a pre-hydration error); the
    // effect must route to the fallback source without ever seeing a synthetic onError.
    withStubbedImageState(
      (href) => (href === "/missing.png" ? { complete: true, naturalWidth: 0 } : { complete: true, naturalWidth: 1 }),
      () => {
        render(<Image src="/missing.png" alt="Charizard" fallbackSrc="/card-back.png" />);

        expect(screen.getByAltText("Charizard").getAttribute("src")).toBe("/card-back.png");
      },
    );
  });

  it("can opt out of the skeleton placeholder", () => {
    const { container } = render(<Image src="/card.jpg" alt="Charizard" skeleton={false} />);

    expect(container.querySelector(".animate-pulse")).toBeNull();
  });

  it("swaps to the fallback source when the primary image fails", () => {
    render(<Image src="/missing.png" alt="Charizard" fallbackSrc="/card-back.png" />);

    fireEvent.error(screen.getByAltText("Charizard"));

    expect(screen.getByAltText("Charizard").getAttribute("src")).toBe("/card-back.png");
  });

  it("renders the fallback node once every source fails", () => {
    render(<Image src="/missing.png" alt="Charizard" fallback={<span>No image</span>} />);

    fireEvent.error(screen.getByAltText("Charizard"));

    expect(screen.getByText("No image")).toBeTruthy();
    expect(screen.queryByAltText("Charizard")).toBeNull();
  });

  it("applies the requested object fit", () => {
    const markup = renderToString(<Image src="/card.jpg" alt="Charizard" fit="contain" />);

    expect(markup).toContain("object-contain");
  });

  it("self-sizes to an intrinsic width and applies rounding when requested", () => {
    const { container } = render(<Image src="/card.jpg" alt="Charizard" width={180} rounded />);

    const wrapper = container.querySelector("span");
    expect(wrapper?.getAttribute("style")).toContain("width: 180px");
    expect(wrapper?.getAttribute("style")).toContain("max-width: 100%");
    expect(wrapper?.className).toContain("rounded-tokenMd");
    expect(screen.getByAltText("Charizard").className).toContain("h-auto");
  });

  it("fills its container by default without an inline width", () => {
    const { container } = render(<Image src="/card.jpg" alt="Charizard" />);

    const wrapper = container.querySelector("span");
    expect(wrapper?.getAttribute("style")).toBeNull();
    expect(wrapper?.className).toContain("h-full");
  });
});

describe("IconRow primitive", () => {
  it("pins the icon, nudges it at the top by default, and lets content shrink", () => {
    const { container } = render(
      <IconRow icon={<svg data-testid="icon" />} data-testid="row">
        <span>Body</span>
      </IconRow>,
    );

    const row = screen.getByTestId("row");
    expect(row.className).toContain("flex");
    expect(row.className).toContain("items-start");

    const iconSlot = container.querySelector('[aria-hidden="true"]');
    expect(iconSlot?.className).toContain("shrink-0");
    expect(iconSlot?.className).toContain("mt-0.5");
    expect(container.querySelector(".min-w-0")?.textContent).toContain("Body");
  });

  it("centers the icon and drops the nudge when aligned center", () => {
    const { container } = render(
      <IconRow icon={<svg />} align="center" data-testid="row">
        <span>Body</span>
      </IconRow>,
    );

    expect(screen.getByTestId("row").className).toContain("items-center");
    expect(container.querySelector('[aria-hidden="true"]')?.className).not.toContain("mt-0.5");
  });
});

describe("EmbeddedProviderSurface primitive", () => {
  it("preserves the EmbeddedProviderSurface provider-tag selectors", () => {
    const tags = ["stripe-connect-account-management", "stripe-connect-account-onboarding"] as const;
    for (const [size, base, responsive] of [
      ["md", 36, 44],
      ["lg", 44, 52],
    ] as const) {
      const { getByTestId, unmount } = render(
        <EmbeddedProviderSurface minHeight={size} data-testid="provider-tags">
          Content
        </EmbeddedProviderSurface>,
      );
      const classes = getByTestId("provider-tags").className;
      for (const tag of tags) {
        expect(classes).toContain(`[&>${tag}]:min-h-[${base}rem]`);
        expect(classes).toContain(`md:[&>${tag}]:min-h-[${responsive}rem]`);
        expect(classes).toContain(`[&>${tag}]:block`);
      }
      unmount();
    }
  });

  it("keeps provider iframes at a usable minimum height", () => {
    const { container } = render(
      <EmbeddedProviderSurface data-testid="provider-surface">
        <iframe title="Provider setup" />
      </EmbeddedProviderSurface>,
    );

    const surface = screen.getByTestId("provider-surface");

    expect(surface.className).toContain("min-h-[36rem]");
    expect(surface.className).toContain("md:min-h-[44rem]");
    expect(surface.className).toContain("[&_iframe]:min-h-[36rem]");
    expect(surface.className).toContain("[&_iframe]:w-full");
    expect(container.querySelector("iframe")).toBeTruthy();
  });
});

describe("LiveRegion primitive", () => {
  it("renders assertive alert regions for urgent messages", () => {
    render(
      <LiveRegion data-testid="live-region">
        <Text>Payment failed</Text>
      </LiveRegion>,
    );

    const region = screen.getByTestId("live-region");
    expect(region.getAttribute("role")).toBe("alert");
    expect(region.getAttribute("aria-live")).toBe("assertive");
    expect(region.getAttribute("aria-atomic")).toBe("true");
  });

  it("renders polite status regions for non-blocking updates", () => {
    render(<LiveRegion politeness="polite">Saved</LiveRegion>);

    const region = screen.getByRole("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
  });
});

describe("Grid templateColumns", () => {
  it("applies explicit tracks via inline style and merges incoming style", () => {
    const { container } = render(
      <Grid templateColumns="minmax(0,1fr) auto" style={{ rowGap: "8px" }} data-testid="grid">
        <span>content</span>
      </Grid>,
    );

    const grid = screen.getByTestId("grid");
    expect(grid.className).toContain("grid");
    expect(grid.getAttribute("style")).toContain("grid-template-columns: minmax(0,1fr) auto");
    expect(grid.getAttribute("style")).toContain("row-gap: 8px");
    expect(grid.className).not.toContain("grid-cols-1");
  });

  it("stacks below a breakpoint and only resolves tracks above it", () => {
    const markup = renderToString(
      <Grid templateColumns="auto minmax(0,1fr) auto" stackUntil="md" gap={4}>
        <span>content</span>
      </Grid>,
    );

    expect(markup).toContain("min-w-0 md:items-start");
    expect(markup).toContain("md:[grid-template-columns:var(--grid-template-columns-md)]");
    expect(markup).toContain("--grid-template-columns-md:auto minmax(0,1fr) auto");
    expect(markup).not.toContain("gridTemplateColumns");
  });
});

describe("Center axis control", () => {
  it("centers on both axes by default and respects single-axis options", () => {
    render(
      <div>
        <Center data-testid="center-both">A</Center>
        <Center axis="horizontal" data-testid="center-x">
          B
        </Center>
        <Center axis="vertical" data-testid="center-y">
          C
        </Center>
      </div>,
    );

    expect(screen.getByTestId("center-both").className).toContain("items-center");
    expect(screen.getByTestId("center-both").className).toContain("justify-center");
    expect(screen.getByTestId("center-x").className).toContain("justify-center");
    expect(screen.getByTestId("center-x").className).not.toContain("items-center");
    expect(screen.getByTestId("center-y").className).toContain("items-center");
    expect(screen.getByTestId("center-y").className).not.toContain("justify-center");
  });
});

describe("Typography polish", () => {
  it("balances heading line lengths when requested", () => {
    render(
      <Heading balance level={2}>
        A long marketing headline that should balance
      </Heading>,
    );

    const heading = screen.getByRole("heading", { level: 2 });
    expect(heading.className).toContain("text-balance");
  });

  it("does not balance headings by default", () => {
    render(<Heading level={2}>Plain heading</Heading>);

    expect(screen.getByRole("heading", { level: 2 }).className).not.toContain("text-balance");
  });

  it("clamps Text to the requested number of lines", () => {
    render(
      <Text lineClamp={3} data-testid="clamped">
        Multi-line description that overflows after three lines.
      </Text>,
    );

    expect(screen.getByTestId("clamped").className).toContain("line-clamp-3");
  });
});

describe("Single numeric-input engine — no bare native number spinners (#3846)", () => {
  it("CurrencyInput builds on the Base UI Number Field: the visible control is type=text with role=spinbutton", () => {
    const markup = renderToString(
      <ChaseRoot>
        <CurrencyInput
          label="Amount"
          currencyCode="USD"
          currencyAccessibleDescription="Amount in US dollars."
          decrementLabel="Decrease amount"
          incrementLabel="Increase amount"
        />
      </ChaseRoot>,
    );

    // Base UI's NumberField.Input renders a text input with role="spinbutton" —
    // the visible, interactive control never has type="number", so there is no
    // wheel-scrub, no native "e"/"+" grammar, and no OS-native spinner chevron
    // to suppress. Base UI's Root also renders one companion `type="number"`
    // input for native HTML form constraint validation (min/max/step/required);
    // it is unconditionally `aria-hidden` and `tabindex="-1"` — never focusable,
    // never rendered to assistive tech, never the element a user interacts with.
    expect(markup).toContain('role="spinbutton"');
    expect(markup).toContain('type="text"');
    expect(markup).toMatch(/aria-hidden="true"[^>]*type="number"|type="number"[^>]*aria-hidden="true"/);
  });
});

describe("Single-deferred-total totals model (#1853)", () => {
  it("renders one deferred total with a single caption and the canonical quiet style", () => {
    const markup = renderToString(
      <CheckoutTotals
        lines={[{ label: "Shipping & tax", value: "Calculated at checkout", muted: true }]}
        totalLabel="Estimated total"
        total="$42.00"
        totalCaption="Final total confirmed at checkout"
        deferred
      />,
    );

    // The deferral statement appears exactly once.
    expect(markup.match(/Final total confirmed at checkout/g)).toHaveLength(1);
    expect(markup).toContain("Estimated total");
    // The deferred total drops the bold charge emphasis for the quiet tertiary style.
    expect(markup).toContain("text-tertiary");
    expect(markup).not.toContain("text-xl font-bold");
  });

  it("renders a firm total in the bold charge style when not deferred", () => {
    const markup = renderToString(
      <CheckoutTotals lines={[{ label: "Subtotal", value: "$40.00" }]} totalLabel="Payable total" total="$42.00" />,
    );

    expect(markup).toContain("Payable total");
    expect(markup).toContain("font-bold");
  });

  it("threads the deferred model and single caption through PriceBreakdown (pending alias)", () => {
    const markup = renderToString(
      <PriceBreakdown
        lines={[{ label: "Subtotal", value: "Pending", muted: true }]}
        totalLabel="Total"
        total="Pending"
        totalCaption="Secure payment"
        pending
      />,
    );

    expect(markup.match(/Secure payment/g)).toHaveLength(1);
    expect(markup).toContain("text-tertiary");
    expect(markup).not.toContain("font-bold");
  });
});

describe("CheckoutSummaryLineItem indicative pricing (#1853)", () => {
  it("prefixes an indicative price with `from` and keeps the tabular-nums slot", () => {
    const markup = renderToString(
      <CheckoutSummaryLineItem item={{ id: "1", title: "Charizard", price: "$120.00", priceState: "indicative" }} />,
    );

    expect(markup).toContain("from");
    expect(markup).toContain("$120.00");
    expect(markup).toContain("tabular-nums");
  });

  it("shows a single quiet `Priced at checkout` state for a deferred line and ignores price", () => {
    const markup = renderToString(
      <CheckoutSummaryLineItem item={{ id: "2", title: "Blastoise", price: "$99.00", priceState: "deferred" }} />,
    );

    expect(markup).toContain("Priced at checkout");
    expect(markup).not.toContain("$99.00");
    expect(markup).toContain("text-tertiary");
  });

  it("renders an exact price with no `from` prefix by default", () => {
    const markup = renderToString(<CheckoutSummaryLineItem item={{ id: "3", title: "Venusaur", price: "$80.00" }} />);

    expect(markup).toContain("$80.00");
    expect(markup).not.toContain(">from<");
  });

  it("routes a present image through the Image primitive with lazy loading", () => {
    const markup = renderToString(
      <CheckoutSummaryLineItem item={{ id: "4", title: "Mewtwo", image: { src: "/card.jpg", alt: "Mewtwo card" } }} />,
    );

    expect(markup).toContain('loading="lazy"');
    expect(markup).toContain('alt="Mewtwo card"');
  });

  it("renders a designed placeholder, not a blank square, when no image is supplied", () => {
    const { container } = render(<CheckoutSummaryLineItem item={{ id: "5", title: "No art" }} />);

    // The placeholder uses a decorative icon rather than an empty box.
    expect(container.querySelector('[aria-hidden="true"] svg')).toBeTruthy();
  });
});

describe("CheckoutSummaryLineItem money-only mono value (#7183)", () => {
  it("renders an exact price value alone in font-mono tabular-nums, never on the shared wrapper", () => {
    const { container } = render(<CheckoutSummaryLineItem item={{ id: "6", title: "Exact card", price: "$120.00" }} />);

    const monoElements = container.querySelectorAll(".font-mono");
    expect(monoElements).toHaveLength(1);
    const [valueElement] = monoElements;
    expect(valueElement.tagName).toBe("SPAN");
    expect(valueElement.textContent).toBe("$120.00");
    expect(valueElement.className).toContain("tabular-nums");
  });

  it("keeps the `from` prefix out of the mono value element for an indicative price", () => {
    const { container } = render(
      <CheckoutSummaryLineItem
        item={{ id: "7", title: "Indicative card", price: "$45.00", priceState: "indicative" }}
      />,
    );

    const monoElements = container.querySelectorAll(".font-mono");
    expect(monoElements).toHaveLength(1);
    const [valueElement] = monoElements;
    expect(valueElement.textContent).toBe("$45.00");
    expect(valueElement.textContent).not.toContain("from");
    expect(screen.getByText("from").className).not.toContain("font-mono");
  });

  it("renders no mono value element for a deferred price", () => {
    const { container } = render(
      <CheckoutSummaryLineItem item={{ id: "8", title: "Deferred card", price: "$1.00", priceState: "deferred" }} />,
    );

    expect(container.querySelectorAll(".font-mono")).toHaveLength(0);
    expect(screen.getByText("Priced at checkout").className).not.toContain("font-mono");
  });

  it("does not let the mono value treatment leak into the panel status badge, line title, or facts", () => {
    const { container } = render(
      <CheckoutSummaryPanel
        title="Order summary"
        status="Handoff recorded"
        items={[{ id: "9", title: "Line title", facts: ["Fact one"], price: "$10.00" }]}
        totals={[]}
        totalLabel="Total"
        total="$25.00"
      />,
    );

    const monoElements = container.querySelectorAll(".font-mono");
    expect(monoElements).toHaveLength(1);
    expect(monoElements[0].textContent).toBe("$10.00");
    expect(screen.getByText("Handoff recorded").className).not.toContain("font-mono");
    expect(screen.getByText("Line title").className).not.toContain("font-mono");
    expect(screen.getByText("Fact one").className).not.toContain("font-mono");
  });
});
