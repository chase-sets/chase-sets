// Checks the seller's TCGplayer extension on staging: a new connection, a pairing, one job with its results, and the
// same extension after the seller has taken its access away.
//
//   CONNECTOR_STAGING_PERSONA_MAGIC_LINK_SECRET=... pnpm run staging-pass --client-id cc_client_... [--seller card-vault]
//
// TCGplayer is never asked: no host but staging's marketplace resolves in this browser, and the one export is answered here.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { build } from "vite";
import { TCGPLAYER_CONNECTOR_REDIRECT_URI } from "@chase-sets/channels/client";
import { linkIntentOrigins } from "@chase-sets/platform-runtime/link-intents";
import { syntheticExportHeader } from "../__tests__/harness/origins";

const bearerName = "CONNECTOR_STAGING_PERSONA_MAGIC_LINK_SECRET";
// Sent to staging once, and never to the browser or the build.
const bearer = process.env[bearerName];
delete process.env[bearerName];

const platform = linkIntentOrigins["marketplace-web"].staging;
const callbackOrigin = new URL(TCGPLAYER_CONNECTOR_REDIRECT_URI).origin;
const liveExport = "https://store.tcgplayer.com/Admin/Pricing/DownloadMyExportCSV?type=Pricing";
const extension = resolve(import.meta.dirname, "..");
/** What Chromium needs to start. No other variable of this process reaches it. */
const browserVariables =
  /^(?:path|home|user|lang|te?mp|tmpdir|display|xauthority|wayland_display|xdg_runtime_dir|systemroot|systemdrive|windir|userprofile|localappdata|appdata|programfiles|programdata)$/i;

type Exchange = { path: string; status: number; work?: readonly string[] | null; outcomes?: readonly string[] };
type Connection = { connectionId?: string; providerKey?: string; status?: string };
/** The fields this pass reads from the answers it asks for. */
type Body = Connection & {
  state?: string;
  nextCursor?: string | null;
  items?: readonly (Connection & { is_archived?: boolean; storage_location_id?: string })[];
};
type Sent = { providerWindow?: unknown; outcomes?: readonly { outcome?: { kind?: string } }[] };
type Claimed = { reservation?: { operations: readonly { operationKind: string }[] } | null };

const { values } = parseArgs({
  args: process.argv.slice(process.argv[2] === "--" ? 3 : 2),
  options: {
    "client-id": { type: "string" },
    seller: { type: "string", default: "card-vault" },
    headed: { type: "boolean", default: false },
  },
});

let connectionId: string | undefined;
const clean = (text: string) =>
  text
    .replaceAll(/cc(?:_(?:at|rt|code)|p)_[A-Za-z0-9_-]+/g, "<secret>")
    .replaceAll(connectionId ?? "\u0000", "<connection>");
const say = (text: string, facts: object = {}) =>
  console.log(`${new Date().toISOString()} ${text} ${clean(JSON.stringify(facts))}`);
function must(holds: unknown, text: string, facts?: object): asserts holds {
  say(`${holds ? "ok" : "FAILED"}: ${text}`, facts);
  if (!holds) throw new Error(text);
}
async function until<T>(read: () => Promise<T> | T, ms = 20_000): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((done) => setTimeout(done, 200))) {
    const value = await Promise.resolve()
      .then(read)
      .catch(() => undefined);
    if (value) return value;
  }
  return undefined;
}

/** Three made-up rows that match nothing: their ids are far outside TCGplayer's. */
const exportFile = [
  syntheticExportHeader.join(","),
  ...[1, 2, 3].map(
    (n) => `${990_000_000 + n},Synthetic Line,Synthetic Set,Card ${n},,${n},Common,Near Mint,1.00,,1.50,0.90,1,0,1.25,`,
  ),
  "",
].join("\n");

async function signIn(page: Page) {
  const issued = await fetch(`${platform}/api/auth/staging-persona-sign-in`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, origin: platform },
    body: JSON.stringify({ alias: values.seller }),
  });
  // Staging gives a test seller three links in ten minutes.
  must(issued.ok, "staging gave a sign-in link for the test seller", { status: issued.status });
  const link = new URL(((await issued.json()) as { link: string }).link);
  if (link.origin !== platform || link.pathname !== "/sign-in/magic") throw new Error("the link isn't the marketplace's");
  // Playwright's own error would print the link.
  await page.goto(link.href).catch(() => {
    throw new Error("the sign-in link did not open");
  });
  const opened = await page.goto(`${platform}/account/channels`);
  must(opened?.status() === 200 && new URL(page.url()).pathname === "/account/channels", "signed in");
}

async function pass(context: BrowserContext, page: Page, exchanges: Exchange[], provider: string[], stopped: string[]) {
  const worker =
    context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
  const profile = () =>
    worker.evaluate(async () => {
      const key = "channel-connector-profile";
      return (await chrome.storage.local.get([key]))[key] as { state: string; connectionId: string | null } | undefined;
    });
  const holdsAccess = () =>
    worker.evaluate(async () =>
      /cc_(?:at|rt)_/.test(JSON.stringify([await chrome.storage.local.get(null), await chrome.storage.session.get(null)])),
    );
  const wake = () => worker.evaluate(() => chrome.alarms.create("connector-work", { when: Date.now() }));
  const call = (method: string, path: string, body?: object) =>
    page.evaluate(
      async ([method, path, body]) => {
        const answer = await fetch(path, { method, body, headers: body ? { "Content-Type": "application/json" } : {} });
        return { status: answer.status, body: (await answer.json().catch(() => null)) as Body | null };
      },
      [method, path, body && JSON.stringify(body)] as const,
    );

  await signIn(page);
  const list = await call("GET", "/api/channels/connections");
  const inUse = list.body?.items?.filter((row) => row.providerKey === "tcgplayer" && row.status !== "disconnected");
  must(list.status === 200 && !list.body?.nextCursor && inUse?.length === 0, "the seller has no TCGplayer connection in use");
  const places = await call("GET", "/api/inventory/storage-locations");
  const place = places.body?.items?.find((item) => item.is_archived === false)?.storage_location_id;
  const made = await call("POST", "/api/channels/connections", { providerKey: "tcgplayer" });
  connectionId = made.body?.connectionId;
  must(connectionId, "a new connection", { status: made.status });
  console.log(`connection ${connectionId}`);
  const api = `/api/channels/connections/${connectionId}`;
  const connectionPage = `${platform}/account/channels/${connectionId}`;
  const active = await call("POST", `${api}/activate`, { storageLocationIds: [place] });
  must(active.body?.status === "active", "it is active", { status: active.status });

  await page.goto(connectionPage);
  await page.getByRole("button", { name: "Pair this browser's extension" }).click({ timeout: 15_000 });
  const paired = await until(async () => ((await profile())?.state === "paired-idle" ? profile() : undefined), 45_000);
  must(paired?.connectionId === connectionId && (await holdsAccess()), "the page paired the extension with it");

  const claims = () => exchanges.filter((row) => row.path.endsWith("/claim"));
  const reported = () => exchanges.find((row) => row.path.endsWith("/report") && row.status === 200);
  for (let n = 0; n < 6 && !reported(); n++) {
    await wake();
    await until(reported);
  }
  must(
    claims().some((row) => row.status === 200 && row.work?.includes("tcgplayer-live-export")) &&
      exchanges.some((row) => row.path.endsWith("/ingest") && row.status === 202) &&
      reported()?.outcomes?.includes("live-export-complete"),
    "it took the export job, sent the file and reported it",
    { exchanges },
  );

  const paused = await call("POST", `${api}/pause`);
  must(paused.body?.status === "paused", "the seller paused the connection", { status: paused.status });
  const beforePause = claims().length;
  await wake();
  const idle = await until(() => claims()[beforePause]);
  must(idle?.status === 200 && !idle.work?.length, "a paused connection gives no work", { idle });

  await page.goto(connectionPage);
  const pairing = async () => (await call("GET", `${api}/connector-pairing`)).body?.state;
  await page.getByText("Move to another browser", { exact: true }).click({ timeout: 15_000 });
  const unpair = page.getByRole("button", { name: "Unpair", exact: true });
  // The first press asks, the second answers.
  for (let n = 0; n < 3 && (await pairing()) !== "unpaired"; n++) {
    await unpair
      .last()
      .click({ timeout: 5_000 })
      .catch(() => undefined);
    await until(async () => (await pairing()) === "unpaired", 3_000);
  }
  must((await pairing()) === "unpaired", "the seller unpaired the extension");
  const beforeEnd = claims().length;
  await wake();
  const refused = await until(() => claims()[beforeEnd]);
  const revoked = await until(async () => (await profile())?.state === "revoked");
  must(refused?.status === 401 && revoked && !(await holdsAccess()), "it was refused and dropped its access", {
    claim: refused?.status,
    badge: await worker.evaluate(() => chrome.action.getBadgeText({})),
  });
  const settled = exchanges.length;
  await wake();
  await new Promise((done) => setTimeout(done, 8_000));
  must(exchanges.length === settled, "it asks for nothing more");
  must(provider.length === 1 && !stopped.some((url) => url.includes("tcgplayer")), "one export, nothing else of TCGplayer's", {
    stopped,
  });
}

async function main() {
  const clientId = values["client-id"];
  if (!bearer || !/^cc_client_[A-Za-z0-9_-]+$/.test(clientId ?? ""))
    throw new Error(`needs ${bearerName} and --client-id, staging's registered extension client`);
  const dist = mkdtempSync(join(tmpdir(), "connector-pass-dist-"));
  const userData = mkdtempSync(join(tmpdir(), "connector-pass-profile-"));
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  try {
    process.env.VITE_CONNECTOR_CLIENT_ID = clientId;
    await build({
      root: extension,
      configFile: join(extension, "vite.config.ts"),
      configLoader: "runner",
      mode: "connector-staging",
      build: { outDir: dist, emptyOutDir: true },
      logLevel: "warn",
    });
    context = await chromium.launchPersistentContext(userData, {
      channel: "chromium",
      headless: !values.headed,
      env: Object.fromEntries(
        Object.entries(process.env).flatMap(([name, value]) =>
          value !== undefined && browserVariables.test(name) ? [[name, value]] : [],
        ),
      ),
      args: [
        `--disable-extensions-except=${dist}`,
        `--load-extension=${dist}`,
        `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${new URL(platform).hostname}`,
      ],
    });
    const exchanges: Exchange[] = [];
    const provider: string[] = [];
    const stopped: string[] = [];
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === platform) return route.continue();
      if (url.origin === callbackOrigin) return route.fulfill({ contentType: "text/html", body: "<title>Paired</title>" });
      if (url.href === liveExport && request.method() === "GET" && request.serviceWorker()) {
        provider.push(url.pathname);
        return route.fulfill({ headers: { "content-type": "text/csv; charset=utf-8" }, body: exportFile });
      }
      stopped.push(url.origin + url.pathname);
      return route.abort();
    });
    context.on("response", async (response) => {
      const request = response.request();
      const path = new URL(request.url()).pathname;
      if (!path.startsWith("/channel-connector/oauth/connections/")) return;
      const sent = JSON.parse(request.postData() ?? "{}") as Sent;
      // Asking for a turn at one of TCGplayer's services goes to the same address and is no claim of work.
      if (sent.providerWindow) return;
      const row: Exchange = { path: clean(path), status: response.status() };
      if (path.endsWith("/report")) row.outcomes = sent.outcomes?.map((entry) => entry.outcome?.kind ?? "none");
      if (path.endsWith("/claim") && response.ok()) {
        const got = (await response.json().catch(() => undefined)) as Claimed | undefined;
        row.work = got?.reservation?.operations.map((operation) => operation.operationKind) ?? null;
      }
      exchanges.push(row);
    });
    page = context.pages()[0] ?? (await context.newPage());
    await pass(context, page, exchanges, provider, stopped);
    say("PASSED");
  } finally {
    // The connection is this run's own, so it ends however the run ends.
    if (page && connectionId) {
      await page.goto(`${platform}/account/channels`).catch(() => null);
      const ended = await page
        .evaluate(async (id) => (await fetch(`/api/channels/connections/${id}/disconnect`, { method: "POST" })).status, connectionId)
        .catch(() => null);
      say(ended === 200 ? "ok: disconnected" : "FAILED: this run's connection is still connected", { status: ended });
      if (ended !== 200) process.exitCode = 1;
    }
    await context?.close().catch(() => undefined);
    for (const folder of [dist, userData]) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

main().catch((error: unknown) => {
  console.error(clean(`NOT PASSED: ${String(error instanceof Error ? error.message : error).split("\n")[0]}`));
  process.exitCode = 1;
});