import { describe, expect, it, vi } from "vitest";
import { backgroundFixture } from "./connector-background-test-support";
import { authorizationFlowFailure, pairingRefusal, pairingSessionKey } from "../domain/connector-pairing";
import { TCGPLAYER_CONNECTOR_REDIRECT_URI } from "../domain/identity";

function refusedWith(description: string | null, state?: string) {
  return async ({ url }: { url: string }) => {
    const query = new URLSearchParams({
      error: "access_denied",
      state: state ?? new URL(url).searchParams.get("state")!,
      ...(description === null ? {} : { error_description: description }),
    });
    return `${TCGPLAYER_CONNECTOR_REDIRECT_URI}?${query}`;
  };
}

describe("extension-pairing-failure-reasons", () => {
  it.each([
    ["authorization_refused", "sign-in-needed"],
    ["pairing_code_missing", "pairing-code-missing"],
    ["pairing_code_ambiguous", "pairing-code-ambiguous"],
    ["something_new", "refused"],
    [null, "refused"],
  ] as const)("a platform refusal %s reads as %s, unpaired with no token request", async (description, reason) => {
    const f = backgroundFixture("unpaired");
    vi.mocked(f.ports.identity.launchWebAuthFlow).mockImplementation(refusedWith(description));
    const result = await f.command("start-pairing");
    expect(result).toMatchObject({ ok: true, status: { state: "unpaired", pairingFailure: reason } });
    expect(await f.background.status()).toMatchObject({ state: "unpaired", pairingFailure: reason });
    expect(f.ports.transport.request).not.toHaveBeenCalled();
    expect(f.session.rows()[pairingSessionKey]).toBeUndefined();
  });

  it("a refusal carrying another session's state is not trusted for a reason", async () => {
    const f = backgroundFixture("unpaired");
    vi.mocked(f.ports.identity.launchWebAuthFlow).mockImplementation(refusedWith("authorization_refused", "other"));
    await f.command("start-pairing");
    expect(await f.background.status()).toMatchObject({ state: "unpaired", pairingFailure: "refused" });
  });

  it.each([
    ["The user did not approve access.", "cancelled"],
    ["Authorization page could not be loaded.", "network"],
  ] as const)("an authorization window ending with %s reads as %s", async (message, reason) => {
    const f = backgroundFixture("unpaired");
    vi.mocked(f.ports.identity.launchWebAuthFlow).mockRejectedValue(new Error(message));
    await f.command("start-pairing");
    expect(await f.background.status()).toMatchObject({ state: "unpaired", pairingFailure: reason });
  });

  it("an unreachable token exchange reads as network and a refused one as refused", async () => {
    const offline = backgroundFixture("unpaired");
    vi.mocked(offline.ports.transport.request).mockRejectedValue(new TypeError("Failed to fetch"));
    await offline.command("start-pairing");
    expect(await offline.background.status()).toMatchObject({ state: "unpaired", pairingFailure: "network" });

    const refused = backgroundFixture("unpaired");
    vi.mocked(refused.ports.transport.request).mockResolvedValue(
      Response.json({ error: "invalid-grant" }, { status: 400 }),
    );
    await refused.command("start-pairing");
    expect(await refused.background.status()).toMatchObject({ state: "unpaired", pairingFailure: "refused" });
  });

  it("a pairing session the extension cannot store reads as unavailable without opening authorization", async () => {
    const f = backgroundFixture("unpaired");
    vi.mocked(f.session.ports.local.set).mockRejectedValueOnce(new Error("session write failed"));
    await f.command("start-pairing");
    expect(await f.background.status()).toMatchObject({ state: "unpaired", pairingFailure: "unavailable" });
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
  });

  it("the next Pair clears the reason, and a paired profile never carries one", async () => {
    const f = backgroundFixture("unpaired");
    vi.mocked(f.ports.identity.launchWebAuthFlow).mockImplementationOnce(refusedWith("pairing_code_missing"));
    await f.command("start-pairing");
    expect((await f.background.status()).pairingFailure).toBe("pairing-code-missing");
    await f.command("start-pairing");
    const status = await f.background.status();
    expect(status.state).toBe("paired-idle");
    expect(status).not.toHaveProperty("pairingFailure");
  });

  it("an already paired profile does not start pairing or report a reason", async () => {
    const f = backgroundFixture("paired-idle");
    await f.command("start-pairing");
    expect(f.ports.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(await f.background.status()).not.toHaveProperty("pairingFailure");
  });

  it("reads a refusal only from the redirect URI with this session's state", () => {
    const session = { state: "s1" };
    const at = (query: string, base = TCGPLAYER_CONNECTOR_REDIRECT_URI) => `${base}?${query}`;
    expect(pairingRefusal(at("error=access_denied&state=s1&error_description=authorization_refused"), session)).toBe(
      "sign-in-needed",
    );
    expect(pairingRefusal(at("code=c&state=s1"), session)).toBeNull();
    expect(
      pairingRefusal(at("error=access_denied&state=s2&error_description=pairing_code_missing"), session),
    ).toBeNull();
    expect(
      pairingRefusal(at("error=access_denied&state=s1&error_description=x", "https://example.test/cb"), session),
    ).toBeNull();
    expect(
      pairingRefusal(
        at(
          "error=access_denied&state=s1&error_description=pairing_code_missing&error_description=pairing_code_missing",
        ),
        session,
      ),
    ).toBe("refused");
    expect(pairingRefusal(at("error=access_denied&state=s1&error_description=hasOwnProperty"), session)).toBe(
      "refused",
    );
    expect(pairingRefusal("not a url", session)).toBeNull();
  });

  it("reads an authorization window failure as cancelled unless the page could not load", () => {
    expect(authorizationFlowFailure(new Error("The user did not approve access."))).toBe("cancelled");
    expect(authorizationFlowFailure(new Error("Authorization page could not be loaded."))).toBe("network");
    expect(authorizationFlowFailure("net::ERR_INTERNET_DISCONNECTED")).toBe("network");
    expect(authorizationFlowFailure(undefined)).toBe("cancelled");
  });
});
