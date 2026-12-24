// Reads the Seller Desk home pilot in a browser as marketplace's seed seller, with JavaScript and
// without it, against the real platform API, and compares it with the API's own answers: the queue's
// count and one row per item in the API's order, each row's link (an import's to its page, every
// other as the queue gives it), the sources the API could not read named without its internal
// reason, and the open orders and active listings figures. Then the page at 390 px. Only reads.
// Usage: node scripts/smoke-market-desk.mjs [pilot-url] [state-file] [api-url]   (state from scripts/sign-in.mjs)
import { chromium } from "@playwright/test";

const [
  base = "http://localhost:7794",
  stateFile = "../../artifacts/corten-pilot/marketplace-state.json",
  api = "http://localhost:7762",
] = process.argv.slice(2);
const desk = `${base}/account/desk`;
let failures = 0;

function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
}

const browser = await chromium.launch();

async function context(javaScriptEnabled, viewport) {
  const ctx = await browser.newContext({
    storageState: stateFile,
    javaScriptEnabled,
    ...(viewport ? { viewport } : {}),
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  const problems = [];
  page.on("console", (m) => m.type() === "error" && page.url().startsWith(base) && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(String(e)));
  return { ctx, page, problems };
}

/** What the API answers the seller. */
async function apiRead(page, path) {
  const answer = await page.request.get(`${api}/api/marketplace/account${path}`);
  return answer.ok() ? answer.json() : null;
}

/** Where the pilot sends a deep link the API gives: the import drawer the queue names is a page. */
function expected(href) {
  const batch = /^\/account\/desk\?drawer=resolution-drawer&entity=([^&/?#]+)$/.exec(href)?.[1];
  return batch ? `/account/inventory/imports/${batch}` : href;
}

for (const javaScriptEnabled of [true, false]) {
  const label = javaScriptEnabled ? "with JavaScript" : "without JavaScript";
  const { ctx, page, problems } = await context(javaScriptEnabled);
  const answer = await page.goto(desk);
  check(answer?.status() === 200, `${label}: the Desk answers 200 (${answer?.status()})`);
  if (javaScriptEnabled) await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
  check((await page.locator("h1").textContent())?.trim() === "Seller Desk", `${label}: the page renders in the shell`);
  const queue = await apiRead(page, "/seller-attention-queue");
  const counts = await apiRead(page, "/listings?limit=1&offset=0");
  const orders = await apiRead(page, "/sales/order-capacity");
  check(queue !== null, "the API answers the queue");
  const rows = page.locator("[data-seller-desk-item]");
  check(
    (await page.getByText(`${queue.rollup.total} to handle`).count()) === (queue.rollup.total > 0 ? 1 : 0),
    `${label}: the count is the API's, and none for an empty queue (${queue.rollup.total})`,
  );
  const ids = await rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-seller-desk-item")));
  check(
    JSON.stringify(ids) === JSON.stringify(queue.items.map((item) => item.id)),
    `${label}: a row per item, in the API's order (${ids.length})`,
  );
  for (const item of queue.items) {
    const href = await page.locator(`[data-seller-desk-item="${item.id}"] a`).getAttribute("href");
    check(href === expected(item.deepLink.href), `${label}: ${item.id} links to ${href}`);
  }
  const summaries = await rows
    .locator("a")
    .evaluateAll((links) =>
      links.map((a) => document.getElementById(a.getAttribute("aria-describedby") ?? "")?.textContent ?? ""),
    );
  check(
    summaries.every((s) => s.trim() !== "" && !/\{[A-Za-z]+\}/.test(s)),
    `${label}: every link is described by a summary with its words filled in`,
  );
  const unavailable = queue.sources.filter((source) => source.status === "unavailable");
  const banner = page.locator('[data-seller-desk-degraded="true"]');
  check(
    (await banner.count()) === (unavailable.length > 0 ? 1 : 0),
    `${label}: the degraded banner when the API marks a source unavailable (${unavailable.length})`,
  );
  if (unavailable.length > 0) {
    const said = (await banner.textContent()) ?? "";
    const all = unavailable.length === queue.sources.length && queue.items.length === 0;
    check(
      (await banner.locator("li").count()) === (all ? 0 : unavailable.length),
      `${label}: one line per unavailable source, or none when nothing could be read`,
    );
    check((await page.getByText("Nothing needs you", { exact: true }).count()) === 0, `${label}: not an all-clear`);
    check(
      !unavailable.some((source) => source.reason && said.includes(source.reason)),
      `${label}: without the API's internal reason`,
    );
  }
  const figure = async (name) =>
    (
      await page
        .locator("main dl > div")
        .filter({ has: page.locator("dt", { hasText: new RegExp(`^${name}$`) }) })
        .locator("dd")
        .first()
        .textContent()
    )?.trim();
  const number = (value) => (typeof value === "number" ? value.toLocaleString("en-US") : "Unavailable");
  const active = await figure("Active listings");
  check(active === number(counts?.statusCounts?.active), `${label}: active listings is the API's (${active})`);
  const open = await figure("Chase Sets orders to ship");
  check(open === number(orders?.open_order_count), `${label}: orders to ship is Ordering's (${open})`);
  check(problems.length === 0, `${label}: no console errors (${problems.join(" | ")})`);
  await ctx.close();
}

// A phone.
{
  const { ctx, page, problems } = await context(true, { width: 390, height: 844 });
  await page.goto(desk);
  await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  check(overflow === 0, `nothing scrolls sideways at 390 px (${overflow})`);
  const order = await page.locator("main h2").allTextContents();
  check(order[0]?.trim() === "Needs you", `what needs the seller comes first (${order.join(", ")})`);
  const small = await page
    .locator("main a:visible, main summary:visible")
    .evaluateAll((links) => links.filter((a) => a.getBoundingClientRect().height < 43.9).length);
  check(small === 0, `every link is at least 44 px tall (${small} not)`);
  // A link drawn as a button keeps its text readable on its own background (WCAG AA, 4.5:1).
  const weak = await page.locator("main a").evaluateAll((links) => {
    const rgb = (value) => (value.match(/[\d.]+/g) ?? []).map(Number);
    const luminance = ([r, g, b]) =>
      [r, g, b]
        .map((c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
        .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
    return links
      .map((a) => ({ text: a.textContent?.trim(), style: getComputedStyle(a) }))
      .filter(({ style }) => (rgb(style.backgroundColor)[3] ?? 1) > 0 && style.backgroundColor !== "rgba(0, 0, 0, 0)")
      .map(({ text, style }) => {
        const [a, b] = [luminance(rgb(style.color)), luminance(rgb(style.backgroundColor))].sort((x, y) => y - x);
        return { text, ratio: (a + 0.05) / (b + 0.05) };
      })
      .filter(({ ratio }) => ratio < 4.5)
      .map(({ text, ratio }) => `${text} ${ratio.toFixed(2)}:1`);
  });
  check(
    weak.length === 0,
    `every button-like link's text is readable on its background (${weak.join(", ") || "all at least 4.5:1"})`,
  );
  check(problems.length === 0, `no console errors (${problems.join(" | ")})`);
  await ctx.close();
}

await browser.close();
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
