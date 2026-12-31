import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { withLocalMarketplace } from "./local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./system";

const listing = "/account/listings/lst_views";
const api = "/api/marketplace" + listing;

type View = { photoId: string; slotId: string; viewKind: string };

/**
 * A draft that needs a front and a back view, with three photos nobody has named. Like Marketplace, the stand-in saves
 * every view of a request or none, and names the photo it refuses.
 */
function listingApi() {
  const views = new Map<string, string | null>([
    ["ph_1", null],
    ["ph_2", null],
    ["ph_3", null],
  ]);
  const writes: View[][] = [];
  const needed = ["back", "front"];
  const read = () => {
    const slots = needed.map((slotId) => {
      const matchedPhotoId = [...views].find(([, view]) => view === slotId)?.[0] ?? null;
      const satisfied = matchedPhotoId !== null;
      return { slotId, viewKind: slotId, satisfied, matchedPhotoId, unmetCode: satisfied ? null : "slot-missing" };
    });
    const complete = slots.every((slot) => slot.satisfied);
    return {
      listing_id: "lst_views",
      catalog_catalog_item_id: "cat_1",
      item_title: "Origin Forme Palkia VSTAR",
      item_subtitle: "Crown Zenith #GG67",
      status: "draft",
      price_amount: "80.00",
      price_currency_code: "USD",
      quantity_cap: 1,
      visible_quantity: 1,
      product_measure_snapshot: { weightOunces: 3 },
      evidence: [...views].map(([photoId, view], sortOrder) => ({
        photoId,
        altText: null,
        slotId: view,
        viewKind: view,
        status: "active",
        sortOrder,
      })),
      evidence_readiness: {
        ready: complete,
        requirements: { requiredSlots: needed.map((view) => ({ slotId: view, viewKind: view })) },
        coverage: { complete, slots, activePhotoCount: 3, minimumPhotoCount: 2 },
        nextActions: [],
        publicGallery: [...views.keys()].map((photoId) => ({
          photoId,
          altText: null,
          assets: [
            {
              role: "catalog-detail",
              publicUrl: `https://photos.invalid/${photoId}.svg`,
              width: 480,
              height: 670,
              density: 1,
            },
          ],
        })),
      },
    };
  };
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/auth/session")
      return json({
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["listings.view", "listings.manage"],
        },
      });
    if (req.method === "GET" && req.url === api) return json(read());
    if (req.method === "GET" && req.url === api + "/fee-history") return json({ items: [] });
    if (req.method !== "POST" || req.url !== api + "/photos/views") return json({}, 404);
    let body = "";
    for await (const chunk of req) body += chunk;
    const sent = (JSON.parse(body) as { views: View[] }).views;
    const second = sent.find((view, index) => sent.findIndex((other) => other.slotId === view.slotId) < index);
    if (second)
      return json(
        {
          error: {
            code: "listing_photo_view_taken",
            message: "Another photo is chosen for the same view, so nothing was saved. Choose one photo for each view.",
            photoId: second.photoId,
          },
        },
        400,
      );
    writes.push(sent);
    for (const view of sent) views.set(view.photoId, view.slotId);
    return json({ id: "lst_views", version: 4, status: "photos-classified" });
  }
  const server = createServer((req, res) => {
    respond(req, res).catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  return { server, writes };
}

async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
}

/** A seller says what several new photos show in one form. */
export function registerListingPhotoViewTests() {
  test.describe("what a listing's new photos show", () => {
    test.use({ javaScriptEnabled: false });
    test.beforeEach(() => {
      test.skip(!onCortenMarketplace || onDeployedMarketplace, "Runs the marketplace on a stand-in API.");
    });

    test("is saved for all of them at once, or names the photo that does not fit @marketplace-seller @mobile", async ({
      page,
    }) => {
      const { server, writes } = listingApi();
      await withLocalMarketplace(page, server, async (origin) => {
        await page.goto(origin + listing);
        const form = page
          .locator("form")
          .filter({ has: page.getByRole("heading", { name: "Say what your photos show" }) });
        const shows = form.getByLabel("What this photo shows");
        const error = "Another photo is chosen for the same view, so nothing was saved.";
        await expect(shows).toHaveCount(3);
        for (const index of [0, 1, 2])
          await expect(shows.nth(index).locator("option:checked")).toHaveText("Something else");
        await fits(page);

        await shows.nth(0).selectOption({ label: "Front" });
        await shows.nth(1).selectOption({ label: "Front" });
        await shows.nth(2).selectOption({ label: "Back" });
        await form.getByRole("button", { name: "Save", exact: true }).click();
        await expect(page.getByRole("status").getByText(error)).toContainText("Photo 2");
        await expect(shows.nth(1)).toHaveAccessibleDescription(new RegExp(error));
        await expect(shows.nth(0).locator("option:checked")).toHaveText("Front");
        await expect(shows.nth(2).locator("option:checked")).toHaveText("Back");
        expect(writes).toEqual([]);
        await fits(page);

        await shows.nth(1).selectOption({ label: "Something else" });
        await form.getByRole("button", { name: "Save", exact: true }).click();
        await expect(form).toHaveCount(0);
        await expect(page.getByText("Shows the front")).toBeVisible();
        await expect(page.getByText("Shows the back")).toBeVisible();
        expect(writes).toEqual([
          [
            { photoId: "ph_1", slotId: "front", viewKind: "front" },
            { photoId: "ph_3", slotId: "back", viewKind: "back" },
          ],
        ]);
      });
    });
  });
}
