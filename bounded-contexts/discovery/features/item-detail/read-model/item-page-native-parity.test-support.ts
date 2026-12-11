import { spawn } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

export type NativeItemPage = Readonly<{ status: number; body: Record<string, unknown> }>;
type Login = Readonly<{ port: number; database: string; role: string; password: string }>;
type Probe = (input: Readonly<{ login: Login; references: readonly string[] }>) => Promise<NativeItemPage[]>;

export const itemPageReadViews = [
  "discovery_item_page_reader_pages",
  "discovery_item_page_reader_aliases",
  "discovery_item_page_reader_listings",
  "discovery_item_page_reader_offers",
  "discovery_item_page_reader_content_lines",
] as const;

export const itemPageBaseTables = [
  "discovery_item_detail_pages",
  "discovery_slug_redirects",
  "discovery_item_detail_product_contents",
  "discovery_market_listings",
  "discovery_market_accounts",
  "discovery_offer_demand_matches",
  "discovery_buyer_offer_standing",
] as const;

export function itemPageFixtureCaPath(directory: string) {
  return join(directory, "digitalocean-managed-postgres-ca.pem");
}

/** Construct the disposable URI from the generated names; Rust owns parsing and verifying it. */
export function disposableItemPageLogin(directory: string, { port, database, role, password }: Login) {
  if (
    !isAbsolute(directory) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !password ||
    !/^item_page_reader_[0-9a-f]{32}$/.test(role) ||
    !/^item_detail_market_discovery_[0-9a-f]{8}$/.test(database)
  ) {
    throw new Error("Expected a disposable native item-page target.");
  }
  const url = new URL(`postgresql://localhost:${port}/${database}`);
  url.username = role;
  url.password = password;
  url.search = new URLSearchParams({
    sslmode: "verify-full",
    uselibpqcompat: "true",
    sslrootcert: itemPageFixtureCaPath(directory),
  }).toString();
  return url;
}

function nativePages(message: unknown, count: number): NativeItemPage[] {
  if (!message || typeof message !== "object" || Object.keys(message).length !== 1) {
    throw new Error("Native item-page fixture failed.");
  }
  if ("Err" in message) {
    if (message.Err === "verified login refused") throw new Error("verified login refused");
    throw new Error("Native item-page fixture failed.");
  }
  if (!("Ok" in message) || !Array.isArray(message.Ok) || message.Ok.length !== count) {
    throw new Error("Native item-page fixture failed.");
  }
  return message.Ok.map((page: unknown) => {
    if (
      !page ||
      typeof page !== "object" ||
      Object.keys(page).length !== 2 ||
      !("status" in page) ||
      (page.status !== 200 && page.status !== 404) ||
      !("body" in page) ||
      !page.body ||
      typeof page.body !== "object" ||
      Array.isArray(page.body)
    ) {
      throw new Error("Invalid native item-page fixture page.");
    }
    return { status: page.status, body: page.body as Record<string, unknown> };
  });
}

/**
 * Run the native reader in one Rust process with no inherited credentials.
 * Each request opens fresh verified sessions; libpq-style environment points
 * at a sentinel so any fallback to ambient connection settings is observable.
 */
export async function withNativeItemPageProbe(
  executable: string,
  directory: string,
  sentinelPort: number,
  exercise: (probe: Probe) => Promise<void>,
) {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute native item-page executable.");
  const child = spawn(executable, [], {
    env: {
      RUNNER_TEMP: directory,
      GITHUB_ACTIONS: "true",
      SystemRoot: process.env.SystemRoot,
      PGHOST: "127.0.0.1",
      PGHOSTADDR: "127.0.0.1",
      PGPORT: String(sentinelPort),
    },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 90_000,
    windowsHide: true,
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(null));
  });
  child.stdin.on("error", () => {
    /* Refused by the missing-response or exit check. */
  });
  let received = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > 8 * 1024 * 1024) child.kill();
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  try {
    await exercise(async ({ login, references }) => {
      const input = {
        database_url: disposableItemPageLogin(directory, login).href,
        reader_role: login.role,
        database: login.database,
        references,
      };
      child.stdin.write(JSON.stringify(input) + "\n");
      const reply = await replies.next();
      if (reply.done) throw new Error("Native item-page fixture closed without a response.");
      let message: unknown;
      try {
        message = JSON.parse(reply.value);
      } catch {
        throw new Error("Invalid native item-page fixture response.");
      }
      return nativePages(message, references.length);
    });
    child.stdin.end();
    if (!(await replies.next()).done || (await closed) !== 0) {
      throw new Error("Unexpected native item-page fixture exit.");
    }
  } finally {
    lines.close();
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}
