import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { signInWithPassword } from "./auth";
import { marketplaceBrowserE2eSeedContract, marketplaceBrowserE2eSellerCredentials } from "./seed-contract";
import { onCortenMarketplace, onDeployedMarketplace } from "./system";

const stockItem = "/account/inventory/items/inv_seed_lugia_neo_genesis_nm";
const offerMatches = "/account/offers/matches";

async function openAsSeller(page: Page, path: string) {
  await page.goto("/sign-in");
  await signInWithPassword(page, new URL(page.url()).origin, marketplaceBrowserE2eSellerCredentials());
  await page.goto(path, { waitUntil: "domcontentloaded" });
}

/**
 * Submits a form and waits for the page the save leads to. That page may say it is still catching up and
 * ask for itself again. Once it shows the subject, nothing draws it again: these pages run no script, so
 * whatever was read first stays, and a save that is missing there fails the test.
 */
async function save(page: Page, submit: Locator, path: string, subject: Locator) {
  const before = page.url();
  await submit.click();
  await page.waitForURL((url) => url.href !== before && url.pathname === path && url.searchParams.has("after_write"));
  await expect(subject).toBeVisible({ timeout: 35_000 });
}

/** The first page after a save shows the save, on pages that several projections fill. */
export function registerFirstPageAfterSaveTests() {
  test.describe("the first page after a save", () => {
    // A stale read is a race: a retry that passes would hide it.
    test.describe.configure({ retries: 0 });
    test.use({ javaScriptEnabled: false });
    test.beforeEach(() => {
      test.skip(!onCortenMarketplace || onDeployedMarketplace, "Changes the seeded seller of a disposable database.");
    });

    test("shows changed and held stock @marketplace-seller @browser-e2e-seed", async ({ page }) => {
      test.setTimeout(180_000);
      const quantity = (label: string) =>
        page
          .locator("dl > div")
          .filter({ has: page.locator("dt").filter({ hasText: new RegExp(`^${label}$`) }) })
          .locator("dd");
      const inStock = quantity("In stock");
      const held = quantity("Held");
      const available = quantity("Available");
      const history = page.getByRole("region", { name: "Stock history", exact: true });
      const holds = page.getByRole("region", { name: "Holds", exact: true });
      const shows = async (stock: number, onHold: number) => {
        await expect(inStock).toHaveText(String(stock));
        await expect(held).toHaveText(String(onHold));
        await expect(available).toHaveText(String(stock - onHold));
      };
      const fold = (title: string) =>
        page.locator("details").filter({ has: page.locator("summary").filter({ hasText: title }) });
      const change = async (by: number, why: string) => {
        const form = fold("Change quantity");
        await form.locator("summary").click();
        await form.getByLabel(/^Add or remove/).fill(String(by));
        await form.getByLabel("Why it changed").selectOption({ label: "Count was wrong" });
        await form.getByLabel("What happened").fill(why);
        await save(page, form.getByRole("button", { name: "Save change", exact: true }), stockItem, inStock);
      };

      await openAsSeller(page, stockItem);
      const stock = Number(await inStock.innerText());
      const onHold = Number(await held.innerText());
      const attempt = randomUUID().slice(0, 8);

      await change(1, `Found one ${attempt}`);
      await shows(stock + 1, onHold);
      await expect(history.getByText(`Found one ${attempt}`, { exact: true })).toBeVisible();

      const form = fold("Hold stock");
      await form.locator("summary").click();
      await form.getByLabel("How many").fill("1");
      await form.getByLabel("Reason").fill(`Card show ${attempt}`);
      await save(page, form.getByRole("button", { name: "Hold stock", exact: true }), stockItem, inStock);
      await shows(stock + 1, onHold + 1);
      const hold = holds.getByRole("listitem").filter({ hasText: `Card show ${attempt}` });
      await expect(hold).toHaveCount(1);

      const release = hold.getByRole("button", { name: "Release hold", exact: true });
      await save(page, release, stockItem, inStock);
      await shows(stock + 1, onHold);
      await expect(release).toHaveCount(0);

      await change(-1, `Counted again ${attempt}`);
      await shows(stock, onHold);
      await expect(history.getByText(`Counted again ${attempt}`, { exact: true })).toBeVisible();
    });

    // The offers page shows its list as it is when the read runs out of time, and corrects it by its live
    // stream. So this asks the API for what the page reads: an answer must have the save in it.
    test("leaves out a declined offer @marketplace-seller @browser-e2e-seed", async ({ page }) => {
      test.setTimeout(120_000);
      const { offerId, heldOfferId } = marketplaceBrowserE2eSeedContract.marketFollowing;
      const read = async (receipt?: string) => {
        const headers = receipt ? { "Chase-Sets-Read-After-Write": encodeURIComponent(receipt) } : undefined;
        const response = await page.request.get("/api" + offerMatches.replace("/account", "/marketplace/account"), {
          headers,
        });
        if (response.status() === 503) return null;
        expect(response.status()).toBe(200);
        const { items } = (await response.json()) as { items: { offer_id: string }[] };
        return items.map((offer) => offer.offer_id);
      };

      await openAsSeller(page, offerMatches);
      const before = await read();
      if (!before) throw new Error("The seeded seller's offers must be readable before one is declined.");
      const forms = page.locator('form:has(input[value="decline-offer"])');
      const open = await forms.evaluateAll((all) => all.map((form) => form.getAttribute("action")!.split("/").at(-1)!));
      // Other tests read these two.
      const declined = open.find((id) => id !== offerId && id !== heldOfferId);
      if (!declined) throw new Error("The seeded seller needs an offer to decline.");

      const form = page.locator(`form[action="${offerMatches}/${declined}"]:has(input[value="decline-offer"])`);
      const fields = await form
        .locator("input")
        .evaluateAll((all) => all.map((input) => [input.getAttribute("name")!, (input as HTMLInputElement).value]));
      const answer = await page.request.post(`${offerMatches}/${declined}`, {
        form: Object.fromEntries(fields) as Record<string, string>,
        headers: { "Sec-Fetch-Site": "same-origin" },
        maxRedirects: 0,
      });
      const receipt = new URL(answer.headers().location ?? "", page.url()).searchParams.get("afterWrite");
      if (!receipt) throw new Error(`Declining an offer answered ${answer.status()} without a receipt.`);

      let after = await read(receipt);
      await expect(async () => {
        after ??= await read(receipt);
        expect(after, "the offers must catch up while the receipt is valid").not.toBeNull();
      }).toPass({ timeout: 25_000 });
      expect(after).toEqual(before.filter((id) => id !== declined));
    });
  });
}
