import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act, createRef, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import tailwindConfig from "../../../../tailwind.config";
import { Button, SegmentedControl } from "../components/actions";
import { Card } from "../components/data-display";
import { CheckoutConfirmationPanel, CheckoutStateNotice, CheckoutSummaryPanel } from "../components/checkout";
import { Badge, Banner, LoadingSpinner, ProgressiveDisclosure, Rating } from "../components/feedback";
import { Icon, type IconName } from "../icons";
import { Checkbox, CurrencyInput, NativeSelect, PasswordInput, TextInput } from "../components/forms";
import { resolveChaseMotion } from "../motion/config";
import { ChaseSetsLogo, chaseSetsLogoSvg } from "../brand/chase-sets-logo";
import { MarketStatusBadge, MarketplaceProductCard, ProductCard } from "../patterns/app-shells";
import { AutoGrid, Box, FlexItem, Stack, Surface } from "../primitives/layout";
import { LinkText, Text } from "../primitives/typography";
import { ChaseRoot, useChaseMotion } from "../theme/provider";
import { chaseTheme, resolveThemeOverrideStyle, type SpaceToken } from "../theme/tokens";
import { resolveResponsiveClass } from "../utils/system";

const expectedSpacingTokens = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] satisfies SpaceToken[];

describe("6110 accessible compositions", () => {
  it("6110 numeric label ownership preserves client form, refs, conversion and state", async () => {
    const amount = createRef<HTMLInputElement>();
    const onAmount = vi.fn();
    const fixture = (disabled: boolean, readOnly: boolean) => (
      <ChaseRoot>
        <form id="6110-order" />
        <CurrencyInput
          ref={amount}
          label="Unit price"
          aria-label="Price in US dollars"
          currencyCode="USD"
          name="price"
          form="6110-order"
          value="2.50"
          onValueChange={onAmount}
          disabled={disabled}
          readOnly={readOnly}
          required
        />
      </ChaseRoot>
    );
    const view = render(fixture(false, false));
    expect(amount.current).toBe(screen.getByRole("spinbutton", { name: "Unit price" }));
    expect(amount.current!.getAttribute("aria-label")).toBe("Price in US dollars");
    expect(new FormData(document.getElementById("6110-order") as HTMLFormElement).get("price")).toBe("2.5");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Increase amount" }));
    expect(onAmount).toHaveBeenLastCalledWith("2.51");
    for (const [disabled, readOnly] of [
      [true, false],
      [false, true],
    ]) {
      view.rerender(fixture(disabled!, readOnly!));
      expect(amount.current!.disabled).toBe(disabled);
      expect(amount.current!.readOnly).toBe(readOnly);
      expect(amount.current!.required).toBe(true);
      expectReferences(view.container);
    }
  });

  function expectReferences(container: HTMLElement) {
    const owners = Array.from(container.querySelectorAll("[id]"));
    expect(new Set(owners.map((owner) => owner.id)).size).toBe(owners.length);
    for (const element of container.querySelectorAll("*")) {
      for (const attribute of [
        "for",
        "form",
        "list",
        "headers",
        "itemref",
        "popovertarget",
        "commandfor",
        "aria-labelledby",
        "aria-describedby",
        "aria-controls",
        "aria-owns",
        "aria-activedescendant",
        "aria-details",
        "aria-errormessage",
        "aria-flowto",
      ]) {
        for (const id of element.getAttribute(attribute)?.trim().split(/\s+/).filter(Boolean) ?? []) {
          expect(
            owners.filter((owner) => owner.id === id),
            `${element.tagName}[${attribute}=${id}]`,
          ).toHaveLength(1);
        }
      }
    }
  }

  function renderPhase(ui: ReactNode, phase: "SSR" | "client") {
    const container = document.createElement("div");
    document.body.append(container);
    if (phase === "SSR") {
      container.innerHTML = renderToString(<ChaseRoot>{ui}</ChaseRoot>);
      return { container, dispose: () => container.remove() };
    }
    const view = render(<ChaseRoot>{ui}</ChaseRoot>, { container });
    return {
      container,
      dispose: () => {
        view.unmount();
        container.remove();
      },
    };
  }

  for (const phase of ["SSR", "client"] as const) {
    it(`6110 disclosure heading level: default h3 and contextual h2 ${phase}`, () => {
      const view = renderPhase(
        <>
          <ProgressiveDisclosure title="Shipping defaults" defaultOpen>
            Default content
          </ProgressiveDisclosure>
          <ProgressiveDisclosure title="Choose packaging" headingLevel={2} defaultOpen>
            Packaging content
          </ProgressiveDisclosure>
        </>,
        phase,
      );
      try {
        const { container } = view;
        for (const [name, level] of [
          ["Shipping defaults", 3],
          ["Choose packaging", 2],
        ] as const) {
          const heading = within(container).getByRole("heading", { level, name });
          const trigger = within(heading).getByRole("button", { name });
          expect(trigger.parentElement).toBe(heading);
          expect(heading.tagName).toBe(`H${level}`);
          expect(heading.hasAttribute("aria-level")).toBe(false);
          const panel = within(container).getByRole("region", { name });
          expect(panel.getAttribute("aria-labelledby")).toBe(trigger.id);
        }
        expect(container.querySelectorAll("h2")).toHaveLength(1);
        expect(container.querySelectorAll("h3")).toHaveLength(1);
        expect(container.querySelectorAll("[headinglevel]")).toHaveLength(0);
        expectReferences(container);
      } finally {
        view.dispose();
      }
    });

    for (const idKind of ["generated", "explicit"] as const) {
      it(`6110 numeric label ownership: ${idKind} ${phase}`, () => {
        const props = {
          id: idKind === "explicit" ? "6110-quantity" : undefined,
          label: "Available quantity",
          description: "Enter the available amount",
          error: "Review this amount",
          status: "Not yet saved",
          counter: "One amount",
          required: true,
          name: "amount",
          form: "6110-form",
        };
        const view = renderPhase(
          <>
            <form id="6110-form" />
            <CurrencyInput
              {...props}
              currencyCode="USD"
              defaultValue="2.00"
              currencyAccessibleDescription="US dollars"
            />
          </>,
          phase,
        );
        try {
          const { container } = view;
          const labels = container.querySelectorAll<HTMLLabelElement>("label[for]");
          expect(labels).toHaveLength(1);
          const owners = Array.from(container.querySelectorAll("[id]")).filter(
            (element) => element.id === labels[0]!.htmlFor,
          );
          const input = within(container).getByRole("spinbutton") as HTMLInputElement;
          const steppers = within(container).getAllByRole("button");
          expect(
            {
              labelOwners: owners.map((owner) => owner === input),
              stepperOwners: steppers.map((stepper) =>
                Array.from(container.querySelectorAll("[id]"))
                  .filter((owner) => owner.id === stepper.getAttribute("aria-controls"))
                  .map((owner) => owner === input),
              ),
            },
            "label and both steppers must resolve to the same unique input",
          ).toEqual({
            labelOwners: [true],
            stepperOwners: [[true], [true]],
          });
          expect(within(container).getByRole("spinbutton", { name: "Available quantity" })).toBe(input);
          expect(owners[0]).toBe(input);
          expect(input.tagName).toBe("INPUT");
          expect(input.type).not.toBe("hidden");
          expect(input.required).toBe(true);
          expect(input.getAttribute("aria-invalid")).toBe("true");
          const descriptions = input
            .getAttribute("aria-describedby")!
            .split(/\s+/)
            .map((id) => Array.from(container.querySelectorAll("[id]")).find((owner) => owner.id === id)?.textContent)
            .join(" ");
          for (const text of [props.description, props.error, props.status, props.counter, "US dollars"])
            expect(descriptions).toContain(text);
          expect(steppers).toHaveLength(2);
          for (const stepper of steppers) expect(stepper.getAttribute("aria-controls")).toBe(input.id);
          expectReferences(container);
        } finally {
          view.dispose();
        }
      });
    }

    it(`6110 panel names: sibling disclosures ${phase}`, () => {
      const onDisclosureChange = vi.fn();
      const view = renderPhase(
        <>
          <ProgressiveDisclosure data-testid="6110-disclosure" title="Delivery instructions" defaultOpen>
            Delivery content
          </ProgressiveDisclosure>
          <ProgressiveDisclosure
            data-testid="6110-disclosure-sibling"
            title="Packing instructions"
            open={false}
            onOpenChange={onDisclosureChange}
          >
            Packing content
          </ProgressiveDisclosure>
        </>,
        phase,
      );
      try {
        const { container } = view;
        for (const id of ["6110-disclosure", "6110-disclosure-sibling"]) {
          expect(within(container).getByTestId(id).getAttribute("role"), `${id} is not a landmark`).toBe("group");
        }
        const regions = Array.from(container.querySelectorAll('[role="region"]'));
        expect(regions).toHaveLength(2);
        const names = [];
        for (const panel of regions) {
          const trigger = Array.from(container.querySelectorAll("button")).find(
            (element) => element.id === panel.getAttribute("aria-labelledby"),
          );
          expect(trigger, "each panel is named by its own trigger").toBeTruthy();
          expect(trigger!.parentElement?.parentElement?.contains(panel)).toBe(true);
          names.push(trigger!.textContent);
          if (trigger!.getAttribute("aria-expanded") === "true")
            expect(trigger!.getAttribute("aria-controls")).toBe(panel.id);
        }
        expect(new Set(names).size).toBe(names.length);
        expectReferences(container);
        if (phase === "client") {
          const controlled = within(within(container).getByTestId("6110-disclosure-sibling")).getByRole("button", {
            name: "Packing instructions",
          });
          fireEvent.click(controlled);
          expect(controlled.getAttribute("aria-expanded")).toBe("false");
          expect(onDisclosureChange).toHaveBeenCalledWith(true);
          const disclosure = within(container).getByTestId("6110-disclosure");
          const trigger = within(disclosure).getByRole("button", { name: "Delivery instructions" });
          fireEvent.click(trigger);
          expect(trigger.getAttribute("aria-expanded")).toBe("false");
          fireEvent.click(trigger);
          expect(trigger.getAttribute("aria-expanded")).toBe("true");
          expectReferences(container);
        }
      } finally {
        view.dispose();
      }
    });

    it(`6110 panel labels disambiguate same-titled disclosures without changing defaults ${phase}`, () => {
      const view = renderPhase(
        <>
          <ProgressiveDisclosure title="Advanced controls" panelLabel="Goal alpha advanced controls" defaultOpen>
            Alpha content
          </ProgressiveDisclosure>
          <ProgressiveDisclosure title="Advanced controls" panelLabel="Goal beta advanced controls" defaultOpen>
            Beta content
          </ProgressiveDisclosure>
          <ProgressiveDisclosure title="Default naming" defaultOpen>
            Default content
          </ProgressiveDisclosure>
        </>,
        phase,
      );
      try {
        const { container } = view;
        expect(within(container).getByRole("region", { name: "Goal alpha advanced controls" })).toBeTruthy();
        expect(within(container).getByRole("region", { name: "Goal beta advanced controls" })).toBeTruthy();
        const labeledPanels = [
          within(container).getByRole("region", { name: "Goal alpha advanced controls" }),
          within(container).getByRole("region", { name: "Goal beta advanced controls" }),
        ];
        for (const panel of labeledPanels) {
          expect(panel.getAttribute("aria-label")).toBeTruthy();
          expect(panel.hasAttribute("aria-labelledby")).toBe(false);
        }
        const defaultTrigger = within(container).getByRole("button", { name: "Default naming" });
        const defaultPanel = within(container).getByRole("region", { name: "Default naming" });
        expect(defaultPanel.getAttribute("aria-labelledby")).toBe(defaultTrigger.id);
      } finally {
        view.dispose();
      }
    });
  }
});

describe("composed Surface treatments", () => {
  it.each([
    { name: "Banner", ui: <Banner title="Notice" />, fill: "bg-info-soft" },
    { name: "CheckoutStateNotice", ui: <CheckoutStateNotice title="Notice" />, fill: "bg-info-soft" },
    { name: "CheckoutConfirmationPanel", ui: <CheckoutConfirmationPanel title="Confirmed" />, fill: "bg-success-soft" },
    {
      name: "CheckoutSummaryPanel",
      ui: <CheckoutSummaryPanel title="Summary" totals={[]} totalLabel="Total" total="$10" />,
      fill: "bg-surface-2",
    },
  ])("renders $name as tinted furniture", ({ ui, fill }) => {
    const { container } = render(ui);
    const classes = container.firstElementChild?.className.split(" ");
    expect(classes).toContain(fill);
    expect(classes).not.toContain("surface-border");
    expect(classes?.some((value) => /^(border|shadow|ds-glass)/.test(value))).toBe(false);
  });
});

function MotionStatus() {
  const motionSettings = useChaseMotion();

  return (
    <div>
      <span>{motionSettings.reducedMotion ? "reduced" : "full"}</span>
      <span>{motionSettings.reducedMotionSetting}</span>
    </div>
  );
}

function mockReducedMotionPreference(matches: boolean) {
  const previousMatchMedia = window.matchMedia;
  const mediaQueryList = {
    matches,
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  } as MediaQueryList;

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn(() => mediaQueryList),
  });

  return () => {
    if (previousMatchMedia) {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: previousMatchMedia,
      });
      return;
    }

    Reflect.deleteProperty(window, "matchMedia");
  };
}

describe("design system components", () => {
  const marketplaceNav = [{ key: "browse", label: "Browse", icon: "search" as const }];

  it("keeps the TypeScript theme contract aligned to CSS variables", () => {
    expect(chaseTheme.colors.brandPrimary).toBe("var(--primary)");
    expect(chaseTheme.colors.accent).toBe("var(--primary)");
    expect(chaseTheme.colors.danger).toBe("var(--danger)");
    expect(chaseTheme.colors.dangerSoft).toBe("var(--danger-soft)");
    expect(chaseTheme.typography.body).toContain("--body-font");
    expect(chaseTheme.typography.body).toContain("IBM Plex Sans");
    expect(chaseTheme.typography.fontSize["2xs"]).toBe("var(--font-size-2xs, 0.6875rem)");
    expect(chaseTheme.typography.lineHeight.display).toBe("var(--line-height-display, 1.15)");
    expect(chaseTheme.typography.letterSpacing.label).toBe("var(--letter-spacing-label, 0)");
    expect(chaseTheme.radius.md).toBe("var(--radius, 0.5rem)");
    expect(chaseTheme.radius.full).toBe("var(--radius-full, 9999px)");
    expect(chaseTheme.borderWidth.lg).toBe("var(--border-width-lg, 4px)");
    expect(chaseTheme.opacity.disabled).toBe("var(--opacity-disabled, 0.5)");
    expect(chaseTheme.spacing[4]).toBe("var(--space-4)");
    expect(expectedSpacingTokens).toHaveLength(13);
    expect(chaseTheme.motion.base).toBe("var(--motion-base, 150ms)");
    expect(chaseTheme.colors.successHover).toBe("var(--success-hover)");
    expect(chaseTheme.colors.warningActive).toBe("var(--warning-active)");
    expect(chaseTheme.colors.dangerHover).toBe("var(--danger-hover)");
    expect(chaseTheme.colors.infoContrast).toBe("var(--info-contrast)");
    expect(chaseTheme.colors.trust).toBe("var(--trust)");
    expect(chaseTheme.colors.deal).toBe("var(--deal)");
    expect(chaseTheme.colors.rating).toBe("var(--rating)");
    expect(chaseTheme.colors.ratingSoft).toBe("var(--rating-soft)");
    expect(chaseTheme.colors.overlay).toBe("var(--overlay)");
    expect(chaseTheme.colors.surfaceLine).toBe("var(--surface-line)");
    expect(chaseTheme.colors).not.toHaveProperty("cyan");
    expect(chaseTheme.colors).not.toHaveProperty("indigo");
    expect(chaseTheme.colors).not.toHaveProperty("glowAccent");
  });

  it("resolves default motion from the canonical CSS variable contract", () => {
    const motion = resolveChaseMotion();

    expect(motion.durations.fast).toBe(0.12);
    expect(motion.durations.base).toBe(0.15);
    expect(motion.durations.slow).toBe(0.24);
  });

  it("only injects explicit theme overrides for scoped runtime styles", () => {
    const style = resolveThemeOverrideStyle({
      typography: {
        body: "Instrument Sans",
        fontSize: {
          "2xs": "0.7rem",
        },
      },
      spacing: {
        4: "1.125rem",
      },
    });

    expect(style?.["--font-body" as never]).toBe("Instrument Sans");
    expect(style?.["--space-4" as never]).toBe("1.125rem");
    expect(style?.["--font-size-2xs" as never]).toBe("0.7rem");
    expect(style?.["--font-size-xs" as never]).toBeUndefined();
    expect(style?.["--color-background" as never]).toBeUndefined();
  });

  it("renders safely on the server", () => {
    const markup = renderToString(
      <ChaseRoot>
        <Button>Ship it</Button>
      </ChaseRoot>,
    );

    expect(markup).toContain("data-chase-theme");
    expect(markup).toContain('data-color-mode="system"');
    expect(markup).toContain("Ship it");
  });

  it("supports explicit reduced motion policy overrides", () => {
    render(
      <ChaseRoot reducedMotion="always">
        <MotionStatus />
      </ChaseRoot>,
    );

    expect(screen.getByText("reduced")).toBeTruthy();
    expect(screen.getByText("always")).toBeTruthy();
  });

  it("resolves the user reduced motion policy from matchMedia", async () => {
    const restoreMatchMedia = mockReducedMotionPreference(true);

    try {
      render(
        <ChaseRoot>
          <MotionStatus />
        </ChaseRoot>,
      );

      expect(await screen.findByText("reduced")).toBeTruthy();
      expect(screen.getByText("user")).toBeTruthy();
    } finally {
      restoreMatchMedia();
    }
  });

  it("hydrates reduced-motion user preference without a data attribute mismatch", async () => {
    const restoreMatchMedia = mockReducedMotionPreference(true);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const markup = renderToString(
      <ChaseRoot>
        <MotionStatus />
      </ChaseRoot>,
    );
    const container = document.createElement("div");
    let root: Root | undefined;

    expect(markup).toContain('data-reduced-motion="false"');

    container.innerHTML = markup;
    document.body.appendChild(container);

    try {
      await act(async () => {
        root = hydrateRoot(
          container,
          <ChaseRoot>
            <MotionStatus />
          </ChaseRoot>,
        );
      });

      expect(
        consoleError.mock.calls.some((call) =>
          call.some((entry) => {
            const message = String(entry).toLowerCase();

            return message.includes("data-reduced-motion") || message.includes("hydration");
          }),
        ),
      ).toBe(false);

      await waitFor(() => {
        expect(container.querySelector("[data-reduced-motion]")?.getAttribute("data-reduced-motion")).toBe("true");
      });
      expect(within(container).getByText("reduced")).toBeTruthy();
    } finally {
      await act(async () => {
        root?.unmount();
      });
      container.remove();
      consoleError.mockRestore();
      restoreMatchMedia();
    }
  });

  it("exposes LoadingSpinner updates as status text", () => {
    render(<LoadingSpinner label="Refreshing inventory" />);

    const status = screen.getByRole("status");

    expect(status.textContent).toBe("Refreshing inventory");
    expect(status.getAttribute("aria-live")).toBe("polite");
  });

  it("uses shared control sizing for comparable controls", () => {
    const markup = renderToString(
      <ChaseRoot>
        <div>
          <TextInput label="Name" />
          <PasswordInput label="Password" />
          <NativeSelect label="Native select" items={[{ value: "one", label: "One" }]} />
          <CurrencyInput label="Price" currencyCode="USD" />
          <Button>Action</Button>
          <SegmentedControl
            value="table"
            items={[
              { value: "table", label: "Table" },
              { value: "cards", label: "Cards" },
            ]}
          />
        </div>
      </ChaseRoot>,
    );

    expect(markup).toContain("min-h-[var(--control-md-height)]");
    expect(markup).toContain("px-[var(--control-md-px)]");
    expect(markup).toContain("py-[var(--control-md-py)]");
    expect(markup).toContain("min-h-[var(--control-sm-height)]");
    expect(markup).toContain("min-w-[var(--control-sm-height)]");
    expect(markup).toContain("min-w-[var(--control-md-height)]");
    expect(markup).not.toContain("touch-target");
    expect(markup).not.toContain("px-4 py-2.5");
  });

  it("uses density-aware control variables in compact mode", () => {
    const markup = renderToString(
      <ChaseRoot density="compact">
        <div>
          <TextInput label="Name" />
          <Button>Action</Button>
        </div>
      </ChaseRoot>,
    );

    expect(markup).toContain('data-density="compact"');
    expect(markup).toContain("min-h-[var(--control-md-height)]");
    expect(markup).toContain("px-[var(--control-md-px)]");
  });

  it("uses inset-only shells for compound controls", () => {
    const markup = renderToString(
      <ChaseRoot>
        <div>
          <CurrencyInput label="Price" currencyCode="USD" />
        </div>
      </ChaseRoot>,
    );

    expect(markup).toContain("p-[var(--control-compound-inset)]");
    expect(markup).not.toContain(" p-0");
    expect(markup).not.toContain("py-[var(--control-md-py)]");
  });

  it("maps Banner tone to live-region semantics", () => {
    render(
      <ChaseRoot>
        <Banner tone="danger" title="Payment failed" description="Update the card." />
        <Banner tone="info" title="Sync queued" />
      </ChaseRoot>,
    );

    const alert = screen.getByRole("alert");
    const status = screen.getByRole("status");

    expect(alert.textContent).toContain("Payment failed");
    expect(alert.getAttribute("aria-live")).toBe("assertive");
    expect(status.textContent).toContain("Sync queued");
    expect(status.getAttribute("aria-live")).toBe("polite");
  });

  it("updates checkbox state through user interaction", async () => {
    const user = userEvent.setup();
    const onCheckedChange = vi.fn();

    render(
      <ChaseRoot>
        <Checkbox label="Accept terms" onCheckedChange={onCheckedChange} />
      </ChaseRoot>,
    );

    await user.click(screen.getByRole("checkbox", { name: "Accept terms" }));

    expect(onCheckedChange).toHaveBeenCalledWith(true);
  });

  it("keeps icon-bearing segmented controls above the active pill with inherited state color", () => {
    render(
      <ChaseRoot>
        <SegmentedControl
          label="Choose intent"
          items={[
            { value: "sell", label: "Sell", icon: "store" },
            { value: "buy", label: "Buy", icon: "cart" },
            { value: "both", label: "Both", icon: "users" },
          ]}
          value="sell"
        />
      </ChaseRoot>,
    );

    const group = screen.getByRole("radiogroup", { name: "Choose intent" });
    const selected = within(group).getByRole("radio", { name: "Sell" });
    const inactive = within(group).getByRole("radio", { name: "Buy" });
    const foreground = selected.querySelector("span.relative.z-10");
    const icon = selected.querySelector("svg")?.parentElement;
    const inactiveIcon = inactive.querySelector("svg")?.parentElement;

    expect(screen.queryByRole("tablist")).toBeNull();
    expect(selected.getAttribute("aria-checked")).toBe("true");
    expect(selected.className).toContain("text-accent");
    expect(inactive.getAttribute("aria-checked")).toBe("false");
    expect(inactive.className).toContain("text-secondary");
    expect(foreground?.className).toContain("inline-flex");
    expect(icon?.className).toContain("text-current");
    expect(inactiveIcon?.className).toContain("text-current");
    expect(foreground?.contains(icon ?? null)).toBe(true);
  });

  it("renders the Chase Sets logo", () => {
    const logoMarkup = renderToString(<ChaseSetsLogo title="Chase Sets logo" />);

    expect(chaseSetsLogoSvg).toContain("logoGradient");
    expect(chaseSetsLogoSvg).toContain("#a38132");
    expect(chaseSetsLogoSvg).toContain("prefers-color-scheme: dark");
    expect(logoMarkup).toContain('role="img"');
    expect(logoMarkup).toContain("Chase Sets logo");
    expect(logoMarkup).toContain("var(--chase-logo-mid, #a38132)");
  });

  it("renders market status badges", () => {
    const statusMarkup = renderToString(<MarketStatusBadge status="marketOnly" />);

    expect(statusMarkup).toContain("Market only");
  });

  it("resolves responsive classes from maps", () => {
    const result = resolveResponsiveClass(
      { base: "row", md: "column" },
      {
        row: {
          base: "flex-row",
          sm: "sm:flex-row",
          md: "md:flex-row",
          lg: "lg:flex-row",
          xl: "xl:flex-row",
          "2xl": "2xl:flex-row",
        },
        column: {
          base: "flex-col",
          sm: "sm:flex-col",
          md: "md:flex-col",
          lg: "lg:flex-col",
          xl: "xl:flex-col",
          "2xl": "2xl:flex-col",
        },
      },
    );

    expect(result).toContain("flex-row");
    expect(result).toContain("md:flex-col");
  });

  it("renders responsive spacing props on layout primitives", () => {
    const markup = renderToString(
      <ChaseRoot>
        <Box
          padding={{ base: 3, md: 6 }}
          paddingX={{ base: 2, lg: 4 }}
          paddingY={{ base: 1, sm: 3 }}
          gap={{ base: 2, xl: 5 }}
        >
          Box content
        </Box>
        <Stack gap={{ base: 1, md: 4 }}>
          <span>Stack content</span>
        </Stack>
        <Surface padding={{ base: 4, md: 8 }} gap={{ base: 2, lg: 6 }}>
          Surface content
        </Surface>
      </ChaseRoot>,
    );

    expect(markup).toContain("p-3");
    expect(markup).toContain("md:p-6");
    expect(markup).toContain("px-2");
    expect(markup).toContain("lg:px-4");
    expect(markup).toContain("py-1");
    expect(markup).toContain("sm:py-3");
    expect(markup).toContain("gap-2");
    expect(markup).toContain("xl:gap-5");
    expect(markup).toContain("gap-1");
    expect(markup).toContain("md:gap-4");
    expect(markup).toContain("p-4");
    expect(markup).toContain("md:p-8");
    expect(markup).toContain("lg:gap-6");
  });

  it("renders Text size as a responsive prop with breakpoint-prefixed classes", () => {
    const markup = renderToString(
      <Text size={{ base: "sm", sm: "md", md: "lg", lg: "2xs", xl: "xs", "2xl": "3xs" }}>Responsive text</Text>,
    );

    expect(markup).toContain("text-sm");
    expect(markup).toContain("sm:text-base");
    expect(markup).toContain("md:text-lg");
    expect(markup).toContain("lg:text-2xs");
    expect(markup).toContain("xl:text-xs");
    expect(markup).toContain("2xl:text-3xs");
  });

  it("preserves scalar Text size class output", () => {
    const scalarMarkup = renderToString(<Text size="lg">Scalar text</Text>);
    expect(scalarMarkup).toContain('class="leading-relaxed text-lg text-foreground font-normal"');
    expect(scalarMarkup).not.toContain("sm:text-lg");

    const defaultMarkup = renderToString(<Text>Default text</Text>);
    expect(defaultMarkup).toContain('class="leading-relaxed text-base text-foreground font-normal"');
  });

  it("renders FlexItem minWidth as a responsive prop with breakpoint-prefixed classes", () => {
    const markup = renderToString(<FlexItem minWidth={{ base: "none", md: "control" }}>Item</FlexItem>);

    expect(markup).toContain("md:min-w-[14rem]");
  });

  it("preserves scalar FlexItem minWidth class output", () => {
    const controlMarkup = renderToString(<FlexItem minWidth="control">Item</FlexItem>);
    expect(controlMarkup).toContain('class="max-w-full min-w-[14rem]"');

    const noneMarkup = renderToString(<FlexItem minWidth="none">Item</FlexItem>);
    expect(noneMarkup).toContain('class="max-w-full"');

    const defaultMarkup = renderToString(<FlexItem>Item</FlexItem>);
    expect(defaultMarkup).toContain('class="max-w-full"');
  });

  it("preserves scalar Text truncate class output", () => {
    const truncatedMarkup = renderToString(<Text truncate>Scalar truncate</Text>);
    expect(truncatedMarkup).toContain("truncate");
    expect(truncatedMarkup).not.toContain("md:truncate");

    const untruncatedMarkup = renderToString(<Text truncate={false}>Plain text</Text>);
    expect(untruncatedMarkup).not.toContain("truncate");
  });

  it("scopes Text truncate to a breakpoint, undoing all three truncate properties above it", () => {
    const markup = renderToString(<Text truncate={{ base: true, md: false }}>Breakpoint truncate</Text>);

    expect(markup).toContain("truncate");
    expect(markup).not.toContain("md:truncate");
    expect(markup).toContain("md:overflow-visible");
    expect(markup).toContain("md:text-clip");
    expect(markup).toContain("md:whitespace-normal");
  });

  it("renders FlexItem minWidth 0 to let a truncating child shrink past its content size", () => {
    const markup = renderToString(<FlexItem minWidth="0">Item</FlexItem>);
    expect(markup).toContain('class="max-w-full min-w-0"');
  });

  it("grows LinkText's hit area on coarse pointers only when touchTarget is set", () => {
    const defaultMarkup = renderToString(<LinkText href="/help">Help</LinkText>);
    expect(defaultMarkup).not.toContain("pointer-coarse:min-h-11");

    const touchTargetMarkup = renderToString(
      <LinkText href="/help" touchTarget>
        Help
      </LinkText>,
    );
    expect(touchTargetMarkup).toContain("pointer-coarse:min-h-11");
    expect(touchTargetMarkup).toContain("pointer-coarse:min-w-11");
  });

  it("renders AutoGrid minItemWidth as a responsive prop with breakpoint-prefixed classes", () => {
    const markup = renderToString(<AutoGrid minItemWidth={{ base: "sm", md: "lg" }}>Grid</AutoGrid>);

    expect(markup).toContain("grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]");
    expect(markup).toContain("md:grid-cols-[repeat(auto-fit,minmax(22rem,1fr))]");
  });

  it("preserves scalar AutoGrid minItemWidth class output", () => {
    const mdMarkup = renderToString(<AutoGrid minItemWidth="md">Grid</AutoGrid>);
    expect(mdMarkup).toContain('class="grid grid-cols-[repeat(auto-fit,minmax(18rem,1fr))] gap-4"');

    const defaultMarkup = renderToString(<AutoGrid>Grid</AutoGrid>);
    expect(defaultMarkup).toContain('class="grid grid-cols-[repeat(auto-fit,minmax(18rem,1fr))] gap-4"');
  });

  it("keeps Tailwind spacing keys aligned to SpaceToken CSS variables", () => {
    const spacing = tailwindConfig.theme?.extend?.spacing as Record<string, string> | undefined;

    expect(spacing).toBeDefined();

    for (const token of expectedSpacingTokens) {
      expect(spacing?.[String(token)]).toBe(chaseTheme.spacing[token]);
    }
  });

  it("keeps Tailwind semantic aliases aligned to token CSS variables", () => {
    const colors = tailwindConfig.theme?.extend?.colors as Record<string, string> | undefined;
    const borderRadius = tailwindConfig.theme?.extend?.borderRadius as Record<string, string> | undefined;
    const borderWidth = tailwindConfig.theme?.extend?.borderWidth as Record<string, string> | undefined;
    const opacity = tailwindConfig.theme?.extend?.opacity as Record<string, string> | undefined;

    expect(colors?.["success-soft"]).toBe("var(--color-success-soft)");
    expect(colors?.["warning-hover"]).toBe("var(--color-warning-hover)");
    expect(colors?.["danger-active"]).toBe("var(--color-danger-active)");
    expect(colors?.["info-contrast"]).toBe("var(--color-info-contrast)");
    expect(colors?.trust).toBe("var(--color-trust)");
    expect(colors?.["trust-soft"]).toBe("var(--color-trust-soft)");
    expect(colors?.deal).toBe("var(--color-deal)");
    expect(colors?.["deal-soft"]).toBe("var(--color-deal-soft)");
    expect(colors?.rating).toBe("var(--color-rating)");
    expect(colors?.["rating-soft"]).toBe("var(--color-rating-soft)");
    expect(colors?.overlay).toBe("var(--color-overlay)");
    expect(borderRadius?.tokenFull).toBe("var(--radius-full)");
    expect(borderWidth?.tokenLg).toBe("var(--border-width-lg)");
    expect(opacity?.disabled).toBe("var(--opacity-disabled)");
    expect(opacity?.overlay).toBe("var(--opacity-overlay)");
  });

  it("renders Rating with correct number of stars", () => {
    const markup = renderToString(<Rating value={3} max={5} label="Product rating" />);

    expect(markup).toContain('role="img" aria-label="Product rating: 3 out of 5"');
    // 3 filled stars have fill="currentColor", 2 empty stars do not
    const filledCount = (markup.match(/fill="currentColor"/g) || []).length;
    expect(filledCount).toBe(3);
  });

  it("says a read-only Rating's value to assistive technology", () => {
    render(
      <ChaseRoot>
        <Rating value={4} />
        <Rating value={2} valueText="2 von 5 Sternen" />
      </ChaseRoot>,
    );

    expect(screen.getByRole("img", { name: "Rating: 4 out of 5" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "2 von 5 Sternen" })).toBeTruthy();
  });

  it("renders interactive Rating with radio role", () => {
    render(
      <ChaseRoot>
        <Rating value={3} max={5} interactive label="Rate this" />
      </ChaseRoot>,
    );

    expect(screen.getByRole("radiogroup")).toBeTruthy();
  });

  it("renders progressive disclosure with a visible summary and controlled state", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();

    render(
      <ChaseRoot>
        <ProgressiveDisclosure
          title="Advanced seller controls"
          description="Low-frequency listing constraints stay out of the primary form."
          summary="Limits are not set"
          open={false}
          onOpenChange={onOpenChange}
          tone="info"
          icon="settings"
        >
          <button type="button">Set account limits</button>
        </ProgressiveDisclosure>
      </ChaseRoot>,
    );

    const trigger = screen.getByRole("button", { name: /Advanced seller controls/ });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Limits are not set")).toBeTruthy();

    await user.click(trigger);

    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("renders PasswordInput with visibility toggle", () => {
    render(
      <ChaseRoot>
        <PasswordInput label="Password" />
      </ChaseRoot>,
    );

    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show password" })).toBeTruthy();
  });

  it("renders Card with media slot", () => {
    const markup = renderToString(
      <Card media={<img src="/card.jpg" alt="Card" />}>
        <div>Card content</div>
      </Card>,
    );

    expect(markup).toContain("Card content");
    expect(markup).toContain('alt="Card"');
  });

  it("keeps Card overflow clipped by default while allowing provider overlays to escape", () => {
    const defaultMarkup = renderToString(<Card>Default card</Card>);
    const providerMarkup = renderToString(<Card overflow="visible">Provider card</Card>);

    expect(defaultMarkup).toContain("overflow-hidden");
    expect(defaultMarkup).not.toContain("overflow-visible");
    expect(providerMarkup).toContain("overflow-visible");
    expect(providerMarkup).not.toContain("overflow-hidden");
  });

  it("exposes a compound Card slot API for header, body, and footer composition", () => {
    expect(typeof Card.Header).toBe("function");
    expect(typeof Card.Title).toBe("function");
    expect(typeof Card.Description).toBe("function");
    expect(typeof Card.Body).toBe("function");
    expect(typeof Card.Footer).toBe("function");

    const markup = renderToString(
      <Card>
        <Card.Header>
          <Card.Title>Listing summary</Card.Title>
          <Card.Description>Raw / Near Mint</Card.Description>
        </Card.Header>
        <Card.Body>
          <div>Quantity available: 3</div>
        </Card.Body>
        <Card.Footer>
          <button type="button">Buy now</button>
        </Card.Footer>
      </Card>,
    );

    expect(markup).toContain("Listing summary");
    expect(markup).toContain("Raw / Near Mint");
    expect(markup).toContain("Quantity available: 3");
    expect(markup).toContain("Buy now");
    // Canonical conventions: semantic title heading and secondary description tone, no raw var() passthrough.
    expect(markup).toContain("<h3");
    expect(markup).toContain("font-heading");
    expect(markup).toContain("text-secondary");
    expect(markup).not.toContain("var(--muted-foreground)");
  });

  it("renders ProductCard with contained image fit", () => {
    const markup = renderToString(
      <ProductCard
        title="2020 Pikachu VMAX"
        subtitle="PSA 10"
        price="$1,250"
        imageSrc="/demo-assets/pikachu-card.svg"
        imageAlt="Pikachu card"
        imageFit="contain"
      />,
    );

    expect(markup).toContain("2020 Pikachu VMAX");
    expect(markup).toContain('alt="Pikachu card"');
  });

  it("swaps ProductCard to the fallback image when the primary image fails", () => {
    render(
      <ChaseRoot>
        <ProductCard
          title="2020 Pikachu VMAX"
          imageSrc="/missing-card.png"
          imageAlt="Pikachu card"
          fallbackImageSrc="/pokemon-card-back.png"
          fallbackImageAlt="Pokemon card back"
        />
      </ChaseRoot>,
    );

    fireEvent.error(screen.getByAltText("Pikachu card"));

    const fallbackImage = screen.getByAltText("Pokemon card back");
    expect(fallbackImage.getAttribute("src")).toBe("/pokemon-card-back.png");
  });

  it("renders ProductCard as a link when href is provided", () => {
    const markup = renderToString(<ProductCard href="/items/pikachu" title="2020 Pikachu VMAX" price="$1,250" />);

    expect(markup).toContain("<a");
    expect(markup).toContain('href="/items/pikachu"');
    expect(markup).toContain("2020 Pikachu VMAX");
  });

  it("renders ProductCard as a button when onSelect is provided", () => {
    render(
      <ChaseRoot>
        <ProductCard title="Selectable card" selectLabel="Open selectable card" onSelect={() => {}} />
      </ChaseRoot>,
    );

    expect(screen.getByRole("button", { name: "Open selectable card" })).toBeTruthy();
  });

  it("renders marketplace product cards with canonical status and action language", () => {
    const markup = renderToString(
      <MarketplaceProductCard
        href="/items/pikachu"
        title="Pikachu"
        subtitle="Jungle 60/64"
        description="Classic electric single"
        status="available"
        price="From $21.50"
        meta="3 listings • 5 available"
        actionLabel="View listings"
        categoryTags={["Pokemon TCG", "Singles"]}
        metadataTags={["jungle", "pikachu"]}
      />,
    );

    expect(markup).toContain("Available now");
    expect(markup).toContain("From $21.50");
    expect(markup).toContain("View listings");
    expect(markup).toContain("Pokemon TCG");
  });

  it("renders NativeSelect with accessible label and placeholder", () => {
    render(
      <ChaseRoot>
        <NativeSelect label="Condition" placeholder="Choose condition" items={[{ value: "nm", label: "Near Mint" }]} />
      </ChaseRoot>,
    );

    expect(screen.getByLabelText("Condition")).toBeTruthy();
    expect(screen.getByText("Choose condition")).toBeTruthy();
  });

  const adminSectionNav = [
    { key: "dimensions", label: "Dimensions", icon: "search" as const, href: "/catalog/dimensions" },
    {
      key: "integrations",
      label: "Integrations",
      icon: "rocket" as const,
      children: [
        { key: "integrations-import", label: "Import", href: "/catalog/integrations" },
        { key: "integrations-health", label: "Integration health", href: "/catalog/integrations/health" },
      ],
    },
    { key: "scopes", label: "Scopes", href: "/catalog/scopes" },
    { key: "reference-records", label: "Reference records", href: "/catalog/reference-types" },
    { key: "settings", label: "Settings", href: "/catalog/settings" },
  ];

  it("keeps the default Badge soft tone rendering unchanged for existing tones", () => {
    const neutralMarkup = renderToString(<Badge>Stable</Badge>);
    const successMarkup = renderToString(<Badge tone="success">Ready</Badge>);

    // Default variant stays "soft": neutral keeps its historical soft classes.
    expect(neutralMarkup).toContain("border-muted");
    expect(neutralMarkup).toContain("bg-background");
    expect(neutralMarkup).toContain("text-secondary");
    expect(neutralMarkup).toContain("shadow-tokenSm");
    // Existing semantic tones keep their soft tint.
    expect(successMarkup).toContain("border-success-soft");
    expect(successMarkup).toContain("bg-success-soft");
    expect(successMarkup).toContain("text-success");
  });

  it("renders the new commerce Badge tones with soft token classes", () => {
    expect(renderToString(<Badge tone="trust">Verified</Badge>)).toContain("bg-trust-soft");
    expect(renderToString(<Badge tone="trust">Verified</Badge>)).toContain("text-trust");
    expect(renderToString(<Badge tone="deal">On sale</Badge>)).toContain("bg-deal-soft");
    expect(renderToString(<Badge tone="deal">On sale</Badge>)).toContain("text-deal");
    expect(renderToString(<Badge tone="rating">Top rated</Badge>)).toContain("bg-rating-soft");
    expect(renderToString(<Badge tone="rating">Top rated</Badge>)).toContain("text-rating");
  });

  it("covers compat secondary/outline intents via the Badge style axis", () => {
    // compat `secondary` → neutral solid fill.
    const solidNeutral = renderToString(
      <Badge variant="solid" tone="neutral">
        Secondary
      </Badge>,
    );
    expect(solidNeutral).toContain("bg-background");
    expect(solidNeutral).toContain("text-secondary");

    // solid semantic tones use the strong fill + contrast text.
    const solidSuccess = renderToString(
      <Badge variant="solid" tone="success">
        Live
      </Badge>,
    );
    expect(solidSuccess).toContain("bg-success");
    expect(solidSuccess).toContain("text-success-contrast");

    // compat `outline` → transparent fill, tone-colored border + text.
    const outline = renderToString(
      <Badge variant="outline" tone="neutral">
        Outline
      </Badge>,
    );
    expect(outline).toContain("border-muted");
    expect(outline).toContain("bg-transparent");
    expect(outline).toContain("text-secondary");

    const outlineTrust = renderToString(
      <Badge variant="outline" tone="trust">
        Verified
      </Badge>,
    );
    expect(outlineTrust).toContain("border-trust");
    expect(outlineTrust).toContain("bg-transparent");
    expect(outlineTrust).toContain("text-trust");
  });

  it("registers the commerce icon glyphs as renderable IconNames", () => {
    const commerceIcons: IconName[] = ["mapPin", "packageCheck", "checkCircle", "inbox", "xCircle", "lockClosed"];

    for (const name of commerceIcons) {
      const markup = renderToString(<Icon name={name} label={name} />);
      expect(markup).toContain("<svg");
      expect(markup).toContain(`aria-label="${name}"`);
    }
  });

  it("keeps the keyhole lock distinct from the plain lock glyph", () => {
    const keyhole = renderToString(<Icon name="lock" label="Keyhole lock" />);
    const plain = renderToString(<Icon name="lockClosed" label="Plain lock" />);

    expect(keyhole).toContain("<svg");
    expect(plain).toContain("<svg");
    // Different lucide glyphs produce different path geometry.
    expect(keyhole).not.toBe(plain);
  });

  it("renders mail as an accessible envelope distinct from the message glyph", () => {
    const mail = renderToString(<Icon name="mail" label="Email sign-in link" />);
    const message = renderToString(<Icon name="message" label="Phone code" />);

    expect(mail).toContain('aria-label="Email sign-in link"');
    expect(mail).toContain('aria-hidden="false"');
    expect(mail).toContain("lucide-mail");
    expect(message).toContain("lucide-message-square");
    const paths = (markup: string) => [...markup.matchAll(/<path d="([^"]+)"/g)].map((match) => match[1]);
    expect(paths(mail)).not.toHaveLength(0);
    expect(paths(mail)).not.toEqual(paths(message));
  });
});
