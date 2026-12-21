import { describe, expect, it, vi } from "vitest";
import { backgroundFixture } from "./connector-background-test-support";
import { binding, deferred, wire } from "./extension-test-support";
import type { ConnectorExternalSender, ConnectorStatus } from "../domain/connector-background-contract";
import {
  acceptsExternalPairingSender,
  createExternalPairing,
  externalPairingAttempts,
  externalPairingConnection,
  externalPairingMessageType,
} from "../domain/connector-external-pairing";
import { TCGPLAYER_CONNECTOR_REDIRECT_URI } from "../domain/identity";
import { extensionCredentialKey } from "./extension-test-support";

const origin = binding.issuer;
const request = { type: externalPairingMessageType, connectionId: "connection_A" };
/** The connection's own page, as Chrome reports a top-level tab document. */
const page: ConnectorExternalSender = {
  origin,
  url: `${origin}/account/channels/connection_A`,
  frameId: 0,
  hasTab: true,
  documentLifecycle: "active",
};
const paired = { state: "paired-idle", connectionId: "connection_A" } as ConnectorStatus;
const elsewhere = { outcome: "paired-elsewhere" } as const;
/** How the platform answers the claims of a pairing whose grantor left, and of one it has ended. */
const workRefused = { outcome: "authorization-refused" } as const;
const pairingEnded = { outcome: "invalid-credential" } as const;

function receiver(overrides: Partial<Parameters<typeof createExternalPairing>[0]> = {}) {
  const ports = {
    platformOrigin: origin,
    pair: vi.fn(async () => null),
    status: vi.fn(async () => paired),
    now: vi.fn(() => 1_000_000),
    ...overrides,
  };
  return { ports, ...createExternalPairing(ports) };
}

describe("extension-external-pairing", () => {
  it("takes only the closed pairing request and leaves every other message unanswered", async () => {
    const { receive, ports } = receiver();
    for (const other of [
      null,
      undefined,
      "pair-pending-request",
      7,
      [],
      {},
      { type: "start-pairing" },
      { action: "pair-handoff", grant: "g" },
    ])
      expect(receive(other, page)).toBeNull();
    for (const malformed of [
      { type: externalPairingMessageType },
      { type: externalPairingMessageType, connectionId: "connection_A", code: "x" },
      { type: externalPairingMessageType, connectionId: "" },
      { type: externalPairingMessageType, connectionId: 7 },
      { type: externalPairingMessageType, connectionId: "../connection_A" },
      { type: externalPairingMessageType, connectionId: "connection A" },
      { type: externalPairingMessageType, connectionId: "a".repeat(129) },
      { type: externalPairingMessageType, connection: "connection_A" },
    ])
      await expect(receive(malformed, page)).resolves.toEqual({ outcome: "refused" });
    expect(ports.pair).not.toHaveBeenCalled();
    expect(externalPairingConnection(request)).toBe("connection_A");
  });

  it.each([
    ["another origin", { origin: "https://evil.example", url: "https://evil.example/account/channels/connection_A" }],
    [
      "a lookalike origin",
      { origin: `${origin}.evil.example`, url: `${origin}.evil.example/account/channels/connection_A` },
    ],
    ["the http origin", { origin: origin.replace("https:", "http:"), url: page.url!.replace("https:", "http:") }],
    ["no origin", { origin: undefined }],
    ["another extension", { id: "ebnhngdhefamkdjajldafonajgkadfhh" }],
    ["a subframe", { frameId: 4 }],
    ["no frame", { frameId: undefined }],
    ["no tab", { hasTab: false }],
    ["a prerendered document", { documentLifecycle: "prerender" }],
    ["a cached document", { documentLifecycle: "cached" }],
    ["no document address", { url: undefined }],
    ["an unparseable address", { url: "not a url" }],
    ["another page on the origin", { url: `${origin}/account/channels` }],
    ["another connection's page", { url: `${origin}/account/channels/connection_B` }],
    ["a deeper path", { url: `${origin}/account/channels/connection_A/extension-pairing` }],
    ["a framed address on another origin", { url: "https://evil.example/account/channels/connection_A" }],
    ["credentials in the address", { url: `https://user:secret@chase.example/account/channels/connection_A` }],
  ] as const)("refuses %s without starting Pair", async (_name, change) => {
    const { receive, ports } = receiver();
    const sender = { ...page, ...change } as ConnectorExternalSender;
    expect(acceptsExternalPairingSender(sender, origin, "connection_A")).toBe(false);
    await expect(receive(request, sender)).resolves.toEqual({ outcome: "refused" });
    expect(ports.pair).not.toHaveBeenCalled();
    expect(ports.status).not.toHaveBeenCalled();
  });

  it("accepts the connection page with or without a query, a fragment or a lifecycle", () => {
    for (const sender of [
      page,
      { ...page, url: `${page.url}?afterWrite=1#extension-pairing` },
      { ...page, documentLifecycle: undefined },
    ])
      expect(acceptsExternalPairingSender(sender, origin, "connection_A")).toBe(true);
  });

  it.each([
    "sign-in-needed",
    "pairing-code-missing",
    "pairing-code-ambiguous",
    "cancelled",
    "network",
    "refused",
    "unavailable",
  ] as const)("answers a Pair that ended with %s as that typed failure", async (reason) => {
    const { receive, ports } = receiver({ pair: vi.fn(async () => reason) });
    await expect(receive(request, page)).resolves.toEqual({ outcome: "failed", reason });
    expect(ports.status).not.toHaveBeenCalled();
  });

  it.each([
    ["paired to this connection", paired, { outcome: "paired" }],
    ["paused on this connection", { ...paired, state: "paused" }, { outcome: "paired" }],
    ["paired to another connection", { ...paired, connectionId: "connection_B" }, { outcome: "paired-elsewhere" }],
    ["paused on another connection", { ...paired, state: "paused", connectionId: "connection_B" }, elsewhere],
    ["refused work on another connection", { ...paired, connectionId: "connection_B", workRefused: true }, elsewhere],
    ["paired but refused work", { ...paired, workRefused: true }, { outcome: "not-started" }],
    ["still unpaired", { state: "unpaired", connectionId: null }, { outcome: "not-started" }],
    ["pairing elsewhere", { state: "pairing-pending", connectionId: null }, { outcome: "not-started" }],
    ["needing an update", { state: "upgrade-required", connectionId: null }, { outcome: "not-started" }],
  ] as const)("answers a Pair that ended %s", async (_name, status, reply) => {
    const { receive, ports } = receiver({ status: vi.fn(async () => status as ConnectorStatus) });
    await expect(receive(request, page)).resolves.toEqual(reply);
    // Pair is told which connection the page asked for, and nothing else.
    expect(ports.pair).toHaveBeenCalledExactlyOnceWith("connection_A");
  });

  it("answers an unknown reason or a thrown Pair as not started, never the error", async () => {
    const unknown = receiver({ pair: vi.fn(async () => "token cc_at_secret" as never) });
    await expect(unknown.receive(request, page)).resolves.toEqual({ outcome: "not-started" });
    const thrown = receiver({
      pair: vi.fn(async () => {
        throw new Error("cc_rt_secret");
      }),
    });
    await expect(thrown.receive(request, page)).resolves.toEqual({ outcome: "not-started" });
    const unread = receiver({ status: vi.fn(async () => Promise.reject(new Error("cc_at_secret"))) });
    await expect(unread.receive(request, page)).resolves.toEqual({ outcome: "not-started" });
  });

  it("runs one Pair at a time: the same connection shares the answer, another is not started", async () => {
    const gate = deferred<null>();
    const { receive, ports } = receiver({ pair: vi.fn(() => gate.promise) });
    const first = receive(request, page);
    const second = receive(request, page);
    const other = receive(
      { type: externalPairingMessageType, connectionId: "connection_B" },
      { ...page, url: `${origin}/account/channels/connection_B` },
    );
    await expect(other).resolves.toEqual({ outcome: "not-started" });
    expect(ports.pair).toHaveBeenCalledTimes(1);
    gate.resolve(null);
    await expect(first).resolves.toEqual({ outcome: "paired" });
    await expect(second).resolves.toEqual({ outcome: "paired" });
    expect(ports.pair).toHaveBeenCalledTimes(1);
    // The next request after it settles is a new attempt.
    await expect(receive(request, page)).resolves.toEqual({ outcome: "paired" });
    expect(ports.pair).toHaveBeenCalledTimes(2);
  });

  it("starts at most the capped number of attempts in a window, then again once it passes", async () => {
    let now = 5_000_000;
    const { receive, ports } = receiver({ pair: vi.fn(async () => "cancelled" as const), now: () => now });
    for (let index = 0; index < externalPairingAttempts.limit; index++)
      await expect(receive(request, page)).resolves.toEqual({ outcome: "failed", reason: "cancelled" });
    await expect(receive(request, page)).resolves.toEqual({ outcome: "not-started" });
    // A refused sender never spends an attempt.
    await expect(receive(request, { ...page, frameId: 1 })).resolves.toEqual({ outcome: "refused" });
    expect(ports.pair).toHaveBeenCalledTimes(externalPairingAttempts.limit);
    now += externalPairingAttempts.windowMs;
    await expect(receive(request, page)).resolves.toEqual({ outcome: "failed", reason: "cancelled" });
    expect(ports.pair).toHaveBeenCalledTimes(externalPairingAttempts.limit + 1);
  });

  it("pairs through the extension's own Pair and tells the page nothing but the outcome", async () => {
    const f = backgroundFixture("unpaired");
    const tokens = wire();
    vi.mocked(f.ports.transport.request).mockResolvedValue(Response.json(tokens));
    const reply = await f.external(request, page);
    expect(reply).toEqual({ outcome: "paired" });
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
    // The same authorization and exchange the action click runs, once each.
    expect(f.ports.identity.launchWebAuthFlow).toHaveBeenCalledTimes(1);
    const authorize = new URL(vi.mocked(f.ports.identity.launchWebAuthFlow).mock.calls[0]![0].url);
    expect(authorize.origin + authorize.pathname).toBe(`${origin}/channel-connector/oauth/authorize`);
    expect([...authorize.searchParams.keys()].sort()).toEqual(
      ["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "response_type", "state"].sort(),
    );
    expect(f.ports.transport.request).toHaveBeenCalledTimes(1);
    const said = JSON.stringify(reply);
    for (const secret of [
      tokens.access_token,
      tokens.refresh_token,
      "synthetic-code",
      authorize.searchParams.get("state")!,
      authorize.searchParams.get("code_challenge")!,
    ])
      expect(said).not.toContain(secret);
  });

  it("tells the page why the platform refused, and that an extension paired elsewhere did not start", async () => {
    const signedOut = backgroundFixture("unpaired");
    vi.mocked(signedOut.ports.identity.launchWebAuthFlow).mockImplementation(async ({ url }) => {
      const query = new URLSearchParams({
        error: "access_denied",
        state: new URL(url).searchParams.get("state")!,
        error_description: "authorization_refused",
      });
      return `${TCGPLAYER_CONNECTOR_REDIRECT_URI}?${query}`;
    });
    expect(await signedOut.external(request, page)).toEqual({ outcome: "failed", reason: "sign-in-needed" });
    expect(signedOut.ports.transport.request).not.toHaveBeenCalled();
    expect(await signedOut.background.status()).toMatchObject({ state: "unpaired" });

    const held = backgroundFixture("paired-idle");
    const other = { type: externalPairingMessageType, connectionId: "connection_B" };
    expect(await held.external(other, { ...page, url: `${origin}/account/channels/connection_B` })).toEqual(elsewhere);
    expect(held.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(held.ports.transport.coordinate).not.toHaveBeenCalled();
    expect(await held.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
  });

  /** Paired by someone who has left the account: the platform has refused this pairing's last claim. */
  async function orphaned() {
    const f = backgroundFixture("paired-idle", { coordinate: vi.fn(async () => workRefused) });
    await f.alarm("connector-work");
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", workRefused: true });
    const coordinate = vi.mocked(f.ports.transport.coordinate!);
    coordinate.mockClear();
    return { f, coordinate };
  }

  it("pairs again from the page once the platform has ended a pairing it refused work", async () => {
    const { f, coordinate } = await orphaned();
    // The seller's press opened a pairing request, which ended the pairing this browser holds.
    coordinate.mockResolvedValue(pairingEnded);
    expect(await f.external(request, page)).toEqual({ outcome: "paired" });
    // It asked the platform first, as a work wake does, and paired only after that answer.
    expect(coordinate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ connectionId: "connection_A", reason: "work" }),
    );
    expect(coordinate.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(f.ports.identity.launchWebAuthFlow).mock.invocationCallOrder[0]!,
    );
    expect(f.ports.identity.launchWebAuthFlow).toHaveBeenCalledTimes(1);
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
    expect(await f.background.status()).not.toHaveProperty("workRefused");
    // The one platform request is the new pairing's code exchange.
    expect(f.ports.transport.request).toHaveBeenCalledTimes(1);
    expect(new URL(vi.mocked(f.ports.transport.request).mock.calls[0]![0].url).pathname).toBe(
      "/channel-connector/oauth/token",
    );
  });

  it.each([
    ["still refuses its work", workRefused],
    ["accepts its work again", { outcome: "ok", pollWindowSeconds: 30 }],
    ["gives no answer", { outcome: "unknown" }],
  ] as const)("keeps a refused pairing the platform %s and does not pair", async (_name, answer) => {
    const { f, coordinate } = await orphaned();
    coordinate.mockResolvedValue(answer);
    const { accessToken, refreshToken } = f.fake.rows()[extensionCredentialKey] as Record<string, unknown>;
    expect(await f.external(request, page)).toEqual(
      answer.outcome === "ok" ? { outcome: "paired" } : { outcome: "not-started" },
    );
    expect(coordinate).toHaveBeenCalledTimes(1);
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(f.ports.transport.request).not.toHaveBeenCalled();
    // The credential it holds is the one it held: only its poll window may have been served again.
    expect(f.fake.rows()[extensionCredentialKey]).toMatchObject({ accessToken, refreshToken });
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
  });

  it("keeps a refused pairing when asking the platform fails", async () => {
    const { f, coordinate } = await orphaned();
    coordinate.mockRejectedValue(new Error("cc_at_secret"));
    const before = f.fake.rows();
    expect(await f.external(request, page)).toEqual({ outcome: "not-started" });
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(f.fake.rows()).toEqual(before);
  });

  it("never asks the platform about a working pairing, or about one to another connection", async () => {
    const working = backgroundFixture("paired-idle");
    const before = working.fake.rows();
    expect(await working.external(request, page)).toEqual({ outcome: "paired" });
    expect(working.ports.transport.coordinate).not.toHaveBeenCalled();
    expect(working.ports.sweep.run).not.toHaveBeenCalled();
    expect(working.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(working.fake.rows()).toEqual(before);

    // The refused pairing is to connection_A, so connection_B's page cannot have it asked about or replaced.
    const { f, coordinate } = await orphaned();
    coordinate.mockResolvedValue(pairingEnded);
    const other = { type: externalPairingMessageType, connectionId: "connection_B" };
    expect(await f.external(other, { ...page, url: `${origin}/account/channels/connection_B` })).toEqual(elsewhere);
    expect(coordinate).not.toHaveBeenCalled();
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(await f.background.status()).toMatchObject({ state: "paired-idle", workRefused: true });
  });

  it("does not ask about a refused pairing when its cleanup sweep fails", async () => {
    const { f, coordinate } = await orphaned();
    coordinate.mockResolvedValue(pairingEnded);
    vi.mocked(f.ports.sweep.run).mockResolvedValue({ ok: false, nextDeadline: null });
    await f.external(request, page);
    expect(coordinate).not.toHaveBeenCalled();
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(await f.background.status()).toMatchObject({ state: "paused", pauseReason: "cleanup-failed" });
  });

  it("starts nothing for a page on another origin or a command sent as an external message", async () => {
    const f = backgroundFixture("unpaired");
    expect(await f.external(request, { ...page, origin: "https://evil.example" })).toEqual({ outcome: "refused" });
    for (const command of ["start-pairing", "unpair", "pause", "resume", "status"])
      expect(f.external({ type: command }, page)).toBeNull();
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(await f.background.status()).toMatchObject({ state: "unpaired" });
  });
});
