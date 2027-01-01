import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { withLocalMarketplace } from "./local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./system";

export function registerEbayListingCheckTests() {
  test("seller checks existing eBay listings once and sees progress without resubmitting @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    let polls = 0;
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage"],
          },
        });
      if (req.url !== "/api/channels/ebay/connections/conn_active/listing-matches") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          writes.push(JSON.parse(body));
          json({ state: "checking", checked: 0 });
        });
        return;
      }
      if (!writes.length) return json({ summary: true });
      if (++polls === 1) return json({ state: "checking", checked: 100, total: 152 });
      return json({
        found: 1,
        canReview: true,
        held: true,
        needsReview: 1,
        proof: "snapshot",
        rows: [
          {
            title: "Pikachu",
            status: "review",
            leaveKey: "skip",
            choices: [{ key: "binder", title: "Pikachu", subtitle: "Binder", quantity: 1 }],
          },
        ],
      });
    });
    await withLocalMarketplace(page, api, async (origin) => {
      await page.goto(origin + "/account/channels/ebay/conn_active/listings");
      const scan = page.getByRole("button", { name: "Check for existing eBay listings" });
      await scan.click();
      await expect(page.getByText(/Getting your inventory from eBay/)).toBeVisible();
      await expect(scan).toHaveCount(0);
      await expect(page.getByText("Checked 100 of 152 inventory items")).toBeVisible({ timeout: 10000 });
      await expect(page.getByRole("combobox", { name: /Pikachu/ })).toHaveValue("", { timeout: 10000 });
      await expect(page.getByRole("button", { name: "Refresh progress" })).toHaveCount(0);
      await expect(scan).toBeVisible();
      expect(writes).toEqual([{ intent: "scan" }]);
      expect(polls).toBe(2);
    });
  });

  test("seller lists every ready card on eBay with one press and watches it finish @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    let polls = 0;
    const none = { count: 0, items: [] };
    const view = { needs: null, ready: none, waiting: none, refused: none, problems: [], withoutPhoto: 0 };
    const card = (listingId: string, title: string, priceMinor: number | null) => ({
      listingId,
      inventoryItemId: "inv_" + listingId,
      title,
      subtitle: "Fossil",
      priceMinor,
      quantity: priceMinor && 1,
    });
    const cards = [card("lst_1", "Dragonite 4/62", 6800), card("lst_2", "Gengar 5/62", 12500)];
    const listed = (count: number) => ({ count, items: cards.slice(0, count) });
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage"],
          },
        });
      if (req.url !== "/api/channels/ebay/connections/conn_active/new-listings") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          writes.push(JSON.parse(body));
          json({ ...view, waiting: listed(2) });
        });
        return;
      }
      if (!writes.length)
        return json({
          ...view,
          ready: listed(2),
          problems: [{ problem: "location", count: 1, items: [card("lst_3", "Lapras 10/62", null)] }],
          withoutPhoto: 4,
        });
      if (++polls === 1) return json({ ...view, waiting: listed(1) });
      return json({
        ...view,
        refused: { count: 1, items: [{ ...cards[1], reason: "refused", message: "Add the Set item specific." }] },
      });
    });
    await withLocalMarketplace(page, api, async (origin) => {
      await page.goto(origin + "/account/channels/ebay/conn_active/new-listings");
      const listAll = page.getByRole("button", { name: "List all 2 cards on eBay" });
      await expect(listAll).toBeInViewport();
      const single = page.getByRole("button", { name: "List Gengar 5/62 on eBay" });
      await expect(single).toBeHidden();
      await page.getByText("Or list them one at a time").click();
      await expect(single).toBeVisible();
      await page.getByText("1 more card can’t be listed yet").click();
      await expect(page.getByRole("link", { name: "Go to eBay setup" })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await listAll.click();
      await expect(page.getByRole("heading", { name: "Listing 2 cards on eBay" })).toBeVisible();
      await expect(listAll).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Listing 1 card on eBay" })).toBeVisible({ timeout: 10000 });
      await expect(page.getByText("eBay said: Add the Set item specific.")).toBeVisible({ timeout: 10000 });
      await expect(page.getByRole("button", { name: "Refresh" })).toHaveCount(0);
      expect(writes).toEqual([{ listings: "ready" }]);
      expect(polls).toBe(2);
    });
  });

  test("seller gives one eBay listing a custom label and sees it arrive @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    let polls = 0;
    const view = {
      enabled: true,
      needs: null,
      stage: null,
      reason: null,
      list: null,
      chosen: 0,
      labels: [],
      counts: [],
    };
    const choice = (key: string, listingId: string, title: string) => ({
      key,
      listingId,
      title,
      quantity: 1,
      priceUsd: "45.00",
      itemTitle: title,
      itemSubtitle: "Base Set",
      label: "CS" + listingId,
    });
    const list = {
      proof: "shown",
      total: 2,
      choices: [choice("a", "110001", "Ponyta 60/102 PSA 9"), choice("b", "110002", "Muk 13/62 CGC 9")],
      skipped: [{ reason: "labelled", count: 1, titles: ["Mew 8/64"] }],
    };
    const result = (status: string) => ({
      labels: [{ listingId: "110002", title: "Muk 13/62 CGC 9", label: "CS110002", status, message: null }],
      counts: [{ status, count: 1 }],
    });
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage"],
          },
        });
      if (req.url !== "/api/channels/ebay/connections/conn_active/listing-labels") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          writes.push(JSON.parse(body));
          json({ ...view, stage: "confirmed", chosen: 1 });
        });
        return;
      }
      if (!writes.length) return json({ ...view, stage: "ready", list });
      if (++polls === 1) return json({ ...view, stage: "sent", chosen: 1, ...result("sending") });
      return json({ ...view, stage: "done", chosen: 1, ...result("set") });
    });
    await withLocalMarketplace(page, api, async (origin) => {
      await page.goto(origin + "/account/channels/ebay/conn_active/labels");
      const muk = page.getByRole("checkbox", { name: /Muk/ });
      await expect(muk).not.toBeChecked();
      await expect(page.getByText(/Only the custom label changes on eBay/)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await muk.check();
      await page.getByRole("button", { name: "Add labels to ticked listings" }).click();
      await expect(page.getByRole("heading", { name: "Checking the listings you ticked" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Adding 1 label on eBay" })).toBeVisible();
      await expect(muk).toHaveCount(0);
      await expect(page.getByText("On eBay: 1")).toBeVisible({ timeout: 15000 });
      await expect(page.getByRole("link", { name: "Go to eBay listings" })).toBeVisible();
      expect(writes).toEqual([{ intent: "confirm", proof: "shown", listings: ["b"] }]);
      expect(polls).toBe(2);
    });
  });

  test("seller adds one graded card from an eBay listing to inventory @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    const choice = (key: string, title: string, grades: unknown[]) => ({
      key,
      listingId: "11000" + key,
      title,
      priceUsd: "45.00",
      certificate: "7000000" + key,
      companyId: "company_psa",
      company: "PSA",
      grades,
    });
    const muk = choice("2", "Muk 13/62 PSA 10", [
      { optionId: "grade_gem", label: "Gem Mint 10" },
      { optionId: "grade_pristine", label: "Pristine 10" },
    ]);
    const choices = [choice("1", "Ponyta 60/102 PSA 9", [{ optionId: "grade_9", label: "Mint 9" }]), muk];
    const view = (left: unknown[], results: unknown[]) => ({
      enabled: true,
      needs: null,
      stage: "ready",
      reason: null,
      list: {
        proof: "shown",
        total: left.length,
        choices: left,
        skipped: [{ reason: "not-a-slab", count: 1, titles: ["Mew 8/64"] }],
      },
      storageLocationIds: ["loc_main"],
      unfinished: 0,
      results,
    });
    const added = {
      listingId: muk.listingId,
      title: muk.title,
      certificate: muk.certificate,
      added: true,
      reason: null,
      itemId: "inv_1",
      draftId: "lst_1",
    };
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const path = req.url!.split("?")[0];
      if (path === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage", "inventory.view", "inventory.manage", "listings.manage"],
          },
        });
      // The title finds nothing, and its name and number a card in each of two sets, of which one has 62 cards.
      if (path === "/api/marketplace/items/suggest") {
        const found = new URL(req.url!, "http://api").searchParams.get("q") === "muk 13";
        const muks = [
          { catalogItemId: "cat_other", title: "Muk", subtitle: "Team Up #13", slug: "other", category: "singles" },
          { catalogItemId: "cat_muk", title: "Muk", subtitle: "Fossil #13", slug: "muk", category: "singles" },
        ];
        return json({ items: found ? muks : [], count: found ? muks.length : 0 });
      }
      if (path === "/api/marketplace/items/cards/sets")
        return json({
          items: [
            ["cat_other", "Team Up", 181, 2019],
            ["cat_muk", "Fossil", 62, 1999],
          ].map(([id, name, size, year]) => ({
            catalog_item_id: id,
            language_code: "en",
            set_name: name,
            set_codes: [],
            set_size: size,
            release_year: year,
            product_line_id: "ref_pokemon",
          })),
          title_sets: [],
        });
      if (path === "/api/inventory/storage-locations")
        return json({
          items: [
            {
              storage_location_id: "loc_main",
              name: "Main shelf",
              ship_from_address: { postalCode: "78701", country: "US" },
            },
          ],
        });
      if (path !== "/api/channels/ebay/connections/conn_active/listing-stock") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          writes.push(JSON.parse(body));
          json(view([choices[0]], [added]));
        });
        return;
      }
      return json(writes.length ? view([choices[0]], [added]) : view(choices, []));
    });
    await withLocalMarketplace(page, api, async (origin) => {
      const fits = async () =>
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await page.goto(origin + "/account/channels/ebay/conn_active/stock");
      await expect(page.getByRole("heading", { name: "2 graded cards can be added" })).toBeVisible();
      await expect(page.getByText(/nothing goes on sale here/)).toBeVisible();
      for (const box of await page.getByRole("checkbox").all()) await expect(box).not.toBeChecked();
      await fits();

      await page.getByRole("link", { name: "Add only Muk 13/62 PSA 10" }).click();
      const card = page.getByRole("radio", { name: /Fossil #13/ });
      await expect(card).not.toBeChecked();
      await expect(page.getByRole("radio", { name: /Team Up/ })).toHaveCount(0);
      await expect(page.getByText("Stored at Main shelf")).toBeVisible();
      await fits();
      // Nothing is sent until the card and which 10 it is are both chosen.
      await page.getByRole("button", { name: "Add to inventory" }).click();
      expect(writes).toEqual([]);
      await card.check();
      await page.getByRole("radio", { name: "Pristine 10" }).check();
      await page.getByRole("button", { name: "Add to inventory" }).click();

      await expect(page.getByRole("heading", { name: "What happened to each listing" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Open in inventory" })).toHaveAttribute(
        "href",
        "/account/inventory/items/inv_1",
      );
      await expect(page.getByRole("heading", { name: "1 graded card can be added" })).toBeVisible();
      await fits();
      await page.reload();
      expect(writes).toEqual([
        {
          intent: "add",
          proof: "shown",
          storageLocationId: "loc_main",
          listings: [{ key: "2", catalogItemId: "cat_muk", gradeId: "grade_pristine" }],
        },
      ]);
    });
  });

  test("seller says that a card whose eBay listing is gone is still there @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    const card = (itemId: string, title: string, listingStatus: string) => ({
      itemId,
      title,
      subtitle: "Base Set",
      certificate: "70000001",
      externalListingId: "110002",
      state: "ended",
      missingAt: "2026-12-30T10:00:00.000Z",
      seen: "1798624800000000",
      listingId: "lst_1",
      listingStatus,
      staysOnSale: false,
    });
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const waiting = () => {
        const cards = [card("inv_1", "Pikachu", "paused"), card("inv_2", "Mew", "draft")].slice(writes.length);
        return json({ total: cards.length, cards });
      };
      if (req.url === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage", "inventory.view", "inventory.manage", "listings.manage"],
          },
        });
      if (req.url !== "/api/channels/ebay/missing-cards") {
        res.writeHead(404).end();
        return;
      }
      if (req.method !== "POST") return waiting();
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        writes.push(JSON.parse(body));
        waiting();
      });
    });
    await withLocalMarketplace(page, api, async (origin) => {
      const fits = async () =>
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await page.goto(origin + "/account/channels/ebay/cards");
      await expect(page.getByRole("link", { name: /record the sale/ })).toHaveCount(2);
      await page.getByText("I still have this card").first().click();
      const confirm = page.getByRole("button", { name: /Pikachu/ });
      await fits();
      // Nothing is sent until the box is ticked.
      await confirm.click();
      expect(writes).toEqual([]);
      await page.getByRole("checkbox", { name: /for sale on eBay/ }).check();
      await confirm.click();
      await expect(page.getByRole("link", { name: "Pikachu", exact: true })).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Mew", exact: true })).toBeVisible();
      await page.reload();
      expect(writes).toEqual([{ itemId: "inv_1", seen: "1798624800000000", confirm: true }]);
    });
  });

  test("seller brings a card's eBay photos into its draft and names the front @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    let polls = 0;
    const photo = (name: string, side: string | null) => ({
      photoId: name,
      side,
      url: "https://photos.example/" + name + "-small.svg",
      largeUrl: "https://photos.example/" + name + "-large.svg",
    });
    const view = (status: string, confirmed: boolean, photos: unknown[], missed: unknown[] = []) => ({
      enabled: true,
      total: 1,
      page: 1,
      pages: 1,
      unsaved: [],
      cards: [
        {
          listingId: "110002",
          title: "Muk 13/62 PSA 10",
          certificate: "70000002",
          draftId: "lst_1",
          status,
          reason: null,
          missed,
          leftOut: 0,
          draft: { open: true, room: 10, confirmed, photos },
        },
      ],
    });
    const now = () => {
      if (writes.length === 0) return view("none", false, []);
      if (writes.length > 1) return view("done", true, [photo("label", "back"), photo("card", "front")]);
      // The photos arrive while the seller waits on the page.
      if (++polls < 3) return view("waiting", false, []);
      return view("done", false, [photo("label", null), photo("card", null)], [{ position: 3, reason: "too-large" }]);
    };
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const path = req.url!.split("?")[0];
      if (path === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage", "inventory.view", "inventory.manage", "listings.manage"],
          },
        });
      if (path !== "/api/channels/ebay/connections/conn_active/listing-photos") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          writes.push(JSON.parse(body));
          json(view("waiting", false, []));
        });
        return;
      }
      return json(now());
    });
    await withLocalMarketplace(page, api, async (origin) => {
      const fits = async () =>
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await page.route("https://photos.example/**", (route) =>
        route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400"><rect width="300" height="400" fill="#357"/></svg>',
        }),
      );
      await page.goto(origin + "/account/channels/ebay/conn_active/photos");
      await expect(page.getByText(/nothing is published here/)).toBeVisible();
      await fits();
      await page.getByRole("button", { name: "Get the eBay photos of Muk 13/62 PSA 10" }).click();
      await expect(page.getByRole("heading", { name: "Getting the photos of 1 card" })).toBeVisible();

      // Without another press, once the photos are there.
      await expect(page.getByRole("heading", { name: "Check the photos of 1 card" })).toBeVisible({ timeout: 15000 });
      await expect(page.getByRole("img", { name: "Photo 2 of Muk 13/62 PSA 10" })).toBeVisible();
      await expect(page.getByText("Photo 3 is too large to use here.")).toBeVisible();
      await fits();
      // The first photo is only suggested as the front, and here it is the back.
      await expect(page.getByRole("radio", { name: "Front" }).first()).toBeChecked();
      await page.getByRole("radio", { name: "Front" }).nth(1).check();
      await page.getByRole("radio", { name: "Back" }).first().check();
      expect(writes).toHaveLength(1);
      await page.getByRole("button", { name: "Save front and back" }).click();
      await expect(page.getByRole("heading", { name: "1 card is ready to look over" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Open the draft of Muk 13/62 PSA 10" })).toHaveAttribute(
        "href",
        "/account/listings/lst_1",
      );
      await fits();
      await page.reload();
      expect(writes).toEqual([
        { intent: "bring", listingIds: ["110002"] },
        { intent: "confirm", cards: [{ listingId: "110002", front: "card", back: "label" }] },
      ]);
    });
  });

  test("seller gets the photos of cards from a recent eBay list and is sent to read an old one again @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    // A slab added on its own is known only from the seller's last list, which can be too old to ask from.
    const card = (listingId: string, title: string, listOld: boolean) => ({
      listingId,
      title,
      certificate: "7000" + listingId,
      draftId: "lst_" + listingId,
      listOld,
      status: "none",
      reason: null,
      missed: [],
      leftOut: 0,
      draft: { open: true, room: 24, confirmed: false, photos: [] },
    });
    const cards = [
      card("110001", "Palkia VSTAR GG67/GG70 PSA 9", true),
      card("110002", "Muk 13/62 PSA 10", false),
      card("110003", "Ponyta 60/102 PSA 9", false),
    ];
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const path = req.url!.split("?")[0];
      if (path === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage", "inventory.view", "inventory.manage", "listings.manage"],
          },
        });
      if (path !== "/api/channels/ebay/connections/conn_active/listing-photos") {
        res.writeHead(404).end();
        return;
      }
      const answer = () => {
        const asked = cards.map((one) => (writes.length && !one.listOld ? { ...one, status: "waiting" } : one));
        json({ enabled: true, total: 3, page: 1, pages: 1, unsaved: [], cards: asked });
      };
      if (req.method !== "POST") return answer();
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        writes.push(JSON.parse(body));
        answer();
      });
    });
    await withLocalMarketplace(page, api, async (origin) => {
      const fits = async () =>
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await page.goto(origin + "/account/channels/ebay/conn_active/photos");
      await expect(page.getByRole("heading", { name: "3 cards need photos" })).toBeVisible();
      await expect(page.getByRole("button", { name: /^Get the eBay photos of/ })).toHaveCount(2);
      await expect(page.getByRole("button", { name: /Palkia/ })).toHaveCount(0);
      await expect(page.getByText(/more than an hour old/)).toBeVisible();
      await expect(page.getByRole("link", { name: "Read my eBay listings again" })).toHaveAttribute(
        "href",
        "/account/channels/ebay/conn_active/stock",
      );
      await fits();
      await page.getByRole("button", { name: "Get the photos of all 2 cards" }).click();
      await expect(page.getByRole("heading", { name: "Getting the photos of 2 cards" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "1 card needs photos" })).toBeVisible();
      await fits();
      expect(writes).toEqual([{ intent: "bring", listingIds: ["110002", "110003"] }]);
    });
  });
}
