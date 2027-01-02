import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import type { composeConnectorBackground } from "../src/compose";
import { chromeFixture } from "./chrome-test-support";
import { startLoopback } from "../__tests__/harness/loopback";
import { syntheticClaim, syntheticUnsupportedClaim } from "../__tests__/harness/claim";
import { syntheticExecutor } from "../__tests__/harness/executors.harness";
import { connectorHostRegistry, platformOrigin } from "../__tests__/harness/origins";
import { createSyntheticPairingCode, synthetic } from "../e2e/loopback-platform";

type ConnectorExecutor = ReturnType<Parameters<typeof composeConnectorBackground>[0]["executors"]>[number];
type OperationUnit = Parameters<ConnectorExecutor["dispatchOnce"]>[0];
const composeWithoutCoordinatorPort = "../src/compose?coordinator-port-removed";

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

async function compose(
  executors: readonly ConnectorExecutor[] | Parameters<typeof composeConnectorBackground>[0]["executors"],
  load: () => Promise<typeof import("../src/compose")> = () => import("../src/compose"),
) {
  vi.resetModules();
  vi.doMock("../src/host-registry", () => ({ connectorHostRegistry }));
  const fixture = chromeFixture();
  const indexedDB = new IDBFactory();
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("chrome", fixture.chrome);
  fixture.request.mockImplementation(network);
  vi.stubGlobal("fetch", fixture.request);
  vi.stubEnv("VITE_PLATFORM_API_URL", platformOrigin);
  vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", synthetic.clientId);
  fixture.chrome.identity.launchWebAuthFlow.mockImplementation(async ({ url }) => {
    const reply = await network(url, {
      redirect: "manual",
      headers: { Cookie: `${synthetic.cookieName}=${synthetic.cookieValue}` },
    });
    return reply.headers.get("location")!;
  });
  const { composeConnectorBackground } = await load();
  const product = composeConnectorBackground({
    executors: typeof executors === "function" ? executors : () => executors,
  });
  await product.background.boot();
  await createSyntheticPairingCode(platformOrigin);
  await fixture.click();
  expect((await product.background.status()).state).toBe("paired-idle");
  return { fixture, indexedDB, product };
}

async function reservations(indexedDB: IDBFactory): Promise<OperationUnit["reservation"][]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("connector-raw-exports");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction("reservations").objectStore("reservations").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

describe("connector-coordinator-loopback-production-path", () => {
  it("expires acknowledgements after a full day of trusted platform time", async () => {
    server = await startLoopback();
    const f = await compose([syntheticExecutor("operation")]);
    server.claims.push(syntheticClaim());
    await f.fixture.alarm("connector-work");
    const [ack] = await reservations(f.indexedDB);
    expect(ack.phase).toBe("acked");
    expect(ack.serverAckedAt).toBeDefined();
    const acknowledged = Date.parse(ack.serverAckedAt!);
    vi.spyOn(Date, "now").mockReturnValue(acknowledged + 86_400_001);
    server.setServerTime(acknowledged + 86_399_999);
    await f.fixture.alarm("connector-work");
    expect(await reservations(f.indexedDB)).toEqual([ack]);
    server.setServerTime(acknowledged + 86_400_001);
    await f.fixture.alarm("connector-work");
    expect(await reservations(f.indexedDB)).toEqual([]);
    expect(server.portalCalls).toHaveLength(1);
  });
  it.each([1_800_001, 86_400_001])(
    "renews the loopback grant after a %i ms clock jump before the next claim",
    async (jump) => {
      server = await startLoopback();
      const f = await compose([]);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + jump);
      await f.fixture.alarm("connector-work");
      expect(server.platform.observation()).toMatchObject({ authorizeCount: 1, tokenCount: 2, tokenClosed: true });
      expect(server.claimCount()).toBe(1);
      expect((await f.product.background.status()).state).toBe("paired-idle");
      const replay = await network(`${platformOrigin}/channel-connector/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: synthetic.clientId,
          refresh_token: synthetic.refresh,
        }),
      });
      expect(replay.status).toBe(400);
      await f.fixture.alarm("connector-work");
      expect(server.claimCount()).toBe(2);
    },
  );
  it.each(["operation", "reservation"] as const)(
    "pairs then alarm/claim/%s portal/report/ack through production compose",
    async (unit) => {
      server = await startLoopback();
      const f = await compose([syntheticExecutor(unit)]);
      server.claims.push(syntheticClaim());
      await f.fixture.alarm("connector-work");
      expect(server.portalCalls).toHaveLength(1);
      expect(server.report().outcomes[0]?.outcome.kind).toBe("applied");
      expect((await reservations(f.indexedDB))[0]?.phase).toBe("acked");
      await f.fixture.alarm("connector-work");
      expect(server.portalCalls).toHaveLength(1);
      expect(server.platform.observation()).toMatchObject({
        authorizeCount: 1,
        tokenCount: 1,
        tokenClosed: true,
        queryClosed: true,
      });
    },
  );
  it("product executor registry takes listing work for the staged import and holds it, sending nothing, when no Staged basis is served", async () => {
    server = await startLoopback();
    // Loaded with the composition, after its module reset, so both share one module graph as one bundle does.
    let registry: typeof import("../src/executors") | undefined;
    const f = await compose(
      (ports) => registry!.connectorExecutors(ports),
      async () => {
        registry = await import("../src/executors");
        return import("../src/compose");
      },
    );
    server.claims.push(syntheticClaim());
    await f.fixture.alarm("connector-work");
    // Listing work is the staged import's now, so the connector advertises it and is not paused by it.
    expect(server.claimBodies).toContainEqual({
      capabilities: ["tcgplayer-live-export", "publish", "update", "delist"],
    });
    expect((await f.product.background.status()).state).toBe("paired-idle");
    // This platform serves no Staged basis: the batch is held before any provider request.
    expect(server.portalCalls).toHaveLength(0);
    expect(server.report().outcomes[0]?.outcome).toMatchObject({
      kind: "abandoned",
      reason: expect.stringMatching(/^staged-/),
    });
    // Nothing left the loopback platform: the qualified hosts are not in this registry, so the transport refuses them.
    for (const [input] of f.fixture.request.mock.calls)
      expect(new URL(input instanceof Request ? input.url : String(input)).origin).toBe(platformOrigin);
  });
  it("product executor registry abandons and pauses work that no shipped executor selects", async () => {
    server = await startLoopback();
    let registry: typeof import("../src/executors") | undefined;
    const f = await compose(
      (ports) => registry!.connectorExecutors(ports),
      async () => {
        registry = await import("../src/executors");
        return import("../src/compose");
      },
    );
    // The pairing drills serve this reservation to the shipped dist and expect this pause.
    server.claims.push(syntheticUnsupportedClaim());
    await f.fixture.alarm("connector-work");
    expect(server.portalCalls).toHaveLength(0);
    expect(server.report().outcomes.map(({ outcome }) => outcome)).toEqual([
      { kind: "abandoned", reason: "claimant-cancelled" },
      { kind: "not-attempted", reason: "not-ready" },
    ]);
    expect(await f.product.background.status()).toMatchObject({
      state: "paused",
      pauseReason: "unsupported-operation",
    });
    for (const [input] of f.fixture.request.mock.calls)
      expect(new URL(input instanceof Request ? input.url : String(input)).origin).toBe(platformOrigin);
  });
  it("removed coordinator port has zero claims and kills the path witness", async () => {
    server = await startLoopback();
    const f = await compose(
      [syntheticExecutor("operation")],
      () => import(/* @vite-ignore */ composeWithoutCoordinatorPort),
    );
    server.claims.push(syntheticClaim());
    await f.fixture.alarm("connector-work");
    expect(server.claimCount()).toBe(0);
    expect(() => expect(server!.portalCalls).toHaveLength(1)).toThrow();
  });
});
