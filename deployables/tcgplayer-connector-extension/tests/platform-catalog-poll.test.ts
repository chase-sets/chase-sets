import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { chromeFixture } from "./chrome-test-support";
import { lastFailureText } from "../src/last-failure";
import { sellerView } from "../src/platform-popup-view";

const adminOrigin = "https://admin.staging.chasesets.com";
const operatorPath = "/api/public/catalog/operator-session";
const platformExtensionId = "ghemdloifdkoadnapmigabiekchlholm";
const recordKey = "catalog.operator-session.staging";
const grant = `${"g".repeat(42)}A`;
const setNames = {
  errors: [],
  results: [
    {
      setNameId: 1,
      categoryId: 71,
      name: "Synthetic Chapter",
      cleanSetName: "Synthetic Chapter",
      urlName: "synthetic-chapter",
      abbreviation: null,
      releaseDate: "2024-02-29T23:59:59",
      isSupplemental: false,
      active: true,
    },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The platform build's own entry, holding a staging catalog grant and no seller pairing. */
async function loadPlatform(answer: (request: Request) => Response) {
  vi.resetModules();
  const fixture = chromeFixture({
    [recordKey]: {
      schemaVersion: 1,
      environment: "staging",
      grant,
      lastRevision: 0,
      profileRevision: 1,
      state: "idle",
      nextAttemptAt: 0,
      dirty: false,
      staleRetries: 0,
      lastPushedAt: null,
      lastOutcome: null,
    },
  });
  const sent: { url: string; authorization: string | null; body: string }[] = [];
  fixture.chrome.runtime.id = platformExtensionId;
  vi.stubGlobal("chrome", {
    ...fixture.chrome,
    runtime: { ...fixture.chrome.runtime, getPlatformInfo: async () => ({}) },
  });
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    sent.push({
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: await request.clone().text(),
    });
    return answer(request);
  });
  vi.stubEnv("VITE_PLATFORM_API_URL", "https://marketplace.staging.chasesets.com");
  vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", "cc_client_synthetic");
  const { background } = await import("../src/platform-background");
  // The seller connector shares this worker and answers alarms only once its boot has restricted storage.
  await vi.waitFor(() => expect(fixture.calls).toContain("local:trusted"));
  const poll = () =>
    Promise.all(
      fixture.chrome.alarms.onAlarm.listeners.map((listener) => listener({ name: "catalog-observation-poll" })),
    );
  /** What the popup gets when it asks for the seller connection. */
  const askStatus = () =>
    new Promise<unknown>((resolve) => {
      const popup = `chrome-extension://${platformExtensionId}`;
      for (const [listener] of fixture.chrome.runtime.onMessage.addListener.mock.calls)
        listener(
          { type: "connector-status" },
          { id: platformExtensionId, url: `${popup}/popup.html`, origin: popup },
          resolve,
        );
    });
  return { sent, poll, background, askStatus };
}

/** The throttle's stored state, shared by catalog and seller reads. */
async function throttleState(): Promise<unknown> {
  const [stored] = await indexedDB.databases();
  const settled = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const db = await settled(indexedDB.open(stored!.name!));
  try {
    return await settled(db.transaction("scheduler-state").objectStore("scheduler-state").get("platform"));
  } finally {
    db.close();
  }
}

describe("platform-catalog-poll", () => {
  it("tells the popup in words what the seller connection could not finish last", async () => {
    const { background, askStatus } = await loadPlatform(() => Response.json({}));
    const lastFailure = { kind: "read-failed", at: "2026-10-07T12:00:00.000Z" } as const;
    const status = { ...(await background.status()), state: "paired-idle" } as const;
    const read = vi.spyOn(background, "status").mockResolvedValue({ ...status, lastFailure });
    const words = lastFailureText(lastFailure);
    expect(words).toContain("TCGplayer didn't answer");
    expect(sellerView(await askStatus())).toEqual({ state: "Paired", detail: words, canPair: false });
    read.mockResolvedValue(status);
    expect(sellerView(await askStatus())).toEqual({ state: "Paired", detail: null, canPair: false });
  });

  it("asks the paired admin host for catalog work on the poll alarm", async () => {
    const { sent, poll } = await loadPlatform(() => Response.json({ contractVersion: 2, request: null }));
    await poll();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      url: `${adminOrigin}${operatorPath}/observation-requests/current?version=2`,
      authorization: `Bearer ${grant}`,
    });
  });

  it("reads TCGplayer without the grant and answers the request on the admin host", async () => {
    let waiting = true;
    const { sent, poll } = await loadPlatform((request) => {
      const url = new URL(request.url);
      if (url.origin === "https://mpapi.tcgplayer.com") return Response.json(setNames);
      if (!url.pathname.endsWith("/observation-requests/current")) {
        waiting = false;
        return Response.json({ outcome: "recorded" });
      }
      return Response.json({
        contractVersion: 2,
        request: waiting
          ? {
              kind: "set-names",
              requestId: "synthetic_request",
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
              productLineId: 71,
            }
          : null,
      });
    });
    await poll();
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    expect(sent.map(({ url }) => url)).toEqual([
      `${adminOrigin}${operatorPath}/observation-requests/current?version=2`,
      "https://mpapi.tcgplayer.com/v2/Catalog/SetNames?categoryId=71",
      `${adminOrigin}${operatorPath}/scope-observations/tcgplayer-set-names`,
      // It asks again at once, so several waiting sets do not each wait for the next alarm.
      `${adminOrigin}${operatorPath}/observation-requests/current?version=2`,
    ]);
    expect(sent.map(({ authorization }) => authorization)).toEqual([
      `Bearer ${grant}`,
      null,
      `Bearer ${grant}`,
      `Bearer ${grant}`,
    ]);
    expect(JSON.parse(sent[2]!.body)).toMatchObject({ productLineId: 71, sets: [{ setNameId: 1 }] });
  });

  it("holds the TCGplayer host after a catalog read fails on the network", async () => {
    const { sent, poll } = await loadPlatform((request) => {
      const url = new URL(request.url);
      if (url.origin === "https://mpapi.tcgplayer.com") throw new TypeError("Failed to fetch");
      return url.pathname.endsWith("/observation-requests/current")
        ? Response.json({
            contractVersion: 2,
            request: {
              kind: "set-names",
              requestId: "synthetic_request",
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
              productLineId: 71,
            },
          })
        : Response.json({ outcome: "recorded" });
    });
    await poll();
    await vi.waitFor(() => expect(sent.map(({ url }) => new URL(url).hostname)).toContain("mpapi.tcgplayer.com"));
    await vi.waitFor(async () =>
      expect(await throttleState()).toMatchObject({
        lanes: { mpapi: { inFlight: [], retry: { mpapi: { failures: 1 } } } },
      }),
    );
  });
});
