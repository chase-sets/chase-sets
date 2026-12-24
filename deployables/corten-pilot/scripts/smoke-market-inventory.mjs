// Uses the inventory list and item pilots in a browser as marketplace's seed seller, with
// JavaScript and without it, against the real platform API: the items as the API lists them, the
// catalog picker (find, choose, the product options), Create inventory item (one unit at the first
// open location, which redirects to the pilot's item page and confirms the attempt there). On the
// item page: Change quantity +1, Put on hold and Release it, the ledger filter, and Record sale of
// one unit; then Record sale of the last unit from the list, so the item it created is left with
// nothing available. Without JavaScript: the picker as GET forms, the sale dialog drawn open, a
// sale and an adjustment the pilot refuses (nothing is sent). Then both pages at 390 px.
// Usage: node scripts/smoke-market-inventory.mjs [pilot-url] [state-file] [api-url]   (state from scripts/sign-in.mjs)
import { chromium } from "@playwright/test";
import { randomUUID } from "node:crypto";

const [
  base = "http://localhost:7794",
  stateFile = "../../artifacts/corten-pilot/marketplace-state.json",
  api = "http://localhost:7762",
] = process.argv.slice(2);
const list = `${base}/account/inventory`;
const text = {
  confirmed: "Your inventory change is saved.",
  unverified: "Inventory item update could not be verified.",
  pending: "Inventory item is still updating",
  choose: "Choose the catalog item from the visible search results.",
};
let failures = 0;

function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
}

/** After a navigation: Corten swaps the page in after the URL changes. */
async function settled(page) {
  await page.waitForLoadState();
  await page.waitForFunction(() => !(/** @type {any} */ (window).navigation?.transition));
}
/**
 * Once the page's own requests have answered. Not Playwright's network idle: under `corten dev` the
 * live-reload stream stays open, so the network never goes idle.
 */
async function quiet(page) {
  const open = /** @type {Set<unknown>} */ (pending.get(page));
  for (let calm = 0; calm < 2; ) {
    await page.waitForTimeout(250);
    calm = open.size === 0 ? calm + 1 : 0;
  }
}
const pending = new WeakMap();
const browser = await chromium.launch();

async function context(javaScriptEnabled, viewport) {
  const ctx = await browser.newContext({
    storageState: stateFile,
    javaScriptEnabled,
    ...(viewport ? { viewport } : {}),
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  const open = new Set();
  pending.set(page, open);
  page.on("request", (r) => !r.url().includes("/corten/dev") && open.add(r));
  page.on("requestfinished", (r) => open.delete(r));
  page.on("requestfailed", (r) => open.delete(r));
  const problems = [];
  // The pilot's own pages only.
  const ours = () => page.url().startsWith(base);
  // A 409 document is the page that says a write could not be verified (the read after its
  // receipt timed out); Chromium logs each as a failed load.
  page.on("console", (m) => {
    if (m.type() !== "error" || !ours()) return;
    if (/status of 409 \(Conflict\)/.test(m.text()) && m.location().url.startsWith(`${base}/account/inventory`)) return;
    problems.push(m.text());
  });
  page.on("pageerror", (e) => ours() && problems.push(String(e)));
  return { ctx, page, problems };
}

/** What the page says about the last change: nothing when there is none. */
const writeStatus = (page) => page.locator("#recovery [role=status]").textContent();
/** The list as the page's data client reads it. */
async function screen(page) {
  const answer = await page.request.get(list, { headers: { accept: "application/json" } });
  return (await answer.json()).data;
}
/** An item as the Inventory API reads it, with the seller's cookies. */
async function item(page, id) {
  const answer = await page.request.get(`${api}/api/inventory/items/${encodeURIComponent(id)}`);
  return answer.ok() ? answer.json() : null;
}
/** The item once the API has caught up to `ok` (up to 20 s). */
async function until(page, id, ok) {
  let now = await item(page, id);
  for (let i = 0; i < 80 && !(now && ok(now)); i += 1) {
    await page.waitForTimeout(250);
    now = await item(page, id);
  }
  return now;
}
/**
 * The item page after a write the pilot redirected to: it confirms the attempt and reads the item
 * after the write's receipt, which the API answers once the item's projections hold it, so the page
 * never says it could not verify the update.
 */
async function landed(page, family, id, ok) {
  await settled(page);
  // A read the API has not caught up to yet is the page saying so, which reads it again.
  for (let i = 0; i < 40 && (await page.getByText(text.pending).count()) > 0; i += 1) {
    await page.waitForTimeout(500);
    await settled(page);
  }
  const to = new URL(page.url());
  if (family)
    check(
      to.searchParams.get("family") === family && to.searchParams.has("after_write"),
      `${family} goes back to the item page with its receipt`,
    );
  const body = (await page.locator("main").textContent()) ?? "";
  check(!body.includes(text.unverified), `the item page read ${family ?? "the write"} after its receipt`);
  if (family)
    check((await page.getByText(text.confirmed).count()) === 1, `the item page confirms the ${family} attempt`);
  const now = await until(page, id, ok);
  check(now !== null && ok(now), `the API has the ${family ?? "sale"}`);
  return now;
}

let firstId;
let catalogTitle;
async function openTool(page, field) {
  const tool = page.locator("details").filter({ has: page.locator(field) });
  if (!(await tool.evaluate((el) => el.open))) await tool.locator("summary").click();
  return tool.locator("form");
}

let stockItem;
const stepsOn = (ledger) => ledger.locator("ol > li:visible > p:first-child > span:first-child").allTextContents();

// A shorter result cannot restore a position below the new bottom of the document.
async function keptLedgerScroll(page, before) {
  return page.evaluate((before) => {
    const max = document.documentElement.scrollHeight - innerHeight;
    return before > 24 && scrollY > 24 && Math.abs(scrollY - Math.min(before, max)) <= 8;
  }, before);
}
// With JavaScript.
{
  const { ctx, page, problems } = await context(true);
  await page.goto(list);
  await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
  check((await page.locator("h1").textContent()) === "Inventory", "the page renders in the shell");
  check((await writeStatus(page)) === "", "nothing to confirm on a fresh page");
  const data = await screen(page);
  const rows = page.locator("table tbody tr");
  check(data.items.items.length > 0, `the API has items (${data.items.total})`);
  check((await rows.count()) === Math.min(data.items.items.length, 100), "a row for each item the API listed");
  check(data.locations.length > 0, `the open storage locations are offered (${data.locations.length})`);
  firstId = data.items.items[0].item_id;
  catalogTitle = data.items.items[0].item_title;
  const catalogId = data.items.items[0].catalog_catalog_item_id;

  // The picker: with a script, typing finds (Find is for a page without one); words find
  // matches, and pasting an id finds that item.
  // Create inventory item's form: the search leaves it once an item is chosen.
  const form = page.locator('form:has(select[name="storageLocationId"])');
  await form.locator('input[name="q"]').fill(catalogTitle);
  await page.getByText(text.choose).waitFor();
  await quiet(page);
  const matches = form.locator('button[name="choose"]');
  check((await matches.count()) > 0, `typing "${catalogTitle}" finds catalog items (${await matches.count()})`);
  // Chosen at once, before typing settles: the search it would have sent must not draw over it.
  await form.locator('input[name="q"]').fill(catalogId);
  await form.locator(`button[name="choose"][value="${catalogId}"]`).click();
  await settled(page);
  await page.locator(`input[name="catalogItemId"][value="${catalogId}"]`).waitFor({ state: "attached" });
  check(true, "choosing a match shows the chosen item");
  // A raw card, so the run needs no grading company or grade (a graded one's are worked out from
  // its options), and an item's schema can start on Graded. Then each option still open, one at a time, since a choice
  // can change what the next offers.
  const formOption = form
    .locator('select[name^="option."]')
    .filter({ has: page.locator("option", { hasText: /^\s*Raw\s*$/ }) });
  if ((await formOption.count()) > 0) {
    const raw = await formOption
      .first()
      .locator("option", { hasText: /^\s*Raw\s*$/ })
      .getAttribute("value");
    if ((await formOption.first().inputValue()) !== raw) {
      await formOption.first().selectOption(raw);
      await quiet(page);
      await page.waitForTimeout(300);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    const open = form.locator('select[name^="option."]').filter({ has: page.locator('option[value=""]:checked') });
    if ((await open.count()) === 0) break;
    const select = open.first();
    const value = await select.locator('option:not([value=""])').first().getAttribute("value");
    await select.selectOption(value);
    await quiet(page);
    await page.waitForTimeout(300);
  }
  check(
    (await form.locator('select[name^="option."] option[value=""]:checked').count()) === 0,
    "every product option is chosen",
  );
  await form.locator('select[name="storageLocationId"]').selectOption(data.locations[0].storage_location_id);
  await form.locator('input[name="totalQuantity"]').fill("1");
  const create = form.locator('button[type="submit"]:not([name])');
  // The options' redraw is in flight for a moment after the last choice; the button waits for it.
  for (let i = 0; i < 20 && !(await create.isEnabled()); i += 1) await page.waitForTimeout(250);
  check(await create.isEnabled(), "Create inventory item is enabled once the item is ready");
  await Promise.all([page.waitForURL(/\/account\/inventory\/items\/[^/?]+/, { waitUntil: "commit" }), create.click()]);
  const created = decodeURIComponent(new URL(page.url()).pathname.split("/").pop());
  stockItem = `${base}/account/inventory/items/${encodeURIComponent(created)}`;
  const fresh = await landed(page, "item-create", created, (i) => i.total_quantity === 1);
  check(
    fresh?.storage_location_id === data.locations[0].storage_location_id,
    `created ${created}: one unit at the chosen location`,
  );
  check(((await page.locator("h1").textContent()) ?? "").trim() === catalogTitle, "the item page names the item");
  check(
    base + "/account/inventory/items/" + encodeURIComponent(created) === page.url().split("?")[0],
    "the item page is the pilot's",
  );

  // Change quantity: one more unit found.
  const adjust = await openTool(page, 'input[name="quantityDelta"]');
  await adjust.locator('input[name="quantityDelta"]').fill("1");
  await adjust.locator('select[name="reasonCode"]').selectOption("found");
  await adjust.locator('input[name="reason"]').fill("Corten pilot smoke");
  await Promise.all([page.waitForURL(/family=item-adjust/), adjust.locator('button[type="submit"]').click()]);
  await landed(page, "item-adjust", created, (i) => i.total_quantity === 2);
  // Put on hold, then Release it.
  const holdForm = await openTool(page, 'form[action$="/holds"]');
  await holdForm.locator('input[name="quantity"]').fill("1");
  await holdForm.locator('input[name="reason"]').fill("Corten pilot smoke hold");
  await Promise.all([page.waitForURL(/family=hold-create/), holdForm.locator('button[type="submit"]').click()]);
  const held = await landed(page, "hold-create", created, (i) => i.held_quantity === 1);
  check(held?.available_quantity === 1, "the hold takes a unit from what is available");
  const release = page.locator('form[action*="/holds/"][action$="/release"]');
  for (let i = 0; i < 40 && (await release.count()) === 0; i += 1) {
    await page.waitForTimeout(250);
    await page.reload();
  }
  check((await release.count()) === 1, "the active manual hold has Release hold");
  await Promise.all([page.waitForURL(/family=hold-release/), release.locator('button[type="submit"]').click()]);
  await landed(page, "hold-release", created, (i) => i.held_quantity === 0);
  // First filter from a receipt page: it has to read again to clear the receipt and its status.
  const ledger = page.locator('section[aria-labelledby="item-ledger-title"]');
  const filter = ledger.locator('nav a[href*="ledgerKind=adjusted"]');
  for (let i = 0; i < 40 && (await filter.count()) === 0; i += 1) {
    await page.waitForTimeout(250);
    await page.reload();
  }
  const reads = [];
  const countRead = (r) => {
    if (r.method() === "GET" && r.url().split("?")[0] === stockItem) reads.push(r.url());
  };
  page.on("request", countRead);
  await filter.evaluate((link) => link.scrollIntoView({ block: "center", behavior: "instant" }));
  await filter.focus();
  const receiptScroll = await page.evaluate(() => scrollY);
  await Promise.all([page.waitForURL(/ledgerKind=adjusted/), page.keyboard.press("Enter")]);
  await settled(page);
  check(reads.includes(`${stockItem}?ledgerKind=adjusted`), "filtering from the receipt reads the canonical page");
  check(
    new URL(page.url()).search === "?ledgerKind=adjusted" &&
      (await writeStatus(page)) === "" &&
      (await page.getByText(text.confirmed).count()) === 0,
    "filtering a receipt page clears its write status",
  );
  check(
    await filter.evaluate((link) => link === document.activeElement),
    "the receipt navigation restores filter focus",
  );
  check(await keptLedgerScroll(page, receiptScroll), "the receipt navigation restores the ledger scroll position");
  // A plain item has all its movements. Switching filters must not send even a hover prefetch,
  // refill the draft form or add a Back history entry.
  await page.goto(stockItem);
  await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
  await openTool(page, 'input[name="quantityDelta"]');
  const draft = adjust.locator('input[name="reason"]');
  await draft.fill("Unsubmitted adjustment draft");
  const before = await page.evaluate(() => history.length);
  reads.length = 0;
  await filter.hover();
  await quiet(page);
  await filter.focus();
  const localScroll = await page.evaluate(() => scrollY);
  await Promise.all([page.waitForURL(/ledgerKind=adjusted/), page.keyboard.press("Enter")]);
  await quiet(page);
  check(
    (await ledger.locator('nav a[aria-current="page"]').textContent())?.trim() === "Quantity changed",
    "the filter is selected",
  );
  check(await filter.evaluate((link) => link === document.activeElement), "the filter keeps keyboard focus");
  check(await keptLedgerScroll(page, localScroll), "the local filter keeps the ledger scroll position");
  const steps = await stepsOn(ledger);
  check(
    steps.length > 0 && steps.every((s) => s.trim() === "Quantity changed"),
    `only adjustments are listed (${steps.length})`,
  );
  const all = ledger.getByRole("link", { name: "All", exact: true });
  await Promise.all([page.waitForURL(stockItem), all.click()]);
  await quiet(page);
  check((await stepsOn(ledger)).length > steps.length, "All restores the rest of the ledger");
  check(
    (await draft.inputValue()) === "Unsubmitted adjustment draft" &&
      (await page.evaluate(() => history.length)) === before,
    "switching filters keeps the form and updates the current history entry",
  );
  page.off("request", countRead);
  check(reads.length === 0, `ledger filters sent no item requests (${reads.join(" | ")})`);

  const newTab = ctx.waitForEvent("page");
  await filter.click({ modifiers: ["ControlOrMeta"] });
  const tab = await newTab;
  await tab.waitForURL(/ledgerKind=adjusted/);
  check(page.url() === stockItem, "opening a filter in a new tab leaves this item view alone");
  await tab.close();
  // Record sale of one unit from the item page.
  const pageSale = await openTool(page, 'form[action$="/sale"]');
  await pageSale.locator('input[name="quantity"]').fill("1");
  await pageSale.locator('select[name="channel"]').selectOption("other");
  await Promise.all([page.waitForURL(/applied=/), pageSale.locator('button[type="submit"]').click()]);
  check(new URL(page.url()).searchParams.get("applied") === "1", "a sale goes back to the item page with what it did");
  await landed(page, null, created, (i) => i.available_quantity === 1 && i.total_quantity === 1);
  const pageSaid = page
    .locator('[role="status"], [role="alert"]')
    .filter({ hasText: /still available|confirm how many are left/ });
  await pageSaid.first().waitFor();
  check(
    (await pageSaid.count()) > 0,
    `the item page says what the sale did (${(await pageSaid.first().textContent())?.trim().slice(0, 80)})`,
  );

  // Record sale of that unit, from the list: as on marketplace, the dialog is for an item the
  // list shows, and the list's read model takes a moment to have the new one.
  for (let i = 0; i < 40; i += 1) {
    if ((await screen(page)).items.items.some((row) => row.item_id === created)) break;
    await page.waitForTimeout(250);
  }
  await page.goto(`${list}?sale=${encodeURIComponent(created)}`);
  await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
  const dialog = page.locator("dialog[open]");
  check((await dialog.count()) === 1, "Record sale opens as a dialog over the list");
  await dialog.locator('input[name="quantity"]').fill("1");
  await dialog.locator('select[name="channel"]').selectOption("other");
  await dialog.locator('textarea[name="note"]').fill(`Corten pilot smoke ${randomUUID().slice(0, 8)}`);
  await Promise.all([page.waitForURL(/offlineSaleItemId=/), dialog.locator('button[type="submit"]').click()]);
  await settled(page);
  // The list reads the item again after the sale's receipt, so it says what the sale did.
  const said = page
    .locator('[role="status"], [role="alert"]')
    .filter({ hasText: /still available|confirm how many are left/ });
  await said.first().waitFor();
  const message = (await said.first().textContent()) ?? "";
  const done = "1 sold. 0 still available.";
  if (message.includes(done)) check(true, "the list says what the sale did, read again after it");
  else {
    // As marketplace's list does, a read after the sale's receipt that fails says the result could
    // not be verified. That is right only while the API itself has not caught up to the receipt
    // (a local dev API that only polls can take about 30 s).
    const receipt = new URL(page.url()).searchParams.get("after_write");
    const read = receipt
      ? await page.request.get(`${api}/api/inventory/items/${encodeURIComponent(created)}`, {
          headers: {
            "chase-sets-read-after-write": encodeURIComponent(receipt),
            "chase-sets-read-target-context": "inventory",
          },
        })
      : null;
    check(
      message.includes("confirm how many are left") && read?.status() === 503,
      `the list says it could not verify the sale only while the API has not caught up (${read?.status()}): ${message}`,
    );
  }
  check((await page.locator("dialog[open]").count()) === 0, "the dialog is closed");
  let sold = await item(page, created);
  for (let i = 0; i < 80 && sold?.available_quantity !== 0; i += 1) {
    await page.waitForTimeout(250);
    sold = await item(page, created);
  }
  check(sold?.available_quantity === 0, "the API has nothing available on the item it created");
  check(problems.length === 0, `no console errors (${problems.join(" | ")})`);
  await ctx.close();
}

// Without JavaScript.
{
  const { ctx, page, problems } = await context(false);
  await page.goto(list);
  const form = page.locator("form").filter({ has: page.locator('input[name="q"]') });
  await form.locator('input[name="q"]').fill(catalogTitle);
  await form.locator('button[name="redraw"]').click();
  await page.waitForLoadState();
  check(new URL(page.url()).searchParams.get("q") === catalogTitle, "Find is a GET of the page with the words");
  check((await page.locator('button[name="choose"]').count()) > 0, "the matches are drawn without a script");
  await page.goto(`${list}?sale=${encodeURIComponent(firstId)}`);
  check((await page.locator("dialog[open]").count()) === 1, "the sale dialog is drawn open without a script");
  const close = await page.locator("dialog[open] a").first().getAttribute("href");
  check(close?.startsWith("/account/inventory") && !close.includes("sale="), `Close goes back to the list (${close})`);
  const action = await page.locator("dialog[open] form").getAttribute("action");
  const key = await page.locator('dialog[open] input[name="idempotencyKey"]').getAttribute("value");
  const refused = await page.request.post(new URL(action, base).href, {
    form: {
      idempotencyKey: key ?? randomUUID(),
      quantity: "0",
      salePriceAmount: "3.999",
      channel: "",
      collisionMode: "protect-orders",
    },
    maxRedirects: 0,
  });
  const body = await refused.text();
  check(refused.status() === 422, `a sale the pilot refuses is the dialog again (${refused.status()})`);
  check(
    body.includes("Enter a whole number of 1 or more.") && body.includes("Enter a price like 12.50."),
    "with what is wrong with each field",
  );
  // The item page: its writes are plain forms, and a refused adjustment is the page again.
  const firstStockItem = `${base}/account/inventory/items/${encodeURIComponent(firstId)}`;
  await page.goto(firstStockItem);
  const adjust = await openTool(page, 'input[name="quantityDelta"]');
  check((await adjust.count()) === 1, "the item page draws Change quantity without a script");
  const attempt = await adjust.locator('input[name="inventoryMutationAttemptId"]').getAttribute("value");
  const adjusted = await page.request.post(firstStockItem, {
    form: {
      inventoryMutationAttemptId: attempt || randomUUID(),
      quantityDelta: "0",
      reasonCode: "found",
      reason: "",
    },
    maxRedirects: 0,
  });
  const adjustedBody = await adjusted.text();
  check(adjusted.status() === 422, `an adjustment the pilot refuses is the page again (${adjusted.status()})`);
  check(
    adjustedBody.includes("Enter a whole number other than 0, like 5 or -1.") &&
      adjustedBody.includes("Enter a value."),
    "with what is wrong",
  );
  await page.goto(`${stockItem}?requested=2&applied=1&refused=1`);
  const ledger = page.locator('section[aria-labelledby="item-ledger-title"]');
  const filter = ledger.getByRole("link", { name: "Quantity changed" });
  await Promise.all([page.waitForURL(/ledgerKind=adjusted/), filter.click()]);
  const steps = await stepsOn(ledger);
  check(
    new URL(page.url()).search === "?ledgerKind=adjusted" &&
      steps.length > 0 &&
      steps.every((step) => step.trim() === "Quantity changed"),
    "the ledger link clears the previous result and renders just the selected movements without JavaScript",
  );
  check(problems.length === 0, `no console errors (${problems.join(" | ")})`);
  await ctx.close();
}

// A phone.
{
  const { ctx, page, problems } = await context(true, { width: 390, height: 844 });
  await page.goto(list);
  await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  check(overflow === 0, `nothing scrolls sideways at 390 px (${overflow})`);
  const display = await page
    .locator("table tbody tr")
    .first()
    .evaluate((row) => getComputedStyle(row).display);
  check(display !== "table-row", `each item is a card on a phone (${display})`);
  await page.goto(`${list}?sale=${encodeURIComponent(firstId)}`);
  const box = await page.locator("dialog[open]").boundingBox();
  check(box !== null && box.x >= 0 && box.x + box.width <= 390, "the sale dialog fits the screen");
  await page.goto(`${base}/account/inventory/items/${encodeURIComponent(firstId)}`);
  await page.waitForFunction(() => /** @type {any} */ (window).__hydratedAt > 0);
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  check(sideways === 0, `the item page does not scroll sideways at 390 px (${sideways})`);
  const summary = await page.locator('section[aria-labelledby="item-summary-title"]').boundingBox();
  const writes = await page
    .locator("details")
    .filter({ has: page.locator("input[name=quantityDelta]") })
    .boundingBox();
  check(
    summary !== null && writes !== null && writes.y > summary.y && Math.abs(writes.x - summary.x) < 2,
    "the writes stack under the item on a phone",
  );
  check(problems.length === 0, `no console errors (${problems.join(" | ")})`);
  await ctx.close();
}

await browser.close();
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
