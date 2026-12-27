import { expect, test, type Locator, type Page } from "@playwright/test";

// The Corten public app serves this page with native <details> disclosures, `data-section`
// section identities and an ordered list of open-offers steps, where public-web renders
// buttons with aria-expanded, `data-public-presence-section` and `data-open-offers-step`.
// The assertions are the same on both; only the locators differ.
const onCortenPublic = process.env.CHASE_SETS_BROWSER_E2E_SYSTEM === "corten-public";
const sectionIdentity = onCortenPublic
  ? { selector: "main section[data-section]", attribute: "data-section" }
  : { selector: "[data-public-presence-section]", attribute: "data-public-presence-section" };
const openOffersStepSelector = onCortenPublic ? "ol > li" : "[data-open-offers-step]";

type Disclosure = { item: Locator; trigger: Locator };

function landingDisclosure(page: Page, target: string): Disclosure {
  const item = onCortenPublic
    ? page.locator(`main details[data-target="${target}"]`)
    : page.locator(`[data-landing-disclosure="${target}"]`);
  return { item, trigger: item.locator(onCortenPublic ? "summary" : "button") };
}

function faqItems(page: Page) {
  return onCortenPublic
    ? page.locator('main section[data-section="faq"] details')
    : page.locator('[data-public-presence-section="faq"] button[aria-expanded]');
}

function faqDisclosure(items: Locator, index: number): Disclosure {
  const item = items.nth(index);
  return { item, trigger: onCortenPublic ? item.locator("summary") : item };
}

async function expectExpanded({ item, trigger }: Disclosure, expanded: boolean) {
  if (onCortenPublic) {
    await expect(item).toHaveJSProperty("open", expanded);
  } else {
    await expect(trigger).toHaveAttribute("aria-expanded", String(expanded));
  }
}

// After #8503 the landing page keeps one fine-print disclosure; the FAQ group
// is also collapsed but emits no disclosure event (compare_faq prior art).
const disclosuresToOpen = [["fee_comparison", "fee_comparison_source_note"]] as const;
const landingSectionOrder = [
  "hero",
  "game_roster",
  "open_offers",
  "fee_comparison",
  "founders_offer",
  "final_cta",
  "faq",
] as const;
const faqQuestionCount = 4;

// #8503 AC5 measurement contract: Desktop Chrome project, 390x664, light,
// scroll at 0, measured after document.fonts.ready with the production
// counter state; collapsed disclosures stay collapsed. #8506 AC4 tightens
// #8503's 9.5 screens and 1,000 words once the open-offers walkthrough ships.
const landingLength = {
  width: 390,
  height: 664,
  maxViewportHeights: 8.0,
  maxWords: 600,
} as const;

// Computed styles from each open-offers walkthrough step's text up to and
// including its section. `toBeVisible()` accepts `opacity: 0`, so a
// server-hidden step would pass it; the opacity and transform of every
// ancestor tell a shown step from a hidden or mid-transition one.
function openOffersStepChains(page: Page) {
  return page.evaluate((stepSelector) => {
    const section = document.querySelector<HTMLElement>("#open-offers");
    if (!section) {
      return null;
    }
    return [...section.querySelectorAll<HTMLElement>(stepSelector)].map((step, index) => {
      const text = [...step.querySelectorAll<HTMLElement>("*")]
        .filter((element) =>
          [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()),
        )
        .at(-1);
      const chain: { opacity: string; transform: string }[] = [];
      let reachedSection = false;
      for (let element: HTMLElement | null = text ?? null; element; element = element.parentElement) {
        const style = getComputedStyle(element);
        chain.push({ opacity: style.opacity, transform: style.transform });
        if (element === section) {
          reachedSection = true;
          break;
        }
      }
      const box = text?.getBoundingClientRect();
      return {
        step: step.getAttribute("data-open-offers-step") ?? String(index + 1),
        text: text?.textContent?.trim() ?? "",
        width: box?.width ?? 0,
        height: box?.height ?? 0,
        reachedSection,
        chain,
      };
    });
  }, openOffersStepSelector);
}

const openOffersPhone = { width: 390, height: 664 } as const;

for (const variant of ["seller_first_v1", "seller_first_v2"] as const) {
  const landingPath = variant === "seller_first_v2" ? "/?intent=buy" : "/";

  for (const presentation of [
    { name: "mobile-light", width: 375, height: 900, colorScheme: "light" as const },
    { name: "desktop-dark", width: 1440, height: 900, colorScheme: "dark" as const },
  ]) {
    test(`${variant} disclosure vector at ${presentation.name} @public-web-public-presence`, async ({
      page,
      baseURL,
    }, testInfo) => {
      expect(testInfo.project.name).toBe("public-web-chromium");
      expect(baseURL).toBe(process.env.PUBLIC_WEB_URL);
      await page.setViewportSize({ width: presentation.width, height: presentation.height });
      await page.emulateMedia({ colorScheme: presentation.colorScheme });
      await page.addInitScript(() => {
        (window as { dataLayer?: unknown[] }).dataLayer = [];
      });
      await page.goto(landingPath, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() =>
        (window as { dataLayer?: Array<{ event?: string }> }).dataLayer?.some(
          (entry) => entry.event === "landing_page_view",
        ),
      );

      // AC1 on the deployed target: the seven identities in order, nothing retired.
      expect(
        await page.evaluate(
          ({ selector, attribute }) =>
            [...document.querySelectorAll(selector)].map((section) => section.getAttribute(attribute)),
          sectionIdentity,
        ),
      ).toEqual([...landingSectionOrder]);

      const disclosures = disclosuresToOpen.map(([, target]) => landingDisclosure(page, target));
      await expect(
        page.locator(onCortenPublic ? "main details[data-target]" : "[data-landing-disclosure]"),
      ).toHaveCount(disclosures.length);
      for (const disclosure of disclosures) {
        await expect(disclosure.item).toHaveCount(1);
        await expectExpanded(disclosure, false);
      }
      const faq = faqItems(page);
      await expect(faq).toHaveCount(faqQuestionCount);
      for (let index = 0; index < faqQuestionCount; index += 1) {
        await expectExpanded(faqDisclosure(faq, index), false);
      }
      await page.screenshot({ path: testInfo.outputPath("collapsed.png"), fullPage: true });

      for (const disclosure of disclosures) {
        await disclosure.trigger.click();
        await expectExpanded(disclosure, true);
        const content = disclosure.item.locator("p").last();
        await expect(content).toBeVisible();
        const rectangle = await content.boundingBox();
        expect(rectangle?.width).toBeGreaterThan(0);
        expect(rectangle?.height).toBeGreaterThan(0);
      }
      // Opening a FAQ item is not a tracked disclosure (AC4).
      const firstFaq = faqDisclosure(faq, 0);
      await firstFaq.trigger.click();
      await expectExpanded(firstFaq, true);
      const opened = await page.evaluate(() =>
        (window as { dataLayer?: Array<{ event?: string }> }).dataLayer?.filter(
          (entry) => entry.event === "disclosure_opened",
        ),
      );
      expect(opened).toEqual(
        disclosuresToOpen.map(([section, target]) => ({ event: "disclosure_opened", section, target, variant })),
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      ).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("expanded.png"), fullPage: true });
    });
  }

  test(`${variant} open-offers steps show without JavaScript at ${openOffersPhone.width}x${openOffersPhone.height} (#8506 AC3) @public-web-public-presence`, async ({
    browser,
    baseURL,
  }, testInfo) => {
    expect(testInfo.project.name).toBe("public-web-chromium");
    expect(baseURL).toBe(process.env.PUBLIC_WEB_URL);
    const context = await browser.newContext({
      baseURL,
      javaScriptEnabled: false,
      viewport: openOffersPhone,
      colorScheme: "light",
    });
    try {
      const page = await context.newPage();
      // No `landing_page_view` wait: that event needs JavaScript.
      await page.goto(landingPath, { waitUntil: "load" });
      const section = page.locator("#open-offers");
      await expect(section).toHaveCount(1);
      await expect(section).toHaveAttribute(sectionIdentity.attribute, "open_offers");
      await section.scrollIntoViewIfNeeded();
      const steps = await openOffersStepChains(page);
      testInfo.annotations.push({ type: "open-offers-no-js", description: JSON.stringify(steps) });
      await section.screenshot({ path: testInfo.outputPath("open-offers-no-js.png") });

      expect(steps?.map((step) => step.step)).toEqual(["1", "2", "3"]);
      for (const step of steps!) {
        expect(step.text, `step ${step.step} text`).not.toBe("");
        expect(step.width, `step ${step.step} width`).toBeGreaterThan(0);
        expect(step.height, `step ${step.step} height`).toBeGreaterThan(0);
        expect(step.reachedSection, `step ${step.step} sits inside the section`).toBe(true);
        expect(
          step.chain.map((element) => element.opacity),
          `step ${step.step} opacity up to the section`,
        ).toEqual(step.chain.map(() => "1"));
      }
    } finally {
      await context.close();
    }
  });

  test(`${variant} open-offers steps rest untransformed under reduced motion at ${openOffersPhone.width}x${openOffersPhone.height} (#8506 AC3) @public-web-public-presence`, async ({
    browser,
    baseURL,
  }, testInfo) => {
    expect(testInfo.project.name).toBe("public-web-chromium");
    expect(baseURL).toBe(process.env.PUBLIC_WEB_URL);
    const context = await browser.newContext({
      baseURL,
      reducedMotion: "reduce",
      viewport: openOffersPhone,
      colorScheme: "light",
    });
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        (window as { dataLayer?: unknown[] }).dataLayer = [];
      });
      await page.goto(landingPath, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() =>
        (window as { dataLayer?: Array<{ event?: string }> }).dataLayer?.some(
          (entry) => entry.event === "landing_page_view",
        ),
      );
      const section = page.locator("#open-offers");
      await expect(section).toHaveCount(1);
      // Scroll the section in so an armed group would have played by now.
      await section.scrollIntoViewIfNeeded();
      await expect(section.locator(openOffersStepSelector)).toHaveCount(3);
      const steps = await openOffersStepChains(page);
      testInfo.annotations.push({ type: "open-offers-reduced-motion", description: JSON.stringify(steps) });
      await section.screenshot({ path: testInfo.outputPath("open-offers-reduced-motion.png") });

      expect(steps?.map((step) => step.step)).toEqual(["1", "2", "3"]);
      for (const step of steps!) {
        expect(step.width, `step ${step.step} width`).toBeGreaterThan(0);
        expect(step.height, `step ${step.step} height`).toBeGreaterThan(0);
        expect(step.reachedSection, `step ${step.step} sits inside the section`).toBe(true);
        expect(
          step.chain.map((element) => element.transform),
          `step ${step.step} transform up to the section`,
        ).toEqual(step.chain.map(() => "none"));
        expect(
          step.chain.map((element) => element.opacity),
          `step ${step.step} opacity up to the section`,
        ).toEqual(step.chain.map(() => "1"));
      }
    } finally {
      await context.close();
    }
  });

  test(`${variant} /#open-offers scrolls the open-offers title into view at ${openOffersPhone.width}x${openOffersPhone.height} (#8506 AC3) @public-web-public-presence`, async ({
    page,
    baseURL,
  }, testInfo) => {
    expect(testInfo.project.name).toBe("public-web-chromium");
    expect(baseURL).toBe(process.env.PUBLIC_WEB_URL);
    await page.setViewportSize(openOffersPhone);
    await page.emulateMedia({ colorScheme: "light" });
    await page.addInitScript(() => {
      (window as { dataLayer?: unknown[] }).dataLayer = [];
    });
    // The open-offers nurture email links here (transactional-email-intents.ts).
    await page.goto(`${landingPath}#open-offers`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      (window as { dataLayer?: Array<{ event?: string }> }).dataLayer?.some(
        (entry) => entry.event === "landing_page_view",
      ),
    );
    const section = page.locator("#open-offers");
    await expect(section).toHaveCount(1);
    const title = section.locator("h2");
    await expect(title).toHaveCount(1);
    const geometry = await page.evaluate(() => {
      const heading = document.querySelector("#open-offers h2")!.getBoundingClientRect();
      const sectionBox = document.querySelector("#open-offers")!.getBoundingClientRect();
      return {
        scrollY: window.scrollY,
        innerHeight: window.innerHeight,
        sectionTop: sectionBox.top,
        titleTop: heading.top,
        titleBottom: heading.bottom,
      };
    });
    testInfo.annotations.push({ type: "open-offers-hash", description: JSON.stringify(geometry) });
    await page.screenshot({ path: testInfo.outputPath("open-offers-hash.png") });
    expect(geometry.scrollY).toBeGreaterThan(0);
    // Scroll offsets are whole pixels, so a fragment target on a half-pixel
    // layout offset can rest up to 1px above the top edge.
    expect(geometry.titleTop, "title top inside the viewport").toBeGreaterThan(-1);
    expect(geometry.titleBottom, "title bottom inside the viewport").toBeLessThanOrEqual(geometry.innerHeight);
  });

  test(`${variant} landing length at ${landingLength.width}x${landingLength.height} (#8503 AC5, #8506 AC4) @public-web-public-presence`, async ({
    page,
    baseURL,
  }, testInfo) => {
    expect(testInfo.project.name).toBe("public-web-chromium");
    expect(baseURL).toBe(process.env.PUBLIC_WEB_URL);
    await page.setViewportSize({ width: landingLength.width, height: landingLength.height });
    await page.emulateMedia({ colorScheme: "light" });
    await page.addInitScript(() => {
      (window as { dataLayer?: unknown[] }).dataLayer = [];
    });
    await page.goto(landingPath, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      (window as { dataLayer?: Array<{ event?: string }> }).dataLayer?.some(
        (entry) => entry.event === "landing_page_view",
      ),
    );
    await page.evaluate(() => document.fonts.ready);

    const measurement = await page.evaluate(() => ({
      scrollY: window.scrollY,
      innerHeight: window.innerHeight,
      scrollHeight: document.documentElement.scrollHeight,
      words: (document.querySelector("main")?.innerText ?? "").split(/\s+/).filter(Boolean).length,
      expanded: document.querySelectorAll('[aria-expanded="true"]').length,
    }));
    const viewportHeights = measurement.scrollHeight / measurement.innerHeight;
    testInfo.annotations.push({
      type: "landing-length",
      description: `${variant}: ${viewportHeights.toFixed(2)} viewport heights, ${measurement.words} words`,
    });
    await page.screenshot({ path: testInfo.outputPath("length.png"), fullPage: true });

    expect(measurement.scrollY).toBe(0);
    expect(measurement.innerHeight).toBe(landingLength.height);
    expect(measurement.expanded).toBe(0);
    expect(viewportHeights).toBeLessThanOrEqual(landingLength.maxViewportHeights);
    expect(measurement.words).toBeLessThanOrEqual(landingLength.maxWords);
  });
}

// First-screen signup fit (#8504), measured under #8503's contract: light
// scheme, scroll 0, after `document.fonts.ready`, with the counter shown. The
// count and promo responses are stubbed in the browser so the counter and the
// promo bar both render. Corten places announcements after the invitation,
// keeping the waitlist in front of rotating offers. Every target must be
// present and visible, never conditionally skipped.
const firstScreenDisplayCount = 125;
const firstScreenPromoMessages = {
  items: [1, 2].map((index) => ({
    id: `landing-first-screen-evidence-${index}`,
    title: `Landing first-screen evidence ${index}`,
    description: "Stubbed promo message for the landing first-screen check.",
    href: "/founders",
    link_label: "Details",
    tone: "info",
  })),
};

for (const variant of ["seller_first_v1", "seller_first_v2"] as const) {
  for (const viewport of [
    { width: 390, height: 664, submitInFirstScreen: true },
    { width: 375, height: 667, submitInFirstScreen: false },
  ]) {
    test(`${variant} first screen at ${viewport.width}x${viewport.height} @public-web-public-presence`, async ({
      page,
      baseURL,
    }, testInfo) => {
      expect(testInfo.project.name).toBe("public-web-chromium");
      expect(baseURL).toBe(process.env.PUBLIC_WEB_URL);
      await page.route("**/api/public-presence/waitlist/count", (request) =>
        request.fulfill({ json: { displayCount: firstScreenDisplayCount } }),
      );
      await page.route("**/api/public-presence/promo-bar-messages", (request) =>
        request.fulfill({ json: firstScreenPromoMessages }),
      );
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.emulateMedia({ colorScheme: "light" });
      await page.goto(variant === "seller_first_v2" ? "/?intent=buy" : "/", { waitUntil: "domcontentloaded" });

      const panel = page.locator("#waitlist-form");
      await expect(page.locator('section[aria-label="Marketplace announcements"]')).toBeVisible();
      // The Corten public app draws the counter on the server from its own waitlist read, which
      // the browser route above cannot stub; the pilot's tests.rs pins the drawn counter. The fit
      // below is measured on whatever the system draws.
      if (!onCortenPublic) {
        await expect(panel.getByText(`${firstScreenDisplayCount}+`)).toBeVisible();
      }
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      expect(await page.evaluate(() => window.scrollY)).toBe(0);

      if (onCortenPublic) {
        // Both states keep the invitation primary, even before the catalog is populated.
        const access = page.locator('nav [data-cta="nav"]');
        await expect(access).toBeInViewport({ ratio: 1 });
        const checklist = page.getByRole("group", { name: "Explore three sets" });
        if (await checklist.count()) {
          const print = checklist.getByRole("radio", { name: /166\/165/i });
          await expect(print).toBeInViewport({ ratio: 1 });
          await expect(print).toBeChecked();
          await print.press("ArrowRight");
          const ariel = checklist.getByRole("radio", { name: /137\/204/i });
          await expect(ariel).toBeChecked();
          await expect(ariel).toBeFocused();
          await checklist.evaluate((frame) => frame.scrollTo({ top: frame.clientHeight / 2, behavior: "instant" }));
          expect(await checklist.evaluate((frame) => frame.scrollTop)).toBe(0);
          await expect(checklist.getByText("Ariel - Whoseit Collector")).toBeVisible();
          await expect(checklist.getByText("Ariel - Whoseit Collector")).toBeInViewport({ ratio: 1 });
          await expect(checklist.locator("img:visible")).toHaveAttribute("src", /\/home\/ariel-137\.webp$/);
        } else {
          const link = page.locator("[data-catalog-prints] a").first();
          await expect(link).toBeInViewport();
          await expect(link).toHaveAttribute("href", /\/items\/.+/);
          await expect(link.locator("img")).toHaveCSS("object-fit", "contain");
        }
        await expect(page.getByRole("link", { name: "Search the marketplace" })).toHaveAttribute("href", /\/search$/);
        await expect(page.getByRole("region", { name: "Take a look" }).getByRole("link")).toHaveText([
          "Search the marketplace",
          "Request early access",
        ]);
        await page.screenshot({ path: testInfo.outputPath("first-screen.png") });
        await access.click();
        await expect(page).toHaveURL(/#waitlist-form$/);
        await expect(panel.locator('input[name="email"]')).toBeInViewport({ ratio: 1 });
      }
      const email = panel.locator('input[name="email"]');
      const submit = panel.locator('button[type="submit"]');
      await expect(email).toHaveCount(1);
      await expect(email).toBeVisible();
      await expect(submit).toHaveCount(1);
      await expect(submit).toBeVisible();
      const emailBox = await email.boundingBox();
      const submitBox = await submit.boundingBox();
      expect(emailBox).not.toBeNull();
      expect(submitBox).not.toBeNull();
      const innerHeight = await page.evaluate(() => window.innerHeight);
      const navBottom = await page.locator("nav").evaluate((nav) => nav.getBoundingClientRect().bottom);
      testInfo.annotations.push({
        type: onCortenPublic ? "waitlist-jump" : "first-screen",
        description: JSON.stringify({
          innerHeight,
          navBottom,
          emailTop: emailBox!.y,
          emailBottom: emailBox!.y + emailBox!.height,
          submitBottom: submitBox!.y + submitBox!.height,
        }),
      });
      await page.screenshot({ path: testInfo.outputPath(onCortenPublic ? "waitlist-jump.png" : "first-screen.png") });

      expect(emailBox!.y).toBeGreaterThanOrEqual(0);
      expect(emailBox!.y + emailBox!.height, "email input bottom within the viewport").toBeLessThanOrEqual(innerHeight);
      if (viewport.submitInFirstScreen) {
        expect(submitBox!.y + submitBox!.height, "submit button bottom within the viewport").toBeLessThanOrEqual(
          innerHeight,
        );
      }
    });
  }
}
