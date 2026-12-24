// Reads the Support Request participant page pilot in a browser as marketplace's seed seller, with
// JavaScript and without it, against the real platform API, and compares it with Platform
// Operations' own answer and with marketplace's page: the case's reference, who acts next (the detail
// read's participantPolicy), one timeline entry per moment the API holds, and
// which of the viewer's forms are shown. A case the seller is not on answers 404. Then the page at
// 390 px. It reads only: it never submits a form.
// Usage: node scripts/smoke-market-support.mjs [pilot-url] [state-file] [marketplace-url] [api-url]
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createVisualEvidenceRecorder } from "./visual-evidence.mjs";

const [
  base = "http://localhost:7794",
  stateFile = "../../artifacts/corten-pilot/marketplace-state.json",
  web = "http://localhost:7753",
  api = "http://localhost:7762",
] = process.argv.slice(2);
// The support seed's cases (bounded-contexts/platform-operations/support/seed-support/ids.ts): the
// demo account sells the order they are on.
const cases = [
  "sup_seed_active_product_not_received",
  "sup_seed_self_service_product_damaged",
  "sup_seed_resolved_partial_refund",
];
let failures = 0;

function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
}

const browser = await chromium.launch();
const visualEvidence = createVisualEvidenceRecorder({
  output: fileURLToPath(
    new URL("../../../artifacts/corten-pilot/visual-evidence-market-support.json", import.meta.url),
  ),
  producer: "smoke-market-support",
});

async function capture(page, filename, metadata = {}) {
  await visualEvidence.capture(page, fileURLToPath(new URL(filename, import.meta.url)), metadata);
}

async function context(javaScriptEnabled, viewport, appearance = {}) {
  const ctx = await browser.newContext({
    storageState: stateFile,
    javaScriptEnabled,
    ...(viewport ? { viewport } : {}),
    ...(appearance.theme ? { colorScheme: appearance.theme } : {}),
    ...(appearance.reducedMotion ? { reducedMotion: appearance.reducedMotion } : {}),
    ...(appearance.forcedColors ? { forcedColors: appearance.forcedColors } : {}),
  });
  if (appearance.theme) {
    await ctx.addCookies([
      { name: "chase_sets_color_mode", value: appearance.theme, url: new URL(base).origin, httpOnly: true },
    ]);
  }
  const page = await ctx.newPage();
  page.setDefaultTimeout(30_000);
  const problems = [];
  page.on("console", (m) => m.type() === "error" && page.url().startsWith(base) && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(String(e)));
  return { ctx, page, problems };
}

async function inspectPhone(page, problems, label) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  check(overflow === 0, `${label}: nothing scrolls sideways at 390 px (${overflow})`);
  const small = await page
    .locator("main a, main button, main input:not([type=hidden]), main select, main textarea")
    .evaluateAll((controls) =>
      controls
        .filter((c) => c.getClientRects().length > 0 && c.getBoundingClientRect().height < 40)
        .map((c) => c.textContent?.trim() || c.getAttribute("name")),
    );
  check(small.length === 0, `${label}: every control is at least 40 px tall (${small.join(", ") || "all"})`);
}

async function recordLoadingEvidence(page, label) {
  const evidence = await page.evaluate(() => {
    const [navigation] = performance.getEntriesByType("navigation");
    return {
      domContentLoadedMs: navigation?.domContentLoadedEventEnd ?? null,
      busy: document.querySelector("main")?.getAttribute("aria-busy") ?? null,
    };
  });
  check(evidence.domContentLoadedMs !== null, `${label}: loading evidence has navigation timing`);
  console.log("Loading evidence:", label, JSON.stringify(evidence));
}

const terminal = (status) => ["resolved", "closed", "cancelled"].includes(status);

/** Who acts next, as the API's participantPolicy says. */
function nextActor(request) {
  return request.participantPolicy?.nextActor ?? null;
}

/** The moments marketplace's timeline shows. */
function moments(request) {
  return (
    1 +
    request.evidence.length +
    request.responses.filter((r) => r.offerId === null).length +
    request.offers.length +
    request.offers.filter((o) => o.decidedAt).length +
    (request.escalated_at ? 1 : 0) +
    (request.resolution ? 1 : 0) +
    (request.closed_at ? 1 : 0)
  );
}

let seen = 0;
for (const javaScriptEnabled of [true, false]) {
  const label = javaScriptEnabled ? "with JavaScript" : "without JavaScript";
  const { ctx, page, problems } = await context(javaScriptEnabled);
  const session = await (await page.request.get(`${api}/api/auth/session`)).json();
  const account = session.actor?.accountId;
  for (const id of cases) {
    const read = await page.request.get(`${api}/api/marketplace/support-requests/${id}`);
    if (!read.ok()) {
      console.log(`skip ${id}: the API answers ${read.status()} (not seeded here)`);
      continue;
    }
    seen += 1;
    const request = await read.json();
    const role =
      request.buyer_account_id === account ? "buyer" : request.seller_account_id === account ? "seller" : null;
    const answer = await page.goto(`${base}/account/support/${id}`);
    await recordLoadingEvidence(page, `${label}: ${id}`);
    if (!role) {
      check(
        answer?.status() === 404,
        `${label}: ${id}: a case the account is not on is Not found (${answer?.status()})`,
      );
      continue;
    }
    check(answer?.status() === 200, `${label}: ${id}: the page answers 200 (${answer?.status()})`);
    if (javaScriptEnabled) await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
    const reference = request.display_reference || request.support_request_id;
    check(
      (await page.locator("h1").textContent())?.trim() === request.flow.title,
      `${label}: ${id}: titled ${request.flow.title}`,
    );
    check(
      await page.locator("header").getByText(reference, { exact: true }).isVisible(),
      `${label}: ${id}: names ${reference}`,
    );
    const next = nextActor(request);
    const title = (await page.locator("#support-next-title").textContent())?.trim();
    const expected = terminal(request.status)
      ? null
      : next === role
        ? "You need to act"
        : next === "support"
          ? "Support is reviewing this case"
          : `Waiting on ${next === "buyer" ? "buyer" : "seller"} until the deadline`;
    check(expected === null || title === expected, `${label}: ${id}: who acts next, as the API says (${title})`);
    const entries = await page.locator("[data-support-moment]").count();
    check(
      entries === moments(request),
      `${label}: ${id}: a timeline entry per moment (${entries} of ${moments(request)})`,
    );
    const forms = await page
      .locator('input[name="intent"]')
      .evaluateAll((inputs) => inputs.map((i) => i.getAttribute("value")));
    const writes = forms.filter((f) => f !== "check-status");
    if (next !== role)
      check(
        writes.length === 0,
        `${label}: ${id}: no forms while it is not the viewer's turn (${writes.join(", ") || "none"})`,
      );
    if (next === role && request.pending_offer)
      check(writes.includes("accept-offer"), `${label}: ${id}: the offer to decide`);
    check(!forms.includes("check-status"), `${label}: ${id}: nothing to check on a fresh read`);

    if (javaScriptEnabled) {
      const theirs = await ctx.newPage();
      await theirs.goto(`${web}/account/support/${id}`, { waitUntil: "networkidle", timeout: 120_000 });
      const text = (await theirs.locator("main").innerText()).replace(/\s+/g, " ");
      check(text.includes(reference), `${id}: marketplace's page is the same case`);
      check(!title || text.includes(title), `${id}: marketplace's page says the same about who acts next`);
      await theirs.close();
    }
  }
  const seenBefore = problems.length;
  const missing = await page.goto(`${base}/account/support/sup_does_not_exist`);
  await recordLoadingEvidence(page, `${label}: missing`);
  check(missing?.status() === 404, `${label}: a case that does not exist is Not found (${missing?.status()})`);
  // The browser logs that page's own 404 as an error; anything else it logs still counts.
  const logged = [
    ...problems.slice(0, seenBefore),
    ...problems.slice(seenBefore).filter((p) => !/status of 404/.test(p)),
  ];
  check(logged.length === 0, `${label}: no console errors (${logged.join(" | ")})`);
  await ctx.close();
}
check(seen > 0, `the seed's cases were read (${seen / 2} of ${cases.length})`);

// Compact phone, phone and tablet establish the responsive contract before the desktop capture.
for (const viewport of [
  { name: "phone-compact", width: 320, height: 640 },
  { name: "phone", width: 390, height: 844 },
  { name: "tablet", width: 768, height: 1024 },
]) {
  const { ctx, page, problems } = await context(true, viewport, { theme: "light" });
  await page.goto(`${base}/account/support/${cases[0]}`);
  await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
  if (viewport.width < 600) await inspectPhone(page, problems, viewport.name);
  check((await page.locator("main h1").count()) === 1, `${viewport.name}: one support landmark`);
  check(problems.length === 0, `${viewport.name}: no console errors (${problems.join(" | ")})`);
  await capture(page, `../../../artifacts/corten-pilot/support-${viewport.name}.png`, {
    fullPage: true,
    theme: "light",
    state: "ready",
  });
  await ctx.close();
}

for (const theme of ["light", "dark"]) {
  for (const reducedMotion of ["reduce", "no-preference"]) {
    for (const forcedColors of ["none", "active"]) {
      const label = `matrix ${theme}/${reducedMotion}/${forcedColors}`;
      const { ctx, page, problems } = await context(
        true,
        { width: 390, height: 844 },
        {
          theme,
          reducedMotion,
          forcedColors,
        },
      );
      await page.goto(`${base}/account/support/${cases[0]}`);
      await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
      check((await page.locator("html").getAttribute("data-theme")) === theme, `${label}: theme is ${theme}`);
      check(
        await page.evaluate(
          (expected) => matchMedia("(forced-colors: active)").matches === (expected === "active"),
          forcedColors,
        ),
        `${label}: forced colors is ${forcedColors}`,
      );
      check(
        await page.evaluate(
          (expected) => matchMedia("(prefers-reduced-motion: reduce)").matches === (expected === "reduce"),
          reducedMotion,
        ),
        `${label}: motion preference is ${reducedMotion}`,
      );
      if (forcedColors === "active") {
        const focusTarget = page.locator("main a:visible, main button:visible").first();
        check((await focusTarget.count()) === 1, `${label}: support has a keyboard action`);
        await focusTarget.focus();
        check(
          await focusTarget.evaluate((el) => document.activeElement === el),
          `${label}: support action receives focus`,
        );
        const focusStyle = await focusTarget.evaluate((el) => {
          const style = getComputedStyle(el);
          return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
        });
        check(focusStyle.outlineStyle !== "none", `${label}: support focus outline is visible`);
        check(Number.parseFloat(focusStyle.outlineWidth) > 0, `${label}: support focus outline has width`);
      }
      await inspectPhone(page, problems, label);
      await capture(
        page,
        `../../../artifacts/corten-pilot/support-${theme}-${reducedMotion === "reduce" ? "reduced" : "normal"}-${forcedColors === "active" ? "forced" : "normal"}-390.png`,
        { fullPage: true, theme, state: "ready" },
      );
      check(problems.length === 0, `${label}: no console errors (${problems.join(" | ")})`);
      await ctx.close();
    }
  }
}
{
  const { ctx, page } = await context(true, { width: 1280, height: 900 }, { theme: "light" });
  await page.goto(`${base}/account/support/${cases[0]}`);
  await capture(page, "../../../artifacts/corten-pilot/support-1280.png", {
    fullPage: true,
    theme: "light",
    state: "ready",
  });
  await ctx.close();
}

await browser.close();
await visualEvidence.write();
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
