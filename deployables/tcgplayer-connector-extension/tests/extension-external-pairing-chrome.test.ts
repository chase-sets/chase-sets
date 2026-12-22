import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { TCGPLAYER_CONNECTOR_EXTENSION_ID } from "@chase-sets/channels";
import { chromeFixture } from "./chrome-test-support";
import { startLoopback } from "../__tests__/harness/loopback";
import { connectorHostRegistry, platformOrigin } from "../__tests__/harness/origins";
import { createSyntheticPairingCode, synthetic } from "../e2e/loopback-platform";
import { chromeExternalMessages } from "../src/adapters/chrome-runtime";

const request = { type: "pair-pending-request", connectionId: "connection_synthetic" };
/** The connection's own page, as Chrome reports the top-level document of a tab. */
const page = {
  origin: platformOrigin,
  url: `${platformOrigin}/account/channels/connection_synthetic`,
  frameId: 0,
  tab: { id: 7 },
  documentLifecycle: "active",
};

const network = globalThis.fetch;
let server: Awaited<ReturnType<typeof startLoopback>> | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.doUnmock("../src/host-registry");
});

/** The seller build's composition over every real adapter, against the loopback platform. */
async function compose() {
  server = await startLoopback();
  vi.resetModules();
  vi.doMock("../src/host-registry", () => ({ connectorHostRegistry }));
  const fixture = chromeFixture();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("chrome", fixture.chrome);
  fixture.request.mockImplementation(network);
  vi.stubGlobal("fetch", fixture.request);
  vi.stubEnv("VITE_PLATFORM_API_URL", platformOrigin);
  vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", synthetic.clientId);
  const authorized: string[] = [];
  fixture.chrome.identity.launchWebAuthFlow.mockImplementation(async ({ url }) => {
    authorized.push(url);
    const reply = await network(url, {
      redirect: "manual",
      headers: { Cookie: `${synthetic.cookieName}=${synthetic.cookieValue}` },
    });
    return reply.headers.get("location")!;
  });
  const { composeConnectorBackground } = await import("../src/compose");
  const product = composeConnectorBackground({ executors: () => [] });
  await product.background.boot();
  return { fixture, product, authorized };
}

describe("extension-external-pairing-chrome", () => {
  it("pairs from the connection page's one message and answers only the outcome", async () => {
    const { fixture, product, authorized } = await compose();
    expect(fixture.chrome.runtime.onMessageExternal.listeners).toHaveLength(1);
    await createSyntheticPairingCode(platformOrigin);
    const reply = await fixture.external(request, page);
    expect(reply).toEqual({ outcome: "paired" });
    expect(await product.background.status()).toMatchObject({
      state: "paired-idle",
      connectionId: "connection_synthetic",
    });
    expect(authorized).toHaveLength(1);
    const said = JSON.stringify(reply);
    const query = new URL(authorized[0]!).searchParams;
    for (const secret of [
      synthetic.access,
      synthetic.refresh,
      synthetic.code,
      synthetic.cookieValue,
      query.get("state")!,
      query.get("code_challenge")!,
    ])
      expect(said).not.toContain(secret);
    // Asked again while paired, it starts nothing and says the same.
    expect(await fixture.external(request, page)).toEqual({ outcome: "paired" });
    expect(authorized).toHaveLength(1);
  });

  it.each([
    [
      "another origin",
      { origin: "https://evil.example", url: "https://evil.example/account/channels/connection_synthetic" },
    ],
    ["a frame inside the page", { frameId: 3 }],
    ["a document outside a tab", { tab: undefined }],
    ["a prerendered page", { documentLifecycle: "prerender" }],
    ["another extension", { id: "ghemdloifdkoadnapmigabiekchlholm" }],
    ["another page on the platform", { url: `${platformOrigin}/account/channels` }],
  ])("refuses %s and starts nothing", async (_name, change) => {
    const { fixture, product, authorized } = await compose();
    await createSyntheticPairingCode(platformOrigin);
    expect(await fixture.external(request, { ...page, ...change })).toEqual({ outcome: "refused" });
    expect(authorized).toHaveLength(0);
    expect((await product.background.status()).state).toBe("unpaired");
  });

  it("gives no answer to any other external message, and none of the reserved commands run", async () => {
    const { fixture, product, authorized } = await compose();
    for (const message of [
      { type: "start-pairing" },
      { type: "unpair" },
      { type: "connector-status" },
      { action: "pair-handoff", grant: "synthetic" },
      "pair-pending-request",
      null,
    ])
      expect(await fixture.external(message, page)).toBeUndefined();
    expect(authorized).toHaveLength(0);
    expect((await product.background.status()).state).toBe("unpaired");
  });

  it("tells the page when Chase Sets is not expecting this browser, without a token request", async () => {
    const { fixture, product } = await compose();
    fixture.chrome.identity.launchWebAuthFlow.mockImplementation(async ({ url }) => {
      const state = new URL(url).searchParams.get("state")!;
      const query = new URLSearchParams({ error: "access_denied", state, error_description: "pairing_code_missing" });
      return `https://ebnhngdhefamkdjajldafonajgkadfhh.chromiumapp.org/ucp/oauth/callback?${query}`;
    });
    expect(await fixture.external(request, page)).toEqual({ outcome: "failed", reason: "pairing-code-missing" });
    expect((await product.background.status()).state).toBe("unpaired");
    expect(fixture.request.mock.calls.filter(([input]) => String(new Request(input).url).includes("/token"))).toEqual(
      [],
    );
  });
});

describe("chromeExternalMessages", () => {
  const sender = { origin: "https://admin.example", url: "https://admin.example/x", frameId: 0, tab: { id: 1 } };

  it("hands a message the connector does not take to the other receiver, with Chrome's own sender", () => {
    const listener = vi.fn(() => null);
    const unclaimed = vi.fn(() => true);
    const respond = vi.fn();
    const receive = chromeExternalMessages(listener, unclaimed);
    expect(receive({ action: "pair-handoff" }, sender as never, respond)).toBe(true);
    expect(listener).toHaveBeenCalledExactlyOnceWith(
      { action: "pair-handoff" },
      { origin: "https://admin.example", url: "https://admin.example/x", frameId: 0, hasTab: true },
    );
    expect(unclaimed).toHaveBeenCalledExactlyOnceWith({ action: "pair-handoff" }, sender, respond);
    expect(respond).not.toHaveBeenCalled();
    // With no other receiver the channel closes unanswered.
    expect(chromeExternalMessages(listener)({ action: "pair-handoff" }, sender as never, respond)).toBe(false);
    expect(respond).not.toHaveBeenCalled();
  });

  it("answers a message the connector takes itself, and a failed answer as a refusal without its text", async () => {
    const unclaimed = vi.fn(() => true);
    const respond = vi.fn();
    const taken = chromeExternalMessages(() => Promise.resolve({ outcome: "paired" }), unclaimed);
    expect(taken(request, sender as never, respond)).toBe(true);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledExactlyOnceWith({ outcome: "paired" }));
    expect(unclaimed).not.toHaveBeenCalled();
    const failing = vi.fn();
    const failed = chromeExternalMessages(() => Promise.reject(new Error("cc_at_secret")));
    expect(failed(request, sender as never, failing)).toBe(true);
    await vi.waitFor(() => expect(failing).toHaveBeenCalledExactlyOnceWith({ outcome: "refused" }));
  });

  it("the platform profile routes every other external message through the admin-only handoff", () => {
    const source = readFileSync(resolve(import.meta.dirname, "../src/platform-background.ts"), "utf8");
    expect(source).not.toContain("onMessageExternal");
    expect(source).toMatch(
      /unclaimedExternal: \(message, sender, respond\) => \{\s+if \(sender\.origin && !platformAdminOrigins\.has\(sender\.origin\)\) \{\s+respond\(\{ outcome: "refused" \}\);/,
    );
    const runtime = readFileSync(resolve(import.meta.dirname, "../src/adapters/chrome-runtime.ts"), "utf8");
    expect(runtime.match(/onMessageExternal\.addListener/g)).toHaveLength(1);
  });
});

describe("the connection page and the extension name the same request and extensions", () => {
  const read = (path: string) => readFileSync(resolve(import.meta.dirname, "../../..", path), "utf8");
  const handler = read("deployables/corten-pilot/marketplace/src/channels.rs");
  const script = read("deployables/corten-pilot/marketplace/src/views/channels_page.js");

  it("gives the page's script the seller build's id then the platform build's, and no other", () => {
    const ids = /pub const CONNECTOR_EXTENSION_IDS: &str = "([^"]*)";/.exec(handler)?.[1];
    const operator = /const operatorExtensionId = "([a-p]{32})";/.exec(
      read("deployables/tcgplayer-connector-extension/src/platform-background.ts"),
    )?.[1];
    expect(operator).toBeDefined();
    expect(ids).toBe(`${TCGPLAYER_CONNECTOR_EXTENSION_ID} ${operator}`);
    // The script is handed the ids; it names no extension itself.
    expect(script).not.toMatch(/[a-p]{32}/);
  });

  it("sends the one message type the extension takes", () => {
    const taken = /export const externalPairingMessageType = "([^"]+)";/.exec(
      read("bounded-contexts/channels/features/connector-client/domain/connector-external-pairing.ts"),
    )?.[1];
    expect(taken).toBe(request.type);
    expect(/const PAIR_REQUEST = "([^"]+)";/.exec(script)?.[1]).toBe(taken);
    expect(script).toContain("{ type: PAIR_REQUEST, connectionId: connection }");
    expect(script.match(/sendMessage\(/g)).toHaveLength(1);
  });

  it("reads the two answers the page words differently by the names the extension gives them", () => {
    const pairing = read("bounded-contexts/channels/features/connector-client/domain/connector-external-pairing.ts");
    expect(pairing).toContain('return status.workRefused === true ? notStarted : { outcome: "paired" };');
    expect(pairing).toContain('const pairedElsewhere = { outcome: "paired-elsewhere" } as const;');
    expect(script).toContain('if (outcome === "paired") return "paired";');
    expect(script).toContain('return outcome === "paired-elsewhere" ? "elsewhere" : "unfinished";');
  });
});
