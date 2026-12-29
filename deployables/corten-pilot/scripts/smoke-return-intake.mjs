// Run via tests::return_intake_refusals against the real admin router and its loopback API: a refused
// intake form keeps what was typed and the page starts at the refusal, with and without JavaScript.
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { printsAsInLight } from "./printed-light.mjs";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const photo = { name: "front.jpg", mimeType: "image/jpeg", buffer: Buffer.from("front") };
const UNKEPT = ["evidence", "idempotencyKey"];

async function station(browser, width, javaScriptEnabled) {
  const context = await browser.newContext({ baseURL: origin, viewport: { width, height: 844 }, javaScriptEnabled });
  await context.addCookies([{ name: "chase_sets_session", value: "intake-manager", url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const form = (intent) =>
    page.locator("form", { has: page.locator(`input[name="intent"][value="${intent}"]`) }).first();
  const values = (intent) =>
    form(intent).evaluate((el, unkept) => [...new FormData(el)].filter(([name]) => !unkept.includes(name)), UNKEPT);
  async function refused(intent, words) {
    const sent = await values(intent);
    await form(intent).locator("button[type=submit]").click();
    const refusal = page.getByRole("alert").filter({ hasText: words });
    await expect(refusal).toBeFocused();
    await expect(refusal).toBeInViewport({ ratio: 1 });
    assert.deepEqual(await values(intent), sent, `${intent} keeps what was typed`);
    const spill = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(spill <= 1, `${intent} overflows at ${width} by ${spill}`);
  }
  const custody = async (intent) => {
    const fill = (name, value) => form(intent).locator(`[name="${name}"]`).fill(value);
    await fill("stationId", "dock-9");
    await fill("receivedAt", "2026-10-28T09:05");
    await fill("measuredWeightOunces", "7.5");
    await fill("custodyIdentifier", "CUST-REFUSED");
    await fill("notes", "Corner <crushed\nsecond line");
    await form(intent).locator('[name="packageCondition"]').selectOption("opened");
    await form(intent).locator('[name="evidence"]').setInputFiles(photo);
  };
  const inUse = "Custody identifier is already in use.";

  await page.goto("/commerce/return-intake");
  await expect(page.locator('main input[name="facilityId"]:visible')).toBeFocused();
  await page.goto("/commerce/return-intake?facilityId=fac_1&identifier=RS-1");
  await expect(page.getByRole("searchbox")).toBeFocused();
  await custody("complete");
  await refused("complete", inUse);
  await expect(form("complete").getByText("Add the photos again. They were not kept.")).toBeVisible();

  await page.goto("/commerce/return-intake?facilityId=fac_1");
  await custody("unidentified");
  await refused("unidentified", inUse);

  await page.goto("/commerce/return-intake?facilityId=fac_1&identifier=RS-DONE");
  await form("correct").locator('[name="reason"]').fill("Label reprinted");
  await form("correct").locator('[name="custodyIdentifier"]').fill("CUST-REFUSED");
  await refused("correct", inUse);

  await page.goto("/commerce/return-intake?facilityId=fac_1");
  await form("reconcile").locator('[name="returnShipmentId"]').fill("rsh_elsewhere");
  await form("reconcile").locator('[name="reason"]').fill("Label found");
  await refused("reconcile", "Return shipment is not expected at this facility.");

  assert.deepEqual(errors, []);
  await context.close();
  console.log("Return intake refusals:", width, javaScriptEnabled ? "scripted" : "no script");
}

const browser = await chromium.launch();
try {
  for (const width of [320, 1280]) for (const js of [false, true]) await station(browser, width, js);
  // The sheet with a package's custody identifier.
  await printsAsInLight(browser, origin, "custody", "intake-manager", async (page) => {
    await page.goto("/commerce/return-intake?facilityId=fac_1&identifier=RS-DONE");
    await expect(page.getByRole("button", { name: "Print custody identifier" })).toBeVisible();
  });
} finally {
  await browser.close();
}
