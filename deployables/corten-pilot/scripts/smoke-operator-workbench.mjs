// Run via tests::operator_workbench against the real admin router and its loopback API.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { checkSectionPanel } from "./check-section-panel.mjs";
import { unreadableWhenHovered } from "./hovered-buttons.mjs";
import { menuWindowGivesFocusBack } from "./menu-windows.mjs";
import { screenshotOnceDrawn } from "./visual-evidence.mjs";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const evidence = createRequire(new URL("../../../infrastructure/playwright-evidence/package.json", import.meta.url));
const axe = createRequire(evidence.resolve("@axe-core/playwright"))("axe-core");
const browser = await chromium.launch();
const operations = "/platform/operations-attention";
const scopes = "/catalog/scopes?status=active";
const imports = "/catalog/integrations?providerKey=tcgplayer&unitKey=pokemon";
const errors = [];
const audits = [];

async function operator(width, theme, js) {
  const phone = width < 600;
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: phone ? 844 : 940 },
    hasTouch: phone,
    isMobile: phone,
    // Set the opposite OS preference to check the saved choice actually wins.
    colorScheme: theme === "dark" ? "light" : "dark",
    reducedMotion: theme === "light" ? "reduce" : "no-preference",
    serviceWorkers: "block",
    javaScriptEnabled: js,
  });
  await context.route("**/*", (route) => {
    const request = route.request();
    if (new URL(request.url()).origin !== origin || request.method() !== "GET") {
      errors.push(request.method() + " off-fixture or write request");
      return route.abort();
    }
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8500);
  page.on("pageerror", (error) => errors.push(error.message));
  async function visit(path, session = "staff", status = 200) {
    await context.addCookies([
      { name: "chase_sets_session", value: session, url: origin },
      { name: "chase_sets_color_mode", value: theme, url: origin },
    ]);
    // Without a script only `load` waits for the styles.
    const result = await page.goto(path, { waitUntil: "load" });
    assert.equal(result.status(), status, path);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.evaluate(() => document.fonts.ready);
  }
  async function inspect(surface, selector) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 1, surface + " overflows at " + width + " by " + overflow);
    if (!js) return;
    const url = new URL(`../../../artifacts/corten-pilot/operator-${surface}-${theme}-${width}.png`, import.meta.url);
    await screenshotOnceDrawn(page, { path: fileURLToPath(url), animations: "disabled" });
    if (width !== 390 && width !== 1280) return;
    if (!(await page.evaluate(() => Boolean(window.axe)))) await page.evaluate(axe.source);
    const findings = await page.evaluate(async (scope) => {
      const result = await window.axe.run(scope, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      });
      return {
        passes: result.passes.length,
        incomplete: result.incomplete.map((v) => v.id),
        violations: result.violations.map((v) => [v.id, v.nodes.slice(0, 3).map((n) => [n.target, n.failureSummary])]),
      };
    }, selector);
    audits.push({ surface, width, theme, ...findings });
    if (findings.violations.length) console.log("Axe:", surface, width, theme, JSON.stringify(findings.violations));
    if (phone) return;
    const faint = await unreadableWhenHovered(page, page.locator(selector));
    assert.deepEqual(faint, [], `${surface} buttons read while a pointer is over them`);
  }
  async function center(target) {
    await expect(target).toBeVisible();
    await target.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  }
  // The records an operator opens from a list: every tab in view, times to the minute, no empty
  // column, and one heading font.
  async function records() {
    await visit("/access/accounts/acc_1?tab=audit", "access-admin");
    const strip = page.getByRole("tablist");
    const tabs = strip.getByRole("tab");
    await expect(tabs).toHaveCount(4);
    await expect(page.getByRole("tab", { name: "Audit" })).toHaveAttribute("aria-selected", "true");
    const edges = await strip.boundingBox();
    for (const tab of await tabs.all()) {
      const name = (await tab.textContent()).trim();
      const box = await tab.boundingBox();
      assert.ok(box.x >= edges.x && box.x + box.width <= edges.x + edges.width + 1, `${name} is cut off at ${width}`);
      assert.ok(box.x + box.width <= width && box.height >= 44, `${name} is out of reach at ${width}`);
    }
    await inspect("account", "main");
    await visit("/commerce/terms", "terms-viewer");
    await center(page.getByText("Effective Jan 1, 2099, 12:00 AM UTC", { exact: true }));
    await inspect("terms", "main");
    await visit("/commerce/wallet-workbench/acc_1?accountName=Card%20Vault", "wallet-admin");
    const main = await page.getByRole("main").boundingBox();
    const room = await page.evaluate(() => document.documentElement.clientWidth);
    assert.ok(Math.abs(main.x - (room - main.x - main.width)) <= 1, `an empty column beside the wallet at ${width}`);
    await inspect("wallet", "main");
    await visit("/catalog/integrations/health");
    const stop = page.getByRole("alert").filter({ hasText: "Imports are stopped." });
    await expect(stop).toContainText("stopped or limited until someone clears it");
    // A metric key is one long word: it wraps inside its alert, over an id smaller than the words.
    const signoff = page.getByRole("alert").filter({ hasText: "One Piece needs signoff." });
    await expect(signoff).toContainText("catalog.integration.rollout.one_piece_production_signoff_required");
    const alert = await signoff.evaluate((el) => {
      const size = (part) => parseFloat(getComputedStyle(part).fontSize);
      const color = (part) => getComputedStyle(part).color;
      const [words, id] = [el.querySelector("p"), el.querySelector("small")];
      return {
        spill: el.scrollWidth - el.clientWidth,
        smaller: size(id) < size(words),
        muted: color(id) !== color(words),
      };
    });
    assert.ok(alert.spill <= 0, `the metric key spills out of its alert at ${width} by ${alert.spill}`);
    assert.ok(alert.smaller && alert.muted, "a control's id is as loud as the words above it");
    const fonts = await page.locator("main :is(h1, h2, h3):visible").evaluateAll((headings) => {
      const probe = document.body.appendChild(document.createElement("span"));
      probe.style.fontFamily = "var(--font-display)";
      const display = getComputedStyle(probe).fontFamily;
      probe.remove();
      return headings.filter((h) => getComputedStyle(h).fontFamily !== display).map((h) => h.textContent.trim());
    });
    assert.deepEqual(fonts, [], "headings outside the display font");
    await center(stop);
    await inspect("health", "main");
  }
  // A page that could not be shown keeps the navigation, and offers another try only when one could help.
  async function failures() {
    const home = page.getByRole("main").getByRole("link", { name: "Go to admin home" });
    const again = page.getByRole("main").getByRole("link", { name: "Try again" });
    await visit("/commerce/nowhere", "staff", 404);
    await expect(page.getByRole("heading", { level: 1, name: "Admin page not found" })).toBeVisible();
    await expect(again).toHaveCount(0);
    await inspect("missing", "main");
    await visit("/commerce/postage-policies?policy=opp_pending", "staff", 502);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("banner")).toBeVisible();
    for (const action of [again, home]) assert.ok((await action.boundingBox()).height >= 44, "Small recovery target");
    await inspect("error", "main");
    const answer = page.waitForResponse((res) => res.request().isNavigationRequest());
    await again.click();
    assert.equal((await answer).status(), 502, "Try again asks for the same page");
    await expect(page).toHaveURL(/policy=opp_pending$/);
  }
  await visit(operations, "ops");
  await expect(page.getByRole("heading", { name: "What needs you" })).toBeVisible();
  const queue = page.locator("#attention-queue");
  await expect(queue).toContainText("did not return push-wake status");
  const rows = queue.locator("tbody tr");
  // Every item the API sent, in its order, and no other.
  await expect(rows).toHaveText([
    /Poison event OrderPlaced/,
    /Support case SR-1042 needs review/,
    /Order ORD-A1B2C3D4 is unpaid/,
    /was lost in a dispute before it shipped/,
    /Fraud warning on payment pay_2/,
    /A fraud signal could not be read.*evt_9/,
    /Only the newest fraud signals are listed/,
    /Reported Content: critical/,
    /Platform feedback/,
  ]);
  const open = rows.first().getByRole("link", { name: "Open" });
  await expect(open).toHaveAccessibleDescription(/OrderPlaced/);
  if (phone) assert.ok((await open.boundingBox()).height >= 44);
  await inspect("queue", "main");
  await open.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/platform\/projections\?tab=blocked/);
  await expect(page.locator("#attention-queue")).toHaveCount(0);
  await page.goBack();
  await expect(queue).toBeVisible();
  await visit(operations, "ops-empty-partial");
  await expect(queue).toContainText("Some sources are unavailable");
  await expect(queue).not.toContainText("Nothing needs you");
  await visit(operations, "ops-empty");
  await expect(queue).toContainText("Nothing needs you");
  // A reason the page has no words for stays readable, under words that say so.
  await visit(operations, "ops-reasons");
  await expect(queue).toContainText("Reload to try again");
  await center(queue.getByText("Reason from the API: relation reported_content does not exist"));
  await inspect("reasons", "main");
  await records();

  await visit(scopes);
  const attention = page.locator("[data-attention-queue]");
  await expect(attention).toContainText("Blocked by credential");
  await attention.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
  await inspect("catalog", "[data-attention-queue]");
  const alias = attention.locator("tr").filter({ hasText: "Charizard ex" });
  await expect(alias.getByRole("button", { name: "Accept", exact: true })).toHaveCount(1);
  await expect(alias.getByRole("button", { name: "Accept", exact: true })).toBeEnabled();
  await expect(
    attention.locator("tr").filter({ hasText: "Glurak" }).getByRole("button", { name: "Accept" }),
  ).toBeDisabled();
  const review = alias.getByRole("button", { name: "Evidence" });
  if (!phone) {
    await page.setViewportSize({ width: 1024, height: 940 });
    const tops = [];
    for (const name of ["Evidence", "Accept", "Reject"]) {
      tops.push((await alias.getByRole("button", { name, exact: true }).boundingBox()).y);
    }
    assert.ok(Math.max(...tops) - Math.min(...tops) < 2, `an item's commands take more than one row: ${tops}`);
    await page.setViewportSize({ width, height: 940 });
  }
  if (phone) await review.tap();
  else await review.click();
  const sheet = page.locator("#attention-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("cat_charizard");
  await expect(sheet.getByRole("button", { name: "Defer 24h" })).toBeVisible();
  if (js) {
    await expect(page.locator("#attention-sheet:modal")).toBeVisible();
    await inspect("evidence", "#attention-sheet");
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
  } else {
    await page.goBack();
    await expect(attention).toBeVisible();
  }
  await visit(scopes, "catalog-reader");
  await expect(attention.locator('form[action*="alias/accept"] button').first()).toBeDisabled();
  await visit(scopes, "queue-many");
  await expect(attention).toContainText("At least 1");
  await expect(attention).toContainText("2,335");
  await visit(scopes, "queue-unknown");
  await expect(attention.locator("[data-attention-incomplete]").first()).toBeVisible();

  await visit(imports);
  const stage = page.locator('[data-catalog-import-workflow-stage="review-changes"]');
  await expect(stage).toHaveAttribute("open", "");
  await expect(page.locator("[data-catalog-daily-health-status=degraded]")).toBeVisible();
  const overview = page.locator("[data-catalog-work-links]");
  await expect(overview).toContainText("Current scope");
  await expect(overview).not.toContainText("Review changes");
  const reason = overview.getByText("Transport (2)", { exact: true });
  await expect(reason).toBeInViewport({ ratio: 1 });
  if (phone) {
    const nav = page.locator("[data-admin-bottom-nav]");
    await expect(nav).toBeVisible();
    const tabs = await nav.locator(":scope > ul > li > :is(a,button)").evaluateAll((items) =>
      items.map((item) => {
        const range = document.createRange();
        range.selectNodeContents(item);
        const box = item.getBoundingClientRect();
        return {
          label: item.textContent.trim(),
          width: box.width,
          height: box.height,
          lines: range.getClientRects().length,
        };
      }),
    );
    assert.equal(tabs.length, 4);
    for (const tab of tabs) {
      assert.ok(tab.width >= 44 && tab.height >= 44, "Small touch target: " + tab.label);
      assert.equal(tab.lines, 1, "Wrapped navigation label: " + tab.label);
    }
    const bounds = await reason.boundingBox();
    assert.ok(bounds.y + bounds.height <= (await nav.boundingBox()).y, "Failure reason behind the navigation");
  }
  await inspect("daily", "[data-catalog-primary-workbench]");
  const jobsLink = page.getByRole("link", { name: /Provider import operations/ });
  await jobsLink.focus();
  await page.keyboard.press("Enter");
  const activity = page.locator(await jobsLink.getAttribute("href"));
  await expect(activity).toBeFocused();
  const job = page.locator('[data-catalog-import-job-id="job_1"]');
  await expect(job).toBeVisible();
  await expect(job).toContainText("Pull stopped at page 3.");
  await expect(job).toContainText("Transport (2)");
  await expect(job.getByRole("progressbar")).toHaveAttribute("value", "30");
  await expect(job.getByRole("link", { name: "Audit evidence" })).toBeVisible();
  await expect(stage).toHaveAttribute("open", "");
  await job.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await inspect("activity", "[data-catalog-import-job-id]");
  if (phone) {
    const controls = job.locator("a, button");
    await expect(controls).toHaveCount(4);
    const retry = await job.getByRole("button", { name: "Retry" }).boundingBox();
    const cancel = await job.getByRole("button", { name: "Cancel" }).boundingBox();
    const row = await job.boundingBox();
    assert.ok(Math.abs(retry.y - cancel.y) < 1, "Recovery buttons should share a row");
    assert.ok(retry.width + cancel.width >= row.width * 0.9, "Recovery buttons should fill the row");
    const dock = await page.locator("[data-admin-bottom-nav]").boundingBox();
    for (const control of await controls.all()) {
      const name = (await control.textContent()).trim();
      const box = await control.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44, "Small job target: " + name);
      assert.ok(box.y + box.height <= dock.y, "Job action under navigation: " + name);
      assert.ok(
        await control.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }),
        "Obscured job action: " + name,
      );
    }
    const summary = job.getByText("Pull stopped at page 3.", { exact: true });
    const lines = await summary.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    });
    assert.equal(lines, 1, "Job summary squeezed into a narrow column");
    if (width === 320) {
      const cdp = await context.newCDPSession(page);
      try {
        await page.setViewportSize({ width, height: 640 });
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } });
        const nav = page.locator("[data-admin-bottom-nav]");
        await expect.poll(async () => (await nav.boundingBox()).height).toBeGreaterThan(dock.height);
        const audit = job.getByRole("link", { name: "Audit evidence" });
        await audit.evaluate((el) => el.scrollIntoView({ block: "end", behavior: "instant" }));
        const box = await audit.boundingBox();
        assert.ok(box.y + box.height <= (await nav.boundingBox()).y, "Audit evidence behind the home indicator");
        await audit.tap({ trial: true });
      } finally {
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
        await cdp.detach();
        await page.setViewportSize({ width, height: 844 });
      }
    }
  }
  await visit(imports + "&jobId=run_1");
  await expect(page.locator("[data-catalog-sync-run=partial]")).toBeVisible();
  await expect(page.locator("[data-catalog-sync-run=partial]")).toHaveCSS("display", "flex");
  await expect(page.locator('[data-catalog-sync-run-child="lorcast:pokemon:card"]')).toContainText(
    "Child enqueue failed",
  );
  await expect(page.locator('[data-catalog-scope-sync-state-retry-unit="lorcast:pokemon:card"]')).toBeVisible();
  await page
    .locator("[data-catalog-sync-run=partial]")
    .evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
  await inspect("partial", "[data-catalog-sync-run=partial]");
  await visit(imports, "catalog-reader");
  await expect(job.getByRole("link", { name: "Audit evidence" })).toBeVisible();
  await expect(job.locator("form")).toHaveCount(0);
  const preview =
    "/catalog/integrations?providerKey=tcgplayer&section=promotion-preview&selectedObservationIds=obs_1&promotionPreviewId=";
  const decision = page.getByRole("group", { name: "Confirm previewed impact" });
  const confirm = decision.locator("input[name=confirm]");
  const execute = decision.locator("button[value=execute]");
  await visit(preview + "tok_1");
  await expect(decision).toBeVisible();
  await expect(confirm).not.toBeChecked();
  await expect(decision).toContainText("Scarlet & Violet");
  await expect(execute).toBeEnabled();
  await decision.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await inspect("decision", "[data-catalog-promotion-preview]");
  await confirm.check();
  await confirm.uncheck();
  for (const token of ["tok_stale", "tok_blocked"]) {
    await visit(preview + token);
    await expect(decision).toBeVisible();
    await expect(confirm).toBeDisabled();
    await expect(execute).toBeDisabled();
  }
  await visit(preview + "tok_1", "catalog-reader");
  await expect(decision).toHaveCount(0);
  await failures();
  await context.close();
  console.log("Operator workbench:", width, theme, js ? "scripted" : "no script");
}

async function postagePanels(page, theme) {
  const original = page.viewportSize();
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const heading = await checkSectionPanel(page, "Create Draft");
    await heading.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
    const file = new URL(`../../../artifacts/corten-pilot/operator-draft-${theme}-${width}.png`, import.meta.url);
    await page.screenshot({ path: fileURLToPath(file), animations: "disabled" });
  }
  await page.setViewportSize(original);
  await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
}

async function appearance() {
  for (const javaScriptEnabled of [true, false]) {
    const context = await browser.newContext({
      baseURL: origin,
      javaScriptEnabled,
      colorScheme: "dark",
      reducedMotion: "no-preference",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      const allowed = method === "GET" || (method === "POST" && url.pathname === "/access/appearance");
      return url.origin === origin && allowed ? route.continue() : route.abort();
    });
    await context.addCookies([
      {
        name: "chase_sets_session",
        value: javaScriptEnabled ? "appearance-admin" : "appearance-admin-plain",
        url: origin,
      },
      { name: "chase_sets_color_mode", value: "dark", url: origin },
    ]);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    const result = await page.goto("/commerce/postage-policies");
    assert.equal(result.status(), 200);
    const firstPaint = await result.text();
    assert.match(firstPaint, /<html [^>]*data-theme="light"/);
    assert.match(firstPaint, /<body [^>]*data-reduced-motion="true"/);
    await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
    if (javaScriptEnabled) await postagePanels(page, "light");
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("menuitem", { name: "Appearance" }).click();
    const sheet = page.getByRole("dialog", { name: "Appearance" });
    await expect(sheet.getByLabel("Light", { exact: true })).toBeChecked();
    if (javaScriptEnabled) {
      const file = new URL("../../../artifacts/corten-pilot/appearance-admin-light.png", import.meta.url);
      await page.screenshot({ path: fileURLToPath(file), animations: "disabled" });
    }
    await sheet.getByLabel("System", { exact: true }).check();
    await sheet.getByRole("button", { name: "Save appearance" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", "system");
    await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.+/);
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
    await expect(page.locator("body")).toHaveAttribute("data-reduced-motion", "true");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-color-mode", "system");
    if (javaScriptEnabled) await postagePanels(page, "dark");
    console.log("Admin appearance saved:", javaScriptEnabled ? "scripted" : "no script");
    await context.close();
  }
}

async function appearanceGivesFocusBack() {
  const context = await browser.newContext({ baseURL: origin, hasTouch: true, serviceWorkers: "block" });
  await context.route("**/*", (route) => {
    const request = route.request();
    const allowed = new URL(request.url()).origin === origin && request.method() === "GET";
    return allowed ? route.continue() : route.abort();
  });
  await context.addCookies([{ name: "chase_sets_session", value: "appearance-admin", url: origin }]);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  const button = page.getByRole("button", { name: "Account menu" });
  const window = page.getByRole("dialog", { name: "Appearance" });
  await menuWindowGivesFocusBack(page, "/commerce/postage-policies", {
    button,
    opener: page.getByRole("menuitem", { name: "Appearance" }),
    link: page.getByRole("menuitem", { name: "Sessions" }),
    window,
    choice: window.getByLabel("System", { exact: true }),
    // Its menu closes as the window opens, so the menu's button takes the focus.
    focused: button,
  });
  await context.close();
}

async function review() {
  await operator(390, "dark", false);
  for (const width of [390, 1280, 320, 768]) {
    for (const theme of ["dark", "light"]) await operator(width, theme, true);
  }
  assert.deepEqual(errors, []);
  assert.equal(audits.length, 56);
  assert.deepEqual(
    audits.filter(({ surface }) => surface === "partial").map(({ width, theme }) => [width, theme]),
    [
      [390, "dark"],
      [390, "light"],
      [1280, "dark"],
      [1280, "light"],
    ],
  );
  console.log("Operator audits:", audits.length, "incomplete rules:", [
    ...new Set(audits.flatMap((r) => r.incomplete)),
  ]);
  assert.deepEqual(
    audits.filter((audit) => audit.violations.length),
    [],
  );
}

try {
  if (process.argv[3] === "appearance") {
    await appearance();
    await appearanceGivesFocusBack();
  } else await review();
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
