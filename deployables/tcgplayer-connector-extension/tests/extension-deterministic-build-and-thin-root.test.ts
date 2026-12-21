import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { connectorManifestInput, connectorViteConfig } from "../vite.config";

const root = resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");

function assertThinRoot(worker: string) {
  const entry = read("src/background.ts");
  expect(entry).toContain("composeConnectorBackground({ executors: connectorExecutors })");
  expect(entry.match(/background\.boot\(\)/g)).toHaveLength(1);
  expect(worker).toContain("createConnectorBackground({");
  expect(worker).not.toMatch(/\bchrome\.|\b(?:if|switch|for|while)\s*\(|\bclass\s|\.then\(/);
  expect(worker).toContain("sweep: retentionStore,");
  expect(worker).toContain("createConnectorRetentionStore({");
  expect(worker).toContain("const session = chromeSession();");
  expect(worker).toContain("const alarms = chromeAlarms();");
  expect(worker).toContain("const database = chromeIndexedDB();");
  expect(worker).toContain("coordinate: coordinator.coordinate,");
  expect(worker.replace(/\s+/g, " ")).toContain(
    'createConnectorOperationCoordinator({ ...database, executors, platformOrigin, storeStandIn: connectorHostRegistry.find(({ origin }) => origin.startsWith("http://127.0.0.1:"))?.origin, request, clock, keepAlive, historyAccess: orders.access, skuAccess: skuReads.access, marketEvidenceAccess: readAccess.access, buyerMessagesAccess: messaging.access, scheduler, })',
  );
  expect(worker.split('origin.startsWith("http://127.0.0.1:")')).toHaveLength(3);
  expect(worker).toContain('const orders = optionalHosts(connectorHostRegistry, "order-history", 2);');
  expect(worker).toContain('const skuReads = optionalHosts(connectorHostRegistry, "sku-resolution", 1);');
  expect(worker).toContain(
    'const readAccess = optionalHosts(connectorHostRegistry, ["order-history", "sku-resolution", "market-evidence"], 4);',
  );
  expect(worker).toContain("action: chromeAction(readAccess, messaging, grant),");
  // One keepalive per worker, shared by staged imports and the platform profile's operator polls.
  expect(worker).toContain("const keepAlive = chromeKeepAlive();");
  for (const adapter of ["Storage", "Identity"]) expect(worker).toContain(`: chrome${adapter}(),`);
  // The one external-message listener: the connector takes the pairing request, the build the rest.
  expect(worker).toContain("runtime: chromeRuntime(unclaimedExternal),");
  expect(worker.match(/\bawait\b/g)).toBeNull();
}

describe("extension-deterministic-build-and-thin-root", () => {
  it("keeps one composition-only entry, eight adapters, and no superseded probe sources", () => {
    const worker = read("src/compose.ts");
    assertThinRoot(worker);
    expect(readdirSync(resolve(root, "src/adapters")).sort()).toEqual([
      "chrome-action.ts",
      "chrome-alarms.ts",
      "chrome-identity.ts",
      "chrome-indexeddb.ts",
      "chrome-listener.ts",
      "chrome-runtime.ts",
      "chrome-session.ts",
      "chrome-storage.ts",
      "connector-transport.ts",
    ]);
    for (const name of [
      "manifest",
      "manifest-contract",
      "popup",
      "popup-sandboxed",
      "probe-canary",
      "probe-records",
      "authority-candidate",
    ])
      expect(existsSync(resolve(root, `src/${name}.ts`)), name).toBe(false);
    expect(worker).not.toMatch(/(?:setPopup|query|code_verifier|access_token|refresh_token)/);
  });

  it("kills omitted-adapter, pre-custody sweep and install-reset root mutants", () => {
    const worker = read("src/compose.ts");
    assertThinRoot(worker);
    for (const mutant of [
      worker.replace("const session = chromeSession();", ""),
      worker.replace('origin.startsWith("http://127.0.0.1:")', "true"),
      worker.replace("historyAccess: orders.access,", ""),
      worker.replace("clock,\n    keepAlive,", "clock,"),
      worker.replace("chromeRuntime(unclaimedExternal)", "chromeRuntime()"),
      `await sweep.run({ reason: 'boot' });\n${worker}`,
      `${worker}\nchrome.runtime.onInstalled.addListener(() => chrome.storage.local.clear());`,
    ])
      expect(() => assertThinRoot(mutant)).toThrow();
  });

  it("refuses HTML, chunks, imports and remote-code mutants in the actual build plugin", () => {
    const plugin = (
      connectorViteConfig().plugins as { name: string; generateBundle: (...args: unknown[]) => void }[]
    )[0]!;
    const emitted: unknown[] = [];
    const run = (bundle: object) =>
      plugin.generateBundle.call({ emitFile: (asset: unknown) => emitted.push(asset) }, {}, bundle);
    const worker = { type: "chunk", code: "const safe = true;", imports: [], dynamicImports: [], modules: {} };
    run({ "background.js": worker });
    expect(emitted).toMatchObject([
      {
        fileName: "order-access.html",
        source: expect.stringContaining(
          `href="${connectorManifestInput().platformOrigin}/account/channels">Go to Chase Sets</a>`,
        ),
      },
      { fileName: "order-access.js" },
      { fileName: "manifest.json" },
    ]);
    for (const mutant of [
      { "background.js": worker, "popup.html": { type: "asset", source: "" } },
      { "background.js": worker, "chunk.js": worker },
      { "background.js": { ...worker, imports: ["node:crypto"] } },
      { "background.js": { ...worker, dynamicImports: ["https://example.com/code.js"] } },
      { "background.js": { ...worker, code: "importScripts('https://example.com/code.js')" } },
      { "background.js": { ...worker, code: "chrome.action.setPopup({})" } },
    ])
      expect(() => run(mutant)).toThrow("connector-entry-graph-refused");
    // One access page asks once for every optional TCGplayer origin.
    const page = emitted.find((asset) => (asset as { fileName: string }).fileName === "order-access.js") as {
      source: string;
    };
    expect(page.source.split("\n", 1)[0]).toBe(
      'const orderOrigins=["https://sp-api.tcgplayer.com/*","https://order-management-api.tcgplayer.com/*","https://messages-api.tcgplayer.com/*","https://mp-search-api.tcgplayer.com/*","https://mpapi.tcgplayer.com/*"];',
    );
  });
});
