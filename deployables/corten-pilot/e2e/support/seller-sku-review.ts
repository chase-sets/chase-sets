import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { signInWithPassword } from "./auth";
import { marketplaceBrowserE2eSellerCredentials } from "./seed-contract";
import { onCortenMarketplace, onDeployedMarketplace } from "./system";

const reviewPath = "/account/inventory/tcgplayer-listings";
const root = "/api/inventory/channel-skus";
// The same binary the marketplace browser gate builds and runs (scripts/dev-system-config.mjs).
const marketplaceBinary =
  process.env.CORTEN_MARKETPLACE_BINARY?.trim() ||
  fileURLToPath(
    new URL(
      "../../target/debug/corten-pilot-marketplace" + (process.platform === "win32" ? ".exe" : ""),
      import.meta.url,
    ),
  );

type Write = { path: string; body: Record<string, unknown> };
const listing = (productName: string, number: string) => ({
  productLine: "Pokemon",
  setName: "Prismatic Evolutions",
  productName,
  number,
  condition: "Near Mint",
});
const choose = (dimensionName: string, options: [string, string][]) => ({
  kind: "choose-option",
  dimensionId: "dim",
  dimensionName,
  options: options.map(([optionId, label]) => ({ optionId, label })),
});
const form = choose("Form", [
  ["opt_raw", "Raw"],
  ["opt_graded", "Graded"],
]);

// Only the API is a stand-in. Like Inventory's channel SKU links, it keeps one account-level form
// answer by revision, refuses a stale one, holds the waiting listings on that one answer until the
// seller says they are raw cards, and confirms "the rest are raw" only for a look it handed out.
// With `printings`, three listings ask only whether they are the card: one is confirmed with the
// others, which are two printings of one card and keep their questions.
function reviewApi(printings: boolean) {
  let assertion: string | null = null;
  let revision = 4;
  let matched = 412;
  let needsPrinting = !printings;
  let confirming = printings
    ? [
        { skuId: "7004001", name: "Kuriboh", printing: "1st Edition" },
        { skuId: "7004002", name: "Feral Imp", printing: "1st Edition" },
        { skuId: "7004003", name: "Feral Imp", printing: "Unlimited" },
      ]
    : [];
  let waiting = [
    { skuId: "7002001", name: "Charizard ex", number: "199/165" },
    { skuId: "7002002", name: "Mew ex", number: "151/165" },
    { skuId: "7002003", name: "Pikachu ex", number: "238/191" },
  ];
  const slabs: string[] = [];
  const writes: Write[] = [];
  const looks = new Set<string>();
  const awaiting = () =>
    waiting.map((sku) => ({
      skuId: sku.skuId,
      revision: 3,
      reason: "confirm-raw-listings",
      action: form,
      listing: listing(sku.name, sku.number),
    }));
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "/", "http://stand-in");
    if (url.pathname === "/api/auth/session")
      return json({
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["inventory.view", "inventory.manage"],
        },
      });
    if (req.method === "GET" && url.pathname === root)
      return json({
        review: {
          status: "needs-you",
          counts: {
            matched,
            needsYou: Number(needsPrinting) + slabs.length + confirming.length,
            awaitingForm: waiting.length,
            excluded: 1,
            matching: 0,
          },
          form: {
            assertion,
            assertedAt: assertion ? "2026-12-15T10:00:00.000Z" : null,
            revision,
            awaiting: waiting.length,
          },
          needsYou: {
            items: needsPrinting
              ? [
                  {
                    skuId: "7001001",
                    revision: 3,
                    reason: "choose-printing",
                    action: choose("Printing", [
                      ["opt_holo", "Holofoil"],
                      ["opt_reverse", "Reverse Holofoil"],
                    ]),
                    listing: listing("Umbreon ex", "161/131"),
                  },
                ]
              : confirming.map((sku) => ({
                  skuId: sku.skuId,
                  revision: 3,
                  reason: "choose-printing",
                  action: choose("", [["printing:" + sku.printing, sku.printing]]),
                  listing: { ...listing(sku.name, "MRD-EN001"), condition: "Near Mint " + sku.printing },
                })),
            nextCursor: null,
          },
        },
      });
    if (req.method === "GET" && url.pathname === root + "/items") {
      if (url.searchParams.get("group") === "awaiting-form") {
        // The API finds the seller's look itself; the list has one page, so its first page completes it.
        expect(url.searchParams.has("look")).toBe(false);
        if (url.searchParams.has("cursor")) return json({ items: [], nextCursor: null, look: null });
        const look = [...looks][0] ?? randomUUID();
        looks.add(look);
        return json({ items: awaiting(), nextCursor: null, look, lookComplete: true });
      }
      if (url.searchParams.get("group") === "excluded")
        return json({
          items: [
            {
              skuId: "7003001",
              revision: 2,
              reason: "printing-not-in-catalog",
              action: { kind: "ignore" },
              listing: listing("Pikachu", "025/165"),
            },
          ],
          nextCursor: null,
        });
      return json({ error: { code: "channel_sku_refused" } }, 400);
    }
    if (req.method !== "POST") return json({}, 404);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    writes.push({ path: url.pathname, body });
    if (url.pathname === root + "/tcgplayer/form") {
      if (body.revision !== revision) return json({ error: { code: "channel_sku_refused" }, reason: "changed" }, 409);
      if (body.assertion === "raw-except-marked" && !looks.has(String(body.look)))
        return json({ error: { code: "channel_sku_refused" }, reason: "unseen" }, 409);
      assertion = (body.assertion as string | null) ?? null;
      revision++;
      if (assertion === "all-raw" || assertion === "raw-except-marked") {
        matched += waiting.length;
        waiting = [];
      }
      return json({ kind: "saved" });
    }
    if (url.pathname === root + "/tcgplayer/confirm-printings") {
      const sent = (body.skus as { skuId: string }[]).map((sku) => sku.skuId);
      const confirmed = confirming.filter((sku) => sent.includes(sku.skuId) && sku.name === "Kuriboh").length;
      confirming = confirming.filter((sku) => sku.name !== "Kuriboh");
      matched += confirmed;
      const skus = sent.map((skuId) => ({
        skuId,
        outcome: confirming.some((sku) => sku.skuId === skuId) ? "another-printing" : "confirmed",
      }));
      return json({ kind: "confirmed", confirmed, changed: 0, needsLook: confirming.length, skus });
    }
    const answered = /^\/api\/inventory\/channel-skus\/tcgplayer\/(\d+)\/answer$/.exec(url.pathname);
    if (answered?.[1] === "7001001" && body.optionId === "opt_reverse" && body.revision === 3 && needsPrinting) {
      needsPrinting = false;
      matched++;
      return json({ kind: "answered", state: "matched", revision: 4 });
    }
    if (answered && body.optionId === "opt_graded" && waiting.some((sku) => sku.skuId === answered[1])) {
      // A slab leaves the waiting list for its own question.
      slabs.push(answered[1]!);
      waiting = waiting.filter((sku) => sku.skuId !== answered[1]);
      return json({ kind: "answered", state: "needs-you", revision: 4 });
    }
    return json({ error: { code: "channel_sku_refused" }, reason: "not-asked" }, 409);
  }
  const server = createServer((req, res) => {
    void respond(req, res).catch(() => res.destroy());
  });
  return { server, writes };
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port.");
  return address.port;
}

async function withReviewSeller(
  page: Page,
  run: (origin: string, writes: Write[]) => Promise<void>,
  { printings = false } = {},
) {
  const reservation = createServer();
  const port = await listen(reservation);
  const { server: api, writes } = reviewApi(printings);
  const apiPort = await listen(api);
  const origin = "http://127.0.0.1:" + port;
  reservation.close();
  await once(reservation, "close");
  const child = spawn(marketplaceBinary, [], {
    windowsHide: true,
    stdio: "ignore",
    env: {
      SystemRoot: process.env.SystemRoot,
      HOST: "127.0.0.1",
      PORT: String(port),
      PUBLIC_PROTO: "http",
      MARKETPLACE_WEB_ORIGIN: origin,
      CHASE_SETS_MARKETPLACE_INDEXING: "off",
      CHASE_SETS_INTERNAL_API_ORIGIN: "http://127.0.0.1:" + apiPort,
    },
  });
  try {
    await once(child, "spawn");
    await expect
      .poll(
        async () =>
          fetch(origin + "/health/ready").then(
            (r) => r.ok,
            () => false,
          ),
        { timeout: 15000 },
      )
      .toBe(true);
    await page.context().addCookies([{ name: "chase_sets_session", value: "synthetic-sku-review", url: origin }]);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    await run(origin, writes);
    expect(errors).toEqual([]);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
    api.closeAllConnections();
    api.close();
  }
}

async function answerRawCardsInOneTap(page: Page) {
  await withReviewSeller(page, async (origin, writes) => {
    await page.goto(origin + reviewPath);
    await expect(page.getByRole("heading", { name: "TCGplayer listings", level: 1 })).toBeVisible();
    await expect(page.getByText("Listings waiting on this answer: 3")).toBeVisible();
    // One question for the account, never one per waiting listing.
    await expect(page.getByText("Charizard ex")).toHaveCount(0);
    await page.getByRole("button", { name: "Yes, all raw cards" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
    await expect(page.getByText("Are your TCGplayer listings raw cards?")).toHaveCount(0);
    await expect(page.getByText("You said your TCGplayer listings are raw cards.")).toBeVisible();
    expect(writes).toEqual([
      { path: root + "/tcgplayer/form", body: { assertion: "all-raw", revision: 4, look: null } },
    ]);
    // Listings Chase Sets can't link stay folded until asked for, in the seller's words.
    await expect(page.getByText("This printing isn't in the Chase Sets catalog for this item yet.")).toHaveCount(0);
    await page.getByRole("link", { name: "Show listings we can't link yet (1)" }).click();
    await expect(page.getByText("This printing isn't in the Chase Sets catalog for this item yet.")).toBeVisible();
    await expect(page.getByText("printing-not-in-catalog")).toHaveCount(0);
  });
}

async function markSlabsThenConfirmTheRest(page: Page) {
  await withReviewSeller(page, async (origin, writes) => {
    await page.goto(origin + reviewPath);
    await page.getByRole("button", { name: "Some are graded slabs" }).click();
    await expect(page.getByRole("heading", { name: "Mark your graded slabs" })).toBeVisible();
    const charizard = page.getByRole("listitem").filter({ hasText: "Charizard ex" });
    await charizard.getByRole("button", { name: "Graded" }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "Charizard ex" })).toHaveCount(0);
    await expect(page.getByRole("listitem").filter({ hasText: "Mew ex" })).toBeVisible();
    await page.getByRole("button", { name: "The rest are raw cards" }).click();
    await expect(
      page.getByText("You said your TCGplayer listings are raw cards, except the slabs you marked."),
    ).toBeVisible();
    expect(writes).toMatchObject([
      { path: root + "/tcgplayer/form", body: { assertion: "some-graded", revision: 4, look: null } },
      { path: root + "/tcgplayer/7002001/answer", body: { optionId: "opt_graded", revision: 3 } },
      {
        path: root + "/tcgplayer/form",
        body: { assertion: "raw-except-marked", revision: 5, look: expect.stringMatching(/^[0-9a-f-]{36}$/) },
      },
    ]);
  });
}

export function registerSellerSkuReviewTests() {
  test.describe("SKU review without JavaScript", () => {
    test.use({ javaScriptEnabled: false });
    test("Back after saving a printing does not repeat the answer @marketplace-seller @browser-e2e-seed", async ({
      page,
    }) => {
      test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
      await withReviewSeller(page, async (origin, writes) => {
        await page.goto(origin + reviewPath);
        await page.getByRole("button", { name: "Reverse Holofoil" }).click();
        await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
        await expect(page.getByText("Umbreon ex")).toHaveCount(0);
        await page.getByRole("link", { name: "Show listings we can't link yet (1)" }).click();
        await expect(page.getByText("This printing isn't in the Chase Sets catalog for this item yet.")).toBeVisible();
        await page.goBack();
        await expect(page).toHaveURL(origin + reviewPath);
        await expect(page.getByRole("heading", { name: "TCGplayer listings", level: 1 })).toBeVisible();
        await page.reload();
        await expect(page.getByText("Saved.", { exact: true })).toHaveCount(0);
        expect(writes).toEqual([
          { path: root + "/tcgplayer/7001001/answer", body: { optionId: "opt_reverse", revision: 3 } },
        ]);
      });
    });
  });
  test("seller opens the TCGplayer listings review from inventory @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses the local seller and inventory seed.");
    const path = "/account/inventory";
    await page.goto("/sign-in?returnTo=" + encodeURIComponent(path));
    await signInWithPassword(page, new URL(page.url()).origin, marketplaceBrowserE2eSellerCredentials());
    await page.goto(path);
    await page.getByRole("link", { name: "TCGplayer listings", exact: true }).click();
    await expect(page.getByRole("heading", { name: "TCGplayer listings", level: 1 })).toBeVisible();
    await page.getByRole("link", { name: "Back to inventory" }).click();
    await expect(page).toHaveURL(new RegExp(path + "$"));
  });
  test("seller answers the raw cards question once for every waiting TCGplayer listing @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await answerRawCardsInOneTap(page);
  });
  test("seller confirms the printings on the page together and sees which still need a look @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await withReviewSeller(
      page,
      async (origin, writes) => {
        await page.goto(origin + reviewPath);
        await page.getByRole("button", { name: "Confirm these printings" }).click();
        await expect(page.getByText("Confirmed: 1. Not confirmed: 2.")).toBeVisible();
        await expect(page.getByText("Kuriboh")).toHaveCount(0);
        await expect(page.getByRole("heading", { name: "Feral Imp" })).toHaveCount(2);
        // Asking the same two again could only get the same answer.
        await expect(page.getByRole("button", { name: "Confirm these printings" })).toHaveCount(0);
        const skus = ["7004001", "7004002", "7004003"].map((skuId) => ({ skuId, revision: 3 }));
        expect(writes).toEqual([{ path: root + "/tcgplayer/confirm-printings", body: { skus } }]);
      },
      { printings: true },
    );
  });
  test("seller marks a graded slab and confirms the rest are raw cards @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await markSlabsThenConfirmTheRest(page);
  });
}
