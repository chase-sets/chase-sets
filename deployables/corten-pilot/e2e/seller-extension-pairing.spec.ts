import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { withLocalMarketplace } from "./support/local-marketplace";
import { press } from "./support/press";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// One-click extension pairing on a TCGplayer connection's page: the seller presses Pair this
// browser's extension, the page asks the Chase Sets extension in this browser to finish the
// request Channels opened, and the panel then shows Paired. The API and the extension are
// stand-ins: the extension is a stub of `chrome.runtime.sendMessage`, so nothing here loads an
// extension or reaches TCGplayer.

const connection = "/api/channels/connections/cards";
const sellerExtension = "ebnhngdhefamkdjajldafonajgkadfhh";
const platformExtension = "ghemdloifdkoadnapmigabiekchlholm";
const pairRequest = { type: "pair-pending-request", connectionId: "cards" };

function pairingApi() {
  const requests: string[] = [];
  const unpairs: string[] = [];
  let state: "unpaired" | "code" | "paired" = "unpaired";
  let movedElsewhere = false;
  const json = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://stand-in");
    if (url.pathname === "/api/auth/session")
      return json(res, {
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["channels.view", "channels.manage"],
        },
      });
    if (url.pathname === connection)
      return json(res, {
        connectionId: "cards",
        providerKey: "tcgplayer",
        environment: "production",
        status: "active",
        createdAt: "2026-12-01T12:00:00.000Z",
        allowedActions: ["pause", "disconnect"],
      });
    if (url.pathname === connection + "/manual-sync")
      return json(res, {
        inboundCoverage: { state: "live", reason: null },
        run: null,
        actions: [],
        leaseCountdownMs: null,
        requestedListingCount: 0,
        composedListingCount: 0,
        attentionReason: null,
        verificationCandidate: null,
      });
    if (url.pathname === connection + "/connector-pairing")
      return json(res, {
        state,
        pairingId: state === "unpaired" ? null : "pair_1",
        revision: state === "unpaired" ? null : 1,
        codeExpiresAt: state === "code" ? "2026-12-21T15:10:00.000Z" : null,
        lastSeenAt: null,
        grantorActive: state === "paired" ? true : undefined,
      });
    const sent = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    };
    if (url.pathname === connection + "/connector-pairing/unpair" && req.method === "POST") {
      unpairs.push(await sent());
      if (movedElsewhere) return json(res, { error: "conflict" }, 409);
      state = "unpaired";
      return json(res, { state });
    }
    if (url.pathname === connection + "/connector-pairing/code" && req.method === "POST") {
      requests.push(await sent());
      state = "code";
      // The code is the extension's to find through the seller's sign-in; the page must never show it.
      return json(res, {
        pairingId: "pair_1",
        revision: 1,
        code: "CODE-NEVER-SHOWN",
        expiresAt: "2026-12-21T15:10:00.000Z",
      });
    }
    return json(res, { error: { code: "not_found", message: "Not found." } }, 404);
  }
  return {
    server: createServer((req, res) => void respond(req, res)),
    requests,
    unpairs,
    /** Another browser was paired after the page was drawn. */
    moveElsewhere: () => {
      movedElsewhere = true;
    },
    /** The extension finished the request, as its authorize step tells Channels. */
    pair: () => {
      state = "paired";
    },
  };
}

type Answer = { outcome: string; reason?: string } | "absent";

/**
 * A stand-in for the browser's `chrome.runtime` as a page admitted by an extension's
 * `externally_connectable` sees it. Each extension answers as `answers` says; "absent" rejects as
 * Chrome does for an extension that is not installed. Returns what the page sent, in order.
 */
async function stubExtensions(page: Page, answers: Record<string, Answer>, onAsked: (extension: string) => void) {
  const asked: [string, unknown][] = [];
  await page.exposeFunction("__chaseSetsExtensionAsked", (extension: string, message: unknown) => {
    asked.push([extension, message]);
    onAsked(extension);
    return answers[extension] ?? "absent";
  });
  await page.addInitScript(() => {
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        runtime: {
          sendMessage: async (extension: string, message: unknown) => {
            const ask = Reflect.get(globalThis, "__chaseSetsExtensionAsked") as (
              extension: string,
              message: unknown,
            ) => Promise<unknown>;
            const answer = await ask(extension, message);
            if (answer === "absent") throw new Error("Could not establish connection. Receiving end does not exist.");
            return answer;
          },
        },
      },
    });
  });
  return asked;
}

const pairButton = (page: Page) => page.getByRole("button", { name: "Pair this browser's extension" });
const trying = (page: Page) => page.getByText("Pairing with the Chase Sets extension in this browser.");
const unfinished = (page: Page) =>
  page.getByText("The extension in this browser hasn't finished pairing.", { exact: false });
const elsewhere = (page: Page) =>
  page.getByText("The extension in this browser is already paired to a different connection", { exact: false });
const local = "Uses only the local Corten marketplace binary.";

test("seller pairs the extension in this browser with one press @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, local);
  const api = pairingApi();
  const asked = await stubExtensions(page, { [sellerExtension]: { outcome: "paired" } }, () => api.pair());
  await withLocalMarketplace(page, api.server, async (origin) => {
    await page.goto(origin + "/account/channels/cards");
    await expect(page.getByRole("heading", { name: "Browser extension" })).toBeVisible();
    // Opening the page asks neither Channels nor the extension.
    expect(asked).toEqual([]);
    expect(api.requests).toEqual([]);
    await pairButton(page).click();
    await expect(page.getByText("Your extension is paired.")).toBeVisible();
    // One request to Channels, then one message to the seller's extension: the connection, nothing else.
    expect(api.requests).toEqual(['{"keepPaired":true}']);
    expect(asked).toEqual([[sellerExtension, pairRequest]]);
    await expect(page).toHaveURL(origin + "/account/channels/cards");
    await expect(pairButton(page)).toHaveCount(0);
    await expect(page.getByText("CODE-NEVER-SHOWN")).toHaveCount(0);
    expect(await page.content()).not.toContain("CODE-NEVER-SHOWN");
    const width = page.viewportSize()?.width ?? 1280;
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("extension-paired-" + width + ".png"), fullPage: true });
    // Reading the page again asks nothing more.
    await page.reload();
    await expect(page.getByText("Your extension is paired.")).toBeVisible();
    expect(asked).toHaveLength(1);
    expect(api.requests).toHaveLength(1);
  });
});

test("seller is told to finish in the extension when it does not pair, and checks again @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, local);
  const api = pairingApi();
  // The seller build is not installed; the platform build is, and says the sign-in is missing.
  const asked = await stubExtensions(
    page,
    { [platformExtension]: { outcome: "failed", reason: "sign-in-needed" } },
    () => undefined,
  );
  await withLocalMarketplace(page, api.server, async (origin) => {
    await page.goto(origin + "/account/channels/cards");
    await pairButton(page).click();
    await expect(unfinished(page)).toBeVisible();
    await expect(trying(page)).toBeHidden();
    await expect(page.getByText("Finish pairing in the extension")).toBeVisible();
    expect(asked).toEqual([
      [sellerExtension, pairRequest],
      [platformExtension, pairRequest],
    ]);
    await page.screenshot({ path: test.info().outputPath("extension-unfinished.png"), fullPage: true });
    // A reload while the request waits never asks the extension.
    await page.reload();
    await expect(page.getByText("Finish pairing in the extension")).toBeVisible();
    await expect(unfinished(page)).toHaveCount(0);
    expect(asked).toHaveLength(2);
    // The seller pairs from the extension itself, then checks.
    api.pair();
    await page.getByRole("button", { name: "Check pairing" }).click();
    await expect(page.getByText("Your extension is paired.")).toBeVisible();
    await expect(page).toHaveURL(origin + "/account/channels/cards");
    expect(asked).toHaveLength(2);
    expect(api.requests).toEqual(['{"keepPaired":true}']);
  });
});

test("seller is told when this browser's extension is paired to a different connection @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, local);
  const api = pairingApi();
  const asked = await stubExtensions(page, { [sellerExtension]: { outcome: "paired-elsewhere" } }, () => undefined);
  await withLocalMarketplace(page, api.server, async (origin) => {
    await page.goto(origin + "/account/channels/cards");
    await pairButton(page).click();
    await expect(elsewhere(page)).toBeVisible();
    await expect(unfinished(page)).toBeHidden();
    await expect(trying(page)).toBeHidden();
    // The first extension answered, so the platform build is not asked.
    expect(asked).toEqual([[sellerExtension, pairRequest]]);
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("extension-elsewhere.png"), fullPage: true });
  });
});

test("seller without the extension in this browser sees what to do next @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, local);
  const api = pairingApi();
  await withLocalMarketplace(page, api.server, async (origin) => {
    await page.goto(origin + "/account/channels/cards");
    await pairButton(page).click();
    await expect(page.getByText("Finish pairing in the extension")).toBeVisible();
    await expect(page.getByText("then click Pair this browser", { exact: false })).toBeVisible();
    await expect(trying(page)).toBeHidden();
    await expect(unfinished(page)).toBeHidden();
    await expect(elsewhere(page)).toBeHidden();
    await expect(page.getByRole("button", { name: "Check pairing" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Start pairing again" })).toBeVisible();
    expect(api.requests).toEqual(['{"keepPaired":true}']);
  });
});

const moveButton = (page: Page) => page.getByRole("button", { name: "Move to another browser" });
const question = (page: Page) => page.getByRole("dialog", { name: "Unpair this extension?" });
const fits = (page: Page) => page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth);

/** Unpairs from the page after its question, with or without a script. */
async function moveBrowser(page: Page, origin: string, api: ReturnType<typeof pairingApi>) {
  await press(moveButton(page));
  await expect(question(page)).toBeVisible();
  await expect(question(page).getByText("could also sell here", { exact: false })).toBeVisible();
  // Cancel changes nothing.
  await press(question(page).getByRole("button", { name: "Cancel" }));
  await expect(question(page)).toBeHidden();
  expect(api.unpairs).toEqual([]);
  await press(moveButton(page));
  await press(question(page).getByRole("button", { name: "Unpair" }));
  await expect(page).toHaveURL(origin + "/account/channels/cards#extension-pairing");
  await expect(page.getByText("Until a browser is paired", { exact: false })).toBeVisible();
  await expect(moveButton(page)).toHaveCount(0);
  expect(api.unpairs).toEqual(['{"pairingId":"pair_1","revision":1}']);
}

for (const colorScheme of ["light", "dark"] as const)
  test(`seller moves the extension to another browser (${colorScheme}) @marketplace-seller @browser-e2e-seed`, async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, local);
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const api = pairingApi();
    api.pair();
    const asked = await stubExtensions(page, { [sellerExtension]: { outcome: "paired" } }, () => api.pair());
    await withLocalMarketplace(page, api.server, async (origin) => {
      const picture = (name: string) =>
        page.screenshot({
          path: test.info().outputPath(`extension-${name}-${colorScheme}-${page.viewportSize()?.width}.png`),
          fullPage: name === "unpaired",
        });
      await page.goto(origin + "/account/channels/cards");
      await page.locator("#extension-pairing").scrollIntoViewIfNeeded();
      await picture("paired");
      await moveButton(page).click();
      await expect(question(page)).toBeVisible();
      expect(await fits(page)).toBe(true);
      await picture("question");
      await page.keyboard.press("Escape");
      await moveBrowser(page, origin, api);
      await page.getByText("How pairing works").click();
      expect(await fits(page)).toBe(true);
      await picture("unpaired");
      // The browser that opens the page now can pair at once.
      expect(asked).toEqual([]);
      await pairButton(page).click();
      await expect(page.getByText("Your extension is paired.")).toBeVisible();
      await expect(moveButton(page)).toBeVisible();
    });
  });

test("seller is told when another browser was paired meanwhile, and nothing is unpaired @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, local);
  const api = pairingApi();
  api.pair();
  await withLocalMarketplace(page, api.server, async (origin) => {
    await page.goto(origin + "/account/channels/cards");
    api.moveElsewhere();
    await moveButton(page).click();
    await question(page).getByRole("button", { name: "Unpair" }).click();
    await expect(page.getByRole("alert")).toContainText("so nothing was unpaired.");
    await expect(page.getByText("Your extension is paired.")).toBeVisible();
  });
});

test.describe("without a script", () => {
  test.use({ javaScriptEnabled: false });
  test("seller moves the extension with a plain form post @marketplace-seller @browser-e2e-seed", async ({ page }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, local);
    const api = pairingApi();
    api.pair();
    await withLocalMarketplace(page, api.server, async (origin) => {
      await page.goto(origin + "/account/channels/cards");
      await moveBrowser(page, origin, api);
      await expect(pairButton(page)).toBeVisible();
    });
  });
  test("seller starts pairing with a plain form post and checks it the same way @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, local);
    const api = pairingApi();
    await withLocalMarketplace(page, api.server, async (origin) => {
      await page.goto(origin + "/account/channels/cards");
      await pairButton(page).click();
      await expect(page).toHaveURL(origin + "/account/channels/cards#extension-pairing");
      await expect(page.getByText("Finish pairing in the extension")).toBeVisible();
      await expect(trying(page)).toHaveCount(0);
      expect(api.requests).toEqual(['{"keepPaired":true}']);
      api.pair();
      await page.getByRole("button", { name: "Check pairing" }).click();
      await expect(page).toHaveURL(origin + "/account/channels/cards#extension-pairing");
      await expect(page.getByText("Your extension is paired.")).toBeVisible();
      expect(api.requests).toHaveLength(1);
    });
  });
});
