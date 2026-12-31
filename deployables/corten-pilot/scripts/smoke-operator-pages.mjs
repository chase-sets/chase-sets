// Run via tests::operator_pages against the real admin router and its loopback API: every admin
// page the workbench review does not open, drawn whole from fixtures on a phone and a desktop in
// both themes, with the dialogs its buttons open. As `promotes`, via tests::observation_promotion, one
// observation is promoted and refused from its page, with and without a script.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { looseFolds } from "./closed-folds.mjs";
import { plainFigures } from "./figures.mjs";
import { rivalActions } from "./leading-actions.mjs";
import { createVisualEvidenceRecorder } from "./visual-evidence.mjs";

const [origin, scenario] = process.argv.slice(2);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

/** `[name, address, session, status]`: the session is the fixture's actor, `null` for a visitor. */
const PAGES = [
  ["home", "/", "staff"],
  ["sign-in", "/access/sign-in", null],
  ["account-select", "/access/account-select", null],
  ["magic-link", "/access/sign-in/magic?token=used", null, 401],
  ["access-accounts", "/access/accounts", "access-staff"],
  ["access-users", "/access/users", "access-staff"],
  ["access-memberships", "/access/memberships", "access-staff"],
  ["access-invitations", "/access/invitations", "access-staff"],
  ["access-api-keys", "/access/api-keys", "access-staff"],
  ["access-sessions", "/access/sessions", "access-staff"],
  ["access-session", "/access/sessions/ses_1", "access-staff"],
  ["account", "/access/accounts/acc_1", "access-admin"],
  ["account-team", "/access/accounts/acc_1?tab=team", "access-admin"],
  ["account-membership", "/access/accounts/acc_1?tab=team&membership=mem_1", "access-admin"],
  ["account-user", "/access/accounts/acc_1?tab=team&user=usr_2", "access-admin"],
  ["account-api", "/access/accounts/acc_1?tab=api-access", "access-admin"],
  ["account-audit", "/access/accounts/acc_1?tab=audit", "access-admin"],
  ["account-photos-off", "/access/accounts/acc_staff", "access-admin"],
  ["account-photos-on", "/access/accounts/acc_staff_on", "access-admin"],
  ["account-photos-unlisted", "/access/accounts/acc_staff_unlisted", "access-admin"],
  ["account-photos-unread", "/access/accounts/acc_staff_unread", "access-admin"],

  ["postage", "/commerce/postage-policies", "staff"],
  ["postage-policy", "/commerce/postage-policies?policy=opp_seed", "staff"],
  ["intake", "/commerce/return-intake?facilityId=fac_1", "intake-manager"],
  ["intake-return", "/commerce/return-intake?facilityId=fac_1&identifier=RS-1", "intake-manager"],
  ["intake-done", "/commerce/return-intake?facilityId=fac_1&identifier=RS-DONE", "intake-manager"],
  ["recovered", "/commerce/recovered-items", "recovery-manager"],
  ["recovered-item", "/commerce/recovered-items?item=rci_1", "recovery-manager"],
  ["terms", "/commerce/terms", "terms-viewer"],
  ["terms-agreement", "/commerce/terms?agreement=cag_1", "terms-viewer"],
  ["terms-schedule", "/commerce/terms?schedule=cts_next", "terms-viewer"],
  ["terms-create", "/commerce/terms?create=schedule", "terms-viewer"],
  ["money-health", "/commerce/money-health", "payouts-viewer"],
  ["payouts", "/commerce/payout-operations?filter=failed&job=job_1", "payouts-operator"],
  ["wallet", "/commerce/wallet-workbench/acc_1?accountName=Card%20Vault", "wallet-admin"],

  ["campaign", "/growth/campaign-analytics", "growth-viewer"],
  ["waitlist", "/growth/waitlist", "growth-viewer"],
  ["promo", "/growth/promo-bar", "growth-viewer"],
  ["promo-edit", "/growth/promo-bar?edit=pbm_off", "growth-viewer"],
  ["promo-delete", "/growth/promo-bar?delete=pbm_off", "growth-viewer"],
  ["shopping", "/growth/google-shopping?search=box", "shopping-viewer"],
  ["shopping-row", "/growth/google-shopping?selected=google-shopping%3Alisting%3Alst_a", "shopping-viewer"],
  ["shopping-job", "/growth/google-shopping?job=gsj_1&queued=full-sync", "shopping-viewer"],

  ["listing-evidence", "/platform/listing-evidence-policy", "evidence-manager"],
  ["offer-economics", "/platform/insights/offer-economics", "insights-viewer"],
  ["ops-dashboard", "/platform/insights/ops-dashboard?rangeDays=7&granularity=weekly", "insights-viewer"],
  ["policy-console", "/platform/policy-console", "policy-manager"],
  ["policy", "/platform/policy-console/settlement.clearance-window", "policy-manager"],
  ["projections", "/platform/projections", "projections-operator"],
  ["projections-operation", "/platform/projections?selected=op_run", "projections-operator"],
  ["projections-poison", "/platform/projections?selected=poison-event%3Aevt_1", "projections-operator"],
  [
    "projections-group",
    "/platform/projections?selected=settlement%3Asettlement-fulfillment-source-projection",
    "projections-operator",
  ],
  [
    "projections-blocked",
    "/platform/projections?selected=settlement-fulfillment-source-projection%3Afulfillment%3Av2%3Afulfillment.shipment-shp_1",
    "projections-operator",
  ],
  ["projections-reference", "/platform/projections/reference", "ops"],
  ["provider-connections", "/platform/provider-connections", "providers-admin"],

  ["reported", "/support/reported-content", "moderator"],
  ["reported-listing", "/support/reported-content/listing/lst_1", "moderator"],
  ["reported-review", "/support/reported-content/review/rev_1", "moderator"],
  ["risk-alerts", "/support/risk-alerts", "moderator"],
  ["risk-alert", "/support/risk-alerts/ral_1", "moderator"],
  ["reference-lookup", "/support/reference-lookup", "platform-support-operator"],
  ["reference-lookup-found", "/support/reference-lookup?reference=ORD-OFFSITE", "platform-support-operator"],
  ["csat", "/support/csat?ratings=4", "feedback-viewer"],
  ["feedback", "/support/platform-feedback", "feedback-manager"],
  ["feedback-item", "/support/platform-feedback/pfb_1", "feedback-manager"],
  ["feedback-attention", "/support/customer-feedback/attention", "platform-support-viewer"],
  ["requests", "/support/requests", "support-agent"],
  ["request", "/support/requests?requestId=req_1", "support-agent"],
  ["request-remedy", "/support/requests?requestId=req_remedy", "support-remedies"],
  ["ebay-deletion", "/support/ebay-account-deletion", "support-agent"],

  ["catalog", "/catalog", "staff"],
  ["dimensions", "/catalog/dimensions", "staff"],
  ["dimensions-job", "/catalog/dimensions?job=job_done", "staff"],
  ["dimensions-bulk", "/catalog/dimensions/bulk?action=deprecate&mode=ids&ids=dim_seed", "staff"],
  ["dimension", "/catalog/dimensions/dim_seed", "staff"],
  ["dimension-option", "/catalog/dimensions/dim_seed/options/chc_a", "staff"],
  ["fields", "/catalog/fields", "staff"],
  ["field", "/catalog/fields/fld_seed", "staff"],
  ["categories", "/catalog/categories", "staff"],
  ["category", "/catalog/categories/ctg_seed", "staff"],
  ["components", "/catalog/components", "staff"],
  ["component", "/catalog/components/cmp_seed", "staff"],
  ["blueprints", "/catalog/blueprints", "staff"],
  ["blueprint", "/catalog/blueprints/bpr_seed", "staff"],
  ["templates", "/catalog/display-templates", "staff"],
  ["template", "/catalog/display-templates/dtp_seed", "staff"],
  ["reference-types", "/catalog/reference-types", "staff"],
  ["reference-type", "/catalog/reference-types/rft_seed", "staff"],
  ["reference-records", "/catalog/reference-records", "staff"],
  ["reference-record-new", "/catalog/reference-records/new?type_key=product-line", "staff"],
  ["reference-record", "/catalog/reference-records/ref_seed", "staff"],
  ["reference-record-edit", "/catalog/reference-records/ref_seed/edit", "staff"],
  ["items", "/catalog/catalog-items", "staff"],
  ["items-job", "/catalog/catalog-items?job=job_edit", "staff"],
  ["item", "/catalog/catalog-items/cat_box", "staff"],
  ["item-full", "/catalog/catalog-items/cat_full", "staff"],
  ["item-bare", "/catalog/catalog-items/cat_named_bare", "staff"],
  ["item-bare-publish", "/catalog/catalog-items/cat_named_bare/publish", "staff"],
  ["item-filling", "/catalog/catalog-items/cat_named_filling", "staff"],
  ["item-filling-publish", "/catalog/catalog-items/cat_named_filling/publish", "staff"],
  ["coverage", "/catalog/scope-coverage", "staff"],
  ["coverage-scope", "/catalog/scope-coverage/scp_paf", "staff"],
  ["scopes", "/catalog/scopes", "staff"],
  ["scope", "/catalog/scopes/scp_paf", "staff"],
  ["proposed-sets", "/catalog/scopes/proposed", "staff"],
  ["sync-batches", "/catalog/scopes/sync-batches", "staff"],
  ["sync-batch", "/catalog/scopes/sync-batches?batchId=ssb_1", "staff"],
  ["observation", "/catalog/source-observations/obs_card", "staff"],
  ["observation-under-way", "/catalog/source-observations/obs_product?job=job_queued", "staff"],
  ["observation-finished", "/catalog/source-observations/obs_product?job=job_promoted", "staff"],
  ["observation-stopped", "/catalog/source-observations/obs_product?job=job_failed", "staff"],
  ["observation-promoted", "/catalog/source-observations/obs_done", "staff"],
  ["provider", "/catalog/providers/tcgplayer", "catalog-admin"],
  ["health", "/catalog/integrations/health", "staff"],
  ["health-unread", "/catalog/integrations/health?providerKey=down", "staff"],
];

const folder = new URL("../../../artifacts/corten-pilot/", import.meta.url);
const recorder = createVisualEvidenceRecorder({
  output: fileURLToPath(new URL("operator-pages.json", folder)),
  producer: "smoke-operator-pages",
});
const problems = [];
const NARROWEST = 320;

/** Runs in the page: controls too small to tap, words cut off by their control, controls past the
 * edge of the box that scrolls or clips them, words broken in two, menu entries off the screen,
 * parts in the page's margin, tables wider than their box, uneven rows. */
function measure({ phone, scope }) {
  const root = document.querySelector(scope);
  const visible = (el) => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 1;
  const name = (el) =>
    (el.getAttribute("aria-label") || el.textContent.trim() || el.getAttribute("name") || el.tagName)
      .replace(/\s+/g, " ")
      .slice(0, 48);
  const buttons = [...root.querySelectorAll('button, summary, a[class*="button__button"]')].filter(visible);
  const typed = 'input:not([type="hidden"], [type="checkbox"], [type="radio"]), select, textarea';
  const found = [];
  if (phone) {
    for (const el of [...buttons, ...[...root.querySelectorAll(typed)].filter(visible)]) {
      // A field in an input group is tapped anywhere in the group's box.
      const { width, height } = (el.closest('[class*="input-group"]') ?? el).getBoundingClientRect();
      if (width < 43.5 || height < 43.5)
        found.push(`small target ${Math.round(width)}x${Math.round(height)}: ${name(el)}`);
    }
  }
  for (const el of buttons) {
    if (el.matches("summary")) continue;
    const box = el.getBoundingClientRect();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode;
      if (!text.data.trim() || !visible(text.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(text);
      const words = range.getBoundingClientRect();
      const held = text.parentElement;
      const cut = getComputedStyle(held).overflowX !== "visible" && held.scrollWidth > held.clientWidth + 1;
      const spills = [box.left - words.left, words.right - box.right, box.top - words.top, words.bottom - box.bottom];
      if (cut || Math.max(...spills) > 1) found.push(`cut or spilling words: ${name(el)}`);
    }
  }
  const entries = phone ? [...root.querySelectorAll("[data-admin-bottom-nav] > ul > li")].filter(visible) : [];
  // The bar is fixed, so an entry past the screen's edge makes nothing scroll.
  for (const el of entries) {
    const { left, right } = el.getBoundingClientRect();
    if (left < -1 || right > document.documentElement.clientWidth + 1)
      found.push(`a menu entry off the screen: ${name(el)}`);
  }
  const whole = [...root.querySelectorAll('h1, [class*="badge__badge"]')].filter(visible);
  for (const el of [...entries, ...whole]) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      // An email address or an id has to break somewhere, and a hyphen is a place to.
      for (const word of walker.currentNode.data.matchAll(/(?<!\S)[^\s@]{1,20}(?!\S)/g)) {
        if (word[0].includes("-")) continue;
        const range = document.createRange();
        range.setStart(walker.currentNode, word.index);
        range.setEnd(walker.currentNode, word.index + word[0].length);
        if (range.getClientRects().length > 1) found.push(`a word broken in two: ${word[0]}`);
      }
    }
  }
  const inRows = [...root.querySelectorAll("td a, td select")].filter(visible);
  for (const el of new Set([...buttons, ...inRows])) {
    if (el.matches('[role="tab"]')) continue;
    let box = el.parentElement;
    while (box && getComputedStyle(box).overflowX === "visible") box = box.parentElement;
    if (!box || box === document.body || box === document.documentElement) continue;
    const [own, edge] = [el.getBoundingClientRect(), box.getBoundingClientRect()];
    if (own.right > edge.right + 1 || own.left < edge.left - 1) found.push(`past its box's edge: ${name(el)}`);
  }
  // The page's margin takes up to its own width of too much, so nothing scrolls and only the eye sees it.
  const main = root.querySelector("main");
  if (main) {
    const [box, style] = [main.getBoundingClientRect(), getComputedStyle(main)];
    const [start, end] = [box.left + parseFloat(style.paddingLeft), box.right - parseFloat(style.paddingRight)];
    const parts =
      "section, form, fieldset, header, footer, nav, aside, article, figure, details, div, dl, ul, ol, p, pre, table";
    for (const el of [...main.querySelectorAll(parts)].filter(visible)) {
      let held = el.parentElement;
      while (held !== main && getComputedStyle(held).overflowX === "visible") held = held.parentElement;
      if (held !== main || el.closest("dialog, [popover]")) continue;
      // A message over the page, such as a toast, has no margin to keep.
      let over = el;
      while (over !== main && getComputedStyle(over).position !== "fixed") over = over.parentElement;
      if (over !== main) continue;
      const { left, right } = el.getBoundingClientRect();
      if (right > end + 1 || left < start - 1)
        found.push(`in the page's margin by ${Math.round(Math.max(right - end, start - left))}px: ${name(el)}`);
    }
  }
  for (const table of [...root.querySelectorAll("table")].filter(visible)) {
    let box = table;
    while (box && getComputedStyle(box).overflowX === "visible") box = box.parentElement;
    if (!box || box === document.body || box === document.documentElement) continue;
    const hidden = box.scrollWidth - box.clientWidth;
    if (hidden > 1) found.push(`a table hides ${hidden}px sideways: ${table.textContent.trim().slice(0, 40)}`);
  }
  const drawn = buttons.filter((el) => /button__button/.test(el.className));
  for (const [i, el] of drawn.entries()) {
    const next = drawn[i + 1];
    if (!next || next.parentElement !== el.parentElement) continue;
    const [a, b] = [el.getBoundingClientRect(), next.getBoundingClientRect()];
    const sameRow = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > Math.min(a.height, b.height) / 2;
    if (sameRow && Math.abs(a.height - b.height) > 1) {
      found.push(`uneven buttons ${Math.round(a.height)}/${Math.round(b.height)}: ${name(el)}, ${name(next)}`);
    }
  }
  return found;
}

async function review(browser, width, theme) {
  const phone = width < 600;
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: phone ? 844 : 940 },
    hasTouch: phone,
    isMobile: phone,
    colorScheme: theme,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const request = route.request();
    const ours = new URL(request.url()).origin === origin;
    if (ours && request.method() === "GET") return route.continue();
    // A fixture's pictures live on hosts that do not exist.
    if (ours || request.resourceType() !== "image") problems.push(`${request.method()} off-fixture or write request`);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  let at = "";
  page.on("pageerror", (error) => problems.push(`${at}: ${error.message}`));

  async function inspect(name, scope) {
    at = `${name} ${theme} ${width}`;
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    if (wide > width + 1) problems.push(`${at}: scrolls sideways to ${wide}`);
    for (const found of await page.evaluate(measure, { phone, scope })) problems.push(`${at}: ${found}`);
    const rivals = await rivalActions(page, scope === "body" ? "main" : scope);
    if (rivals.length) problems.push(`${at}: more than one filled button: ${rivals.join(" | ")}`);
    for (const figure of await plainFigures(page, scope)) problems.push(`${at}: not in the figures' face: ${figure}`);
    for (const [title, spare] of await looseFolds(page.locator(scope)))
      problems.push(`${at}: ${spare}px left under a closed fold: ${title}`);
    const picture = fileURLToPath(new URL(`operator-page-${name}-${theme}-${width}.png`, folder));
    // A picture of the whole page would draw the phone's fixed bar across its middle.
    const fullPage = scope === "body";
    const bar = (visibility) =>
      page.evaluate((value) => {
        const nav = document.querySelector("[data-admin-bottom-nav]");
        if (nav) nav.style.visibility = value;
      }, visibility);
    if (fullPage) await bar("hidden");
    await recorder.capture(page, picture, { theme, state: "ready", fullPage });
    if (fullPage) await bar("");
  }

  for (const [name, path, session, expected = 200] of PAGES) {
    await context.clearCookies();
    await context.addCookies([
      { name: "chase_sets_color_mode", value: theme, url: origin },
      session === null
        ? { name: "chase_sets_account_selection", value: "sel_1", url: origin }
        : { name: "chase_sets_session", value: session, url: origin },
    ]);
    at = `${name} ${theme} ${width}`;
    const answer = await page.goto(path, { waitUntil: "load" });
    if (answer.status() !== expected) {
      problems.push(`${at}: answered ${answer.status()}`);
      continue;
    }
    await page.evaluate(() => document.fonts.ready);
    await inspect(name, "body");
    // A dialog is drawn alike in both themes, so each width opens it in one. The narrowest has only dark.
    if (width !== NARROWEST && theme !== (phone ? "light" : "dark")) continue;
    if (await page.locator("dialog:modal").count()) continue;
    const dialogs = await page
      .locator('main button[command="show-modal"]:not([disabled])')
      .evaluateAll((openers) => [
        ...new Set(openers.filter((el) => el.checkVisibility()).map((el) => el.getAttribute("commandfor"))),
      ]);
    for (const id of dialogs.slice(0, 4)) {
      const opener = page.locator(`main button[command="show-modal"][commandfor="${id}"]:visible`).first();
      await opener.click();
      const dialog = page.locator(`dialog[id="${id}"]:modal`);
      await expect(dialog).toBeVisible();
      await inspect(`${name}-${id.replace(/[^\w-]+/g, "_")}`, `dialog[id="${id}"]`);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
  }
  await context.close();
  console.log("Operator pages:", width, theme, PAGES.length);
}

/**
 * A change refused without a script: the page is drawn again from its top, and the form is far down
 * it, so the browser has to go to the refusal by itself.
 */
const REFUSED = [
  {
    name: "publish",
    session: "staff",
    path: "/catalog/catalog-items/cat_named_ready",
    words: "blueprint must be active before publish",
    async press(page) {
      await page.getByRole("button", { name: "Publish", exact: true }).first().click();
      const publish = page.getByRole("dialog").getByRole("button", { name: "Publish", exact: true });
      await Promise.all([page.waitForURL("**/publish"), publish.click()]);
    },
  },
  {
    name: "photos",
    session: "access-admin",
    path: "/access/accounts/acc_staff_late",
    words: "You signed in more than 15 minutes ago",
    async press(page) {
      await page.getByRole("button", { name: "Let them open photos" }).click();
    },
  },
];

async function refused(browser, width, { name, session, path, words, press }) {
  const phone = width < 600;
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: phone ? 844 : 940 },
    hasTouch: phone,
    isMobile: phone,
    colorScheme: "light",
    reducedMotion: "reduce",
    javaScriptEnabled: false,
  });
  await context.addCookies([
    { name: "chase_sets_color_mode", value: "light", url: origin },
    { name: "chase_sets_session", value: session, url: origin },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(path);
  await press(page);
  const refusal = page.getByRole("alert").filter({ hasText: words });
  await expect(refusal, `the refused ${name} at ${width}`).toBeInViewport({ ratio: 1 });
  const picture = fileURLToPath(new URL(`operator-page-refused-${name}-light-${width}.png`, folder));
  await page.screenshot({ path: picture });
  await context.close();
  console.log("Refusal in view without a script:", name, width);
}

/** Promote on an observation's page: refused by its preview, and started, up to the job's link. */
async function promotes(browser, width, theme, scripted) {
  const phone = width < 600;
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: phone ? 844 : 940 },
    hasTouch: phone,
    isMobile: phone,
    colorScheme: theme,
    reducedMotion: "reduce",
    javaScriptEnabled: scripted,
    serviceWorkers: "block",
  });
  await context.addCookies([
    { name: "chase_sets_color_mode", value: theme, url: origin },
    { name: "chase_sets_session", value: "staff", url: origin },
  ]);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const promote = page.getByRole("button", { name: "Promote", exact: true });
  const picture = (state) =>
    page.screenshot({
      path: fileURLToPath(
        new URL(`observation-${state}-${scripted ? "script" : "plain"}-${theme}-${width}.png`, folder),
      ),
    });

  await page.goto("/catalog/source-observations/obs_blocked", { waitUntil: "load" });
  await promote.click();
  const refusal = page.getByRole("alert").filter({ hasText: "The card has no category yet." });
  await expect(refusal, `the refused promotion at ${width}`).toBeInViewport({ ratio: 1 });
  await expect(promote).toBeEnabled();
  await picture("refused");

  await page.goto("/catalog/source-observations/obs_product", { waitUntil: "load" });
  await promote.click();
  await page.waitForURL("**/obs_product?*job=job_queued*");
  await expect(page.getByText("This observation is being promoted.")).toBeInViewport({ ratio: 1 });
  await expect(promote).toHaveCount(0);
  const again = page.getByRole("link", { name: "Check again" });
  assert.ok((await again.boundingBox()).width < 200, "the link is as wide as its words");
  await picture("started");
  // With a script the answer is a patch of the page, not a new one.
  const [answered] = await Promise.all([
    page.waitForResponse((answer) => new URL(answer.url()).searchParams.get("job") === "job_queued"),
    again.click(),
  ]);
  assert.equal(answered.status(), 200);
  await expect(page.getByText("This observation is being promoted.")).toBeVisible();
  await context.close();
  console.log("Promoted from its page:", width, theme, scripted ? "with a script" : "without a script");
}

const browser = await chromium.launch();
try {
  if (scenario === "promotes") {
    for (const width of [390, 1280])
      for (const theme of ["light", "dark"])
        for (const scripted of [true, false]) await promotes(browser, width, theme, scripted);
  } else {
    await drawn(browser);
  }
} finally {
  await browser.close();
}

/** Every page of the list, and the refusals. */
async function drawn(browser) {
  for (const width of [390, 1280]) for (const change of REFUSED) await refused(browser, width, change);
  for (const width of [390, 1280]) for (const theme of ["light", "dark"]) await review(browser, width, theme);
  // The narrowest phone, once: what stacks, and the bar at the bottom.
  await review(browser, NARROWEST, "dark");
  await recorder.write();
  for (const problem of problems) console.log("Problem:", problem);
  console.log("Operator pages drawn:", recorder.entries.length, "problems:", problems.length);
  assert.equal(problems.length, 0, "admin pages have problems (listed above)");
}
