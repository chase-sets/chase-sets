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

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port.");
  return address.port;
}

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
