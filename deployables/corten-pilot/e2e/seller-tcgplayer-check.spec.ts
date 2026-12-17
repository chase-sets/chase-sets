import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { withLocalMarketplace } from "./support/local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// A connector's check of a seller's live TCGplayer listings (issue 12490): the imports page shows
// what the listings would change, never applies it, and sends the seller to the TCGplayer listings
// review for the ones that wait on them. Only the API is a stand-in.

const checkPath = "/account/inventory/imports/imb_check";
const capturedAt = "2026-12-16T15:04:00.000Z";
const held = "Confirm which printing this is in your TCGplayer listing review to stock it.";

const listing = (number: number, name: string, status: string, extra: Record<string, unknown> = {}) => ({
  row_id: "row_" + number,
  row_number: number,
  status,
  external_reference: { providerKey: "tcgplayer", externalKey: String(7_001_000 + number), displayName: name },
  row_fingerprint: "fp_" + number,
  row_version: "2026-12-16T15:04:01.000000Z",
  quantity_mode: "replace",
  quantity_delta: null,
  set_quantity: 2,
  total_quantity: null,
  resolution_status: status === "accepted" ? "resolved" : "unresolved",
  catalog_item_id: status === "accepted" ? "cat_" + number : null,
  product_id: status === "accepted" ? "prd_" + number : null,
  selected_options: [],
  storage_location_id: null,
  listing_price_amount: null,
  listing_price_currency_code: null,
  listing_quantity_cap: null,
  row_note: null,
  validation_errors: [],
  committed_inventory_item_id: null,
  committed_listing_id: null,
  committed_at: null,
  needs_seller: false,
  held_reason: null,
  ...extra,
});

const check = {
  batch_id: "imb_check",
  status: "ready-to-commit",
  source_key: "tcgplayer-csv",
  adapter_version: 1,
  quantity_mode: "replace",
  default_storage_location_id: null,
  total_count: 4,
  accepted_count: 2,
  rejected_count: 2,
  committed_count: 0,
  updated_at: capturedAt,
  connector_shadow: { captured_at: capturedAt, superseded: false },
};

// The same capture, but its check did not finish: Inventory's failed-safe.
const unfinished = {
  ...check,
  batch_id: "imb_check_failed",
  status: "failed-safe",
  can_commit: false,
  commit_ready_count: 0,
  held_count: 1,
  rows: [],
};

// A newer capture, still being read: its running totals are not counted yet.
const checking = {
  ...check,
  batch_id: "imb_check_reading",
  status: "validating",
  accepted_count: 1,
  rejected_count: 0,
};

function checkApi() {
  const writes: string[] = [];
  const json = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  function respond(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://stand-in");
    if (url.pathname === "/api/auth/session")
      return json(res, {
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["inventory.view", "inventory.manage"],
        },
      });
    if (req.method !== "GET") {
      writes.push(url.pathname);
      return json(res, { error: { code: "connector_shadow", message: "Never applied." } }, 409);
    }
    if (url.pathname === "/api/inventory/import-batches")
      return json(res, { items: [check, { ...checking }, { ...unfinished, rows: undefined }], total: 3, count: 3 });
    if (url.pathname === "/api/inventory/import-batches/imb_check_failed") return json(res, unfinished);
    // The seller's TCGplayer listings review, where the held listing waits on its printing.
    if (url.pathname === "/api/inventory/channel-skus")
      return json(res, {
        review: {
          status: "needs-you",
          counts: { matched: 2, needsYou: 1, awaitingForm: 0, excluded: 0, matching: 0 },
          form: { assertion: "all-raw", assertedAt: capturedAt, revision: 4, awaiting: 0 },
          needsYou: {
            items: [
              {
                skuId: "7001002",
                revision: 3,
                reason: "choose-printing",
                action: {
                  kind: "choose-option",
                  dimensionId: "dim_printing",
                  dimensionName: "Printing",
                  options: [
                    { optionId: "opt_holo", label: "Holofoil" },
                    { optionId: "opt_reverse", label: "Reverse Holofoil" },
                  ],
                },
                listing: {
                  productLine: "Pokemon",
                  setName: "Prismatic Evolutions",
                  productName: "Umbreon ex",
                  number: "161/131",
                  condition: "Near Mint",
                },
              },
            ],
            nextCursor: null,
          },
        },
      });
    if (url.pathname === "/api/inventory/storage-locations") return json(res, { items: [], total: 0, count: 0 });
    if (url.pathname === "/api/inventory/import-batches/imb_check")
      return json(res, {
        ...check,
        can_commit: false,
        commit_ready_count: 0,
        held_count: 1,
        rows: [
          listing(1, "Charizard ex - 199/165", "accepted"),
          listing(2, "Umbreon ex - 161/131", "rejected", {
            validation_errors: [held],
            held_reason: "tcgplayer_listing_review",
          }),
          listing(3, "Mew ex - 151/165", "rejected", { validation_errors: ["Quantity must be a whole number."] }),
          listing(4, "Pikachu ex - 238/191", "accepted"),
        ],
      });
    return json(res, { error: { code: "not_found", message: "Not found." } }, 404);
  }
  return { server: createServer(respond), writes };
}

async function seeTheCheck(page: Page, shot: string) {
  const { server, writes } = checkApi();
  await withLocalMarketplace(page, server, async (origin) => {
    await page.goto(origin + checkPath);
    await expect(page.getByRole("heading", { name: "Your TCGplayer listings" })).toBeVisible();
    await expect(page.getByText("Nothing was applied")).toBeVisible();
    await expect(page.getByText("1 listing is held for review")).toBeVisible();
    // Nothing to apply or fix here, and the listings stay folded until asked for.
    await expect(page.getByRole("button", { name: /commit/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /resolve/i })).toHaveCount(0);
    await expect(page.getByText(held)).toBeHidden();
    await page.screenshot({ path: test.info().outputPath(shot + "-summary.png"), fullPage: true });
    await page.getByText("Show listings (4)").click();
    await expect(page.getByText(held)).toBeVisible();
    await expect(page.getByText("Quantity must be a whole number.")).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: test.info().outputPath(shot + "-listings.png"), fullPage: true });
    // The one next step: the seller's TCGplayer listings review.
    await expect(page.getByRole("link", { name: "Review TCGplayer listings" })).toHaveCount(2);
    await page.getByRole("link", { name: "Review TCGplayer listings" }).first().click();
    await expect(page).toHaveURL(origin + "/account/inventory/tcgplayer-listings");
    await expect(page.getByRole("heading", { name: "TCGplayer listings", level: 1 })).toBeVisible();
    await expect(page.getByText("Umbreon ex")).toBeVisible();
    await expect(page.getByRole("button", { name: "Reverse Holofoil" })).toBeVisible();
    // A check that did not finish says so and counts nothing.
    await page.goto(origin + "/account/inventory/imports/imb_check_failed");
    await expect(page.getByText("This check didn’t finish")).toBeVisible();
    await expect(page.getByText("Matched")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Review TCGplayer listings" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Check again" })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(shot + "-incomplete.png"), fullPage: true });
    // The next check is a new batch, so the way on is the recent imports: finished, checking and incomplete.
    await page.getByRole("link", { name: "See recent imports" }).click();
    await expect(page).toHaveURL(origin + "/account/inventory/imports");
    const row = (batch: string) => page.getByRole("row").filter({ hasText: batch });
    await expect(row("imb_check_failed")).toContainText("Incomplete");
    await expect(row("imb_check_failed")).toContainText("Not counted");
    await expect(row("imb_check_reading")).toContainText("Checking");
    await expect(row("imb_check_reading")).toContainText("Not counted");
    const finished = page.getByRole("row").filter({ hasText: "imb_check" }).filter({ hasNotText: "imb_check_" });
    await expect(finished).toContainText("Not applied");
    await expect(finished).not.toContainText("Not counted");
    // The list alone, in a viewport tall enough that the shell's fixed bars stay clear of it.
    const width = page.viewportSize()?.width ?? 1280;
    await page.setViewportSize({ width, height: 3000 });
    await page
      .locator("section")
      .filter({ has: page.getByRole("heading", { name: "Recent imports" }) })
      .screenshot({ path: test.info().outputPath(shot + "-recent.png") });
    expect(writes).toEqual([]);
  });
}

test("seller sees what their TCGplayer listings would change, with nothing applied @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
  await seeTheCheck(page, "tcgplayer-check-desktop");
});

test("seller reads a TCGplayer listings check on a phone @marketplace-seller @browser-e2e-seed @mobile", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
  await seeTheCheck(page, "tcgplayer-check-phone");
});
