// Run with cargo test -p corten-pilot-marketplace pick_list_browser_smoke -- --ignored --nocapture.
// The Rust test starts the real seller router in front of its loopback-only seeded API.
import { chromium, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";

const origin = new URL(process.argv[2]);
if (origin.hostname !== "127.0.0.1" || origin.protocol !== "http:")
  throw new Error("Use the local pick-list test router");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ baseURL: origin.origin, viewport: { width: 1280, height: 850 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin.origin ? route.continue() : route.abort(),
  );
  await page.goto("/account/sales/shipments/pick-list");
  await expect(page.getByText(/Getting your orders ready/)).toBeVisible();
  const order = page.getByRole("checkbox", { name: /SHOP-32/ });
  await expect(order).toBeChecked();
  await order.uncheck();
  await order.check();
  await page.getByRole("button", { name: "Start picking" }).click();
  await expect(page.getByText("2 left to pick")).toBeVisible();
  const picked = page.getByRole("spinbutton", { name: /Picked for Monkey/ });
  const missing = page.getByRole("spinbutton", { name: /Missing for Monkey/ });
  await picked.fill("3");
  await expect(page.getByText(/cannot exceed/)).toBeVisible();
  await missing.fill("1");
  await picked.fill("2");
  await expect(page.getByText(/cannot exceed/)).toBeHidden();
  await page.getByRole("button", { name: "Show packages", exact: true }).click();
  await expect(page.getByText("Done, 1 missing")).toBeVisible();
  await expect(page.getByText("Order SHOP-31 · Package 1 · Quantity: 2")).toBeVisible();
  await expect(page.getByText("Order SHOP-32 · Package 1 · Quantity: 1")).toBeVisible();
  const evidence = fileURLToPath(new URL("../../../artifacts/corten-pilot/pick-list.png", import.meta.url));
  await page.screenshot({ path: evidence, fullPage: true });
  const search = page.getByRole("searchbox", { name: /Find an item/ });
  await search.fill("no-match");
  await search.press("Enter");
  await expect(page.getByText(/No items match/)).toBeVisible();
  await search.fill("SHOP-32");
  await page.getByRole("combobox", { name: "View", exact: true }).selectOption("pictures");
  await search.press("Enter");
  await expect(page.getByRole("article")).toBeVisible();
  await expect(picked).toHaveValue("2");
  await page.getByRole("button", { name: /Show all packages/ }).click();
  await expect(page.getByRole("button", { name: "Print pick list" })).toBeVisible();
  await expect(search).toHaveValue("SHOP-32");
  await expect(page.getByText(/SHOP-31 · Package 1 · Quantity: 2/)).toBeVisible();
  await page.emulateMedia({ media: "print" });
  await expect(page.getByText(/SHOP-32 · Package 1 · Quantity: 1/)).toBeVisible();
  await page.emulateMedia({ media: "screen" });
  await page.setViewportSize({ width: 390, height: 844 });
  await picked.fill("0");
  await page.getByRole("button", { name: "Picked all" }).click();
  await expect(page.getByRole("button", { name: /Show all packages/ })).toBeVisible();
  await expect(picked).toHaveValue("2");
  expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(errors).toEqual([]);
  console.log(
    "Seller picks: catch-up, order selection, counts, shortage, search, allocation, pictures, print and mobile passed.",
  );
} finally {
  await browser.close();
}
