import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";

// The same binary the marketplace browser gate builds and runs (scripts/dev-system-config.mjs).
const marketplaceBinary =
  process.env.CORTEN_MARKETPLACE_BINARY?.trim() ||
  fileURLToPath(
    new URL(
      "../../target/debug/corten-pilot-marketplace" + (process.platform === "win32" ? ".exe" : ""),
      import.meta.url,
    ),
  );

/** A synthetic signed-in seller who may view and manage fulfillment, as the stand-in APIs answer it. */
export const syntheticSeller = {
  actor: {
    userId: "usr_demo",
    accountId: "acc_demo",
    roleKey: "seller",
    permissions: ["fulfillment.view", "fulfillment.manage"],
  },
};

export async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port.");
  return address.port;
}

/**
 * Runs the marketplace binary on a loopback port with `api` as its platform API, signs the page in
 * with a synthetic session, keeps the page on that origin, and fails on any page error. Only the
 * API is a stand-in, so the shared seller seed is left alone.
 */
export async function withLocalMarketplace(page: Page, api: Server, run: (origin: string) => Promise<void>) {
  const reservation = createServer();
  const port = await listen(reservation);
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
    await page.context().addCookies([{ name: "chase_sets_session", value: "synthetic-seller-test", url: origin }]);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    await run(origin);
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

// Backward-compatible name used by the eBay listing-check browser fixture.
export const withMarketplace = withLocalMarketplace;
