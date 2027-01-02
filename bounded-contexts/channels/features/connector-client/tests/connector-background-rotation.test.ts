import { describe, expect, it, vi } from "vitest";
import { createConnectorBackground } from "../domain/connector-background";
import { backgroundFixture } from "./connector-background-test-support";
import { coordinatorFixture } from "./coordinator-test-support";
import { binding, deferred, extensionCredentialKey, now, wire } from "./extension-test-support";

const start = Date.parse(now);
const halfHour = 1_800_000;
const due = start + halfHour;

function rotatingFixture() {
  const response = deferred<Response>();
  const f = backgroundFixture("paired-idle");
  f.setTime(due);
  vi.mocked(f.ports.transport.request).mockReturnValueOnce(response.promise);
  return { ...f, response };
}

describe("seller connector access-token rotation", () => {
  it("defers work and renewal while an earlier coordinator is executing", async () => {
    const f = backgroundFixture("paired-idle");
    const held = deferred<{ outcome: "ok" }>();
    const coordinate = vi.mocked(f.ports.transport.coordinate!);
    coordinate.mockReturnValueOnce(held.promise);
    f.setTime(due - 60_000);
    const first = f.alarm("connector-work");
    await vi.waitFor(() => expect(coordinate).toHaveBeenCalledTimes(1));
    f.setTime(due);
    const second = f.alarm("connector-work");
    await vi.waitFor(() => expect(f.ports.sweep.run).toHaveBeenCalledTimes(2));
    expect(f.ports.transport.request).not.toHaveBeenCalled();
    expect(await coordinate.mock.calls[0][0].authority!()).toBe("paired-idle");
    expect(coordinate).toHaveBeenCalledTimes(1);
    held.resolve({ outcome: "ok" });
    await Promise.all([first, second]);
    expect(f.ports.transport.request).toHaveBeenCalledTimes(1);
    expect(coordinate).toHaveBeenCalledTimes(2);
  });

  it("unpair fences a live coordinator without waiting for dispatch or starting another coordinator", async () => {
    const f = backgroundFixture("paired-idle");
    const held = deferred<{ outcome: "ok" }>();
    const coordinate = vi.mocked(f.ports.transport.coordinate!);
    coordinate.mockReturnValueOnce(held.promise);
    const first = f.alarm("connector-work");
    await vi.waitFor(() => expect(coordinate).toHaveBeenCalledTimes(1));
    await f.command("unpair");
    expect((await f.background.status()).state).toBe("unpaired");
    expect(coordinate).toHaveBeenCalledTimes(1);
    held.resolve({ outcome: "ok" });
    await first;
    expect((await f.background.status()).state).toBe("unpaired");
  });

  it("boot during unpair cannot revoke an access token already replaced by Auth", async () => {
    const f = rotatingFixture();
    const rotated = wire();
    const wake = f.alarm("connector-work");
    const request = vi.mocked(f.ports.transport.request);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    const revoked: string[] = [];
    request.mockImplementation(async (sent) => {
      const { token } = await sent.json();
      revoked.push(token);
      return token === rotated.access_token
        ? Response.json({ revoked: true })
        : Response.json({ error: "invalid-credential" }, { status: 400 });
    });
    const unpair = f.command("unpair");
    await vi.waitFor(async () => expect((await f.background.status()).state).toBe("unpairing"));
    const boot = f.background.boot();
    await vi.waitFor(() => expect(f.ports.sweep.run).toHaveBeenCalledWith({ reason: "boot", deleteAll: true }));
    f.response.resolve(Response.json(rotated));
    await Promise.all([boot, unpair, wake]);
    expect(revoked).toEqual([rotated.access_token]);
    expect((await f.background.status()).state).toBe("unpaired");
  });

  it("does not claim server revocation after a lost refresh and rejection of the superseded token", async () => {
    const f = rotatingFixture();
    const wake = f.alarm("connector-work");
    const request = vi.mocked(f.ports.transport.request);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    request.mockResolvedValueOnce(Response.json({ error: "invalid-credential" }, { status: 400 }));
    const unpair = f.command("unpair");
    await vi.waitFor(async () => expect((await f.background.status()).state).toBe("unpairing"));
    f.response.reject(new Error("lost"));
    await Promise.all([unpair, wake]);
    const expected = { state: "re-pair-required", pauseReason: "revocation-unconfirmed" };
    expect(await f.background.status()).toMatchObject(expected);
    expect(await createConnectorBackground(f.ports).boot()).toMatchObject(expected);
    expect(f.fake.rows()[extensionCredentialKey]).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
    expect(f.ports.transport.coordinate).not.toHaveBeenCalled();
  });
  it("wakes before expiry even with a one-hour work period, without claiming early", async () => {
    const f = backgroundFixture("paired-idle");
    vi.mocked(f.ports.transport.coordinate!).mockResolvedValue({ outcome: "ok", pollWindowSeconds: 3600 });
    await f.background.boot();
    expect(f.alarms.get("connector-token-refresh")).toEqual({ when: start + 3_540_000 });
    f.setTime(start + 3_540_000);
    await f.alarm("connector-token-refresh");
    expect(f.ports.transport.request).toHaveBeenCalledTimes(1);
    expect(f.ports.transport.coordinate).toHaveBeenCalledTimes(1);
    expect(f.alarms.get("connector-token-refresh")).toEqual({ when: start + 7_080_000 });
    await f.command("pause");
    expect(f.alarms.has("connector-token-refresh")).toBe(false);
  });

  it.each([2_700_000, 7_200_000])(
    "rotates only when a fresh token can cover a server lease of %i ms",
    async (lease) => {
      const coordinator = await coordinatorFixture("operation", {
        connectionId: "connection_A",
        pairingId: "p",
        at: start + 1_200_000,
      });
      coordinator.request.mockImplementation(async () =>
        Response.json(
          { reservation: null, pollWindowSeconds: 60 },
          {
            headers: { "X-Channel-Required-Lease-Ms": String(lease) },
          },
        ),
      );
      const f = backgroundFixture("paired-idle", { coordinate: coordinator.coordinator().coordinate });
      f.setTime(coordinator.now());
      await f.background.boot();
      const canFit = lease === 2_700_000;
      expect(f.ports.transport.request).toHaveBeenCalledTimes(canFit ? 1 : 0);
      expect(coordinator.request).toHaveBeenCalledTimes(canFit ? 2 : 1);
      expect(coordinator.dispatchOnce).not.toHaveBeenCalled();
      expect((await f.background.status()).state).toBe("paired-idle");
    },
  );

  it("does not erase a winning rotation on a late refusal", async () => {
    const f = rotatingFixture();
    const wake = f.alarm("connector-work");
    await vi.waitFor(() => expect(f.ports.transport.request).toHaveBeenCalledTimes(1));
    const { fence } = await f.fake.custody.capture("connection_A");
    expect(await f.fake.custody.refresh(fence, wire(), now)).toBe("committed");
    const winner = f.fake.rows();
    f.response.resolve(Response.json({ error: "invalid-credential" }, { status: 400 }));
    await wake;
    expect(f.fake.rows()).toEqual(winner);
    expect(f.ports.transport.coordinate).not.toHaveBeenCalled();
  });
  it("covers the claim lease through successive rotations and never sends the old access token", async () => {
    const f = backgroundFixture("paired-idle");
    const initial = (await f.fake.custody.capture("connection_A")).credential!;
    const first = wire();
    const second = wire();
    const request = vi.mocked(f.ports.transport.request);
    request.mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(second));
    await f.background.boot();
    expect(request).not.toHaveBeenCalled();
    f.setTime(due);
    await f.alarm("connector-work");
    f.setTime(due + halfHour);
    await f.alarm("connector-work");
    expect(request).toHaveBeenCalledTimes(2);
    for (const [index, token] of [initial.refreshToken, first.refresh_token].entries()) {
      const sent = request.mock.calls[index][0];
      expect(sent.url).toBe(`${binding.issuer}/channel-connector/oauth/token`);
      expect(sent.redirect).toBe("error");
      expect(sent.method).toBe("POST");
      expect(await sent.json()).toEqual({
        grant_type: "refresh_token",
        client_id: binding.clientId,
        refresh_token: token,
      });
    }
    expect(vi.mocked(f.ports.transport.coordinate!).mock.calls.map(([input]) => input.accessToken)).toEqual([
      initial.accessToken,
      first.access_token,
      second.access_token,
    ]);
    expect(f.fake.rows()[extensionCredentialKey]).toMatchObject({ refreshToken: second.refresh_token });
  });

  it("rotates once across concurrent work, boot and update wakes", async () => {
    const f = rotatingFixture();
    const wakes = Promise.all([f.alarm("connector-work"), f.background.boot(), f.installed("update")]);
    await vi.waitFor(() => expect(f.ports.transport.request).toHaveBeenCalledTimes(1));
    expect(f.ports.transport.coordinate).not.toHaveBeenCalled();
    const rotated = wire();
    f.response.resolve(Response.json(rotated));
    await wakes;
    expect(f.ports.transport.request).toHaveBeenCalledTimes(1);
    expect(f.ports.transport.coordinate).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: rotated.access_token }),
    );
  });

  it.each(["refused", "malformed"])("requires sign-in after %s response without replay", async (failure) => {
    const f = backgroundFixture("paired-idle");
    f.setTime(due);
    const request = vi.mocked(f.ports.transport.request);
    request.mockResolvedValueOnce(
      failure === "malformed"
        ? Response.json(wire("connection_B"))
        : Response.json({ error: "invalid-credential" }, { status: 400 }),
    );
    await f.alarm("connector-work");
    expect(f.ports.action.setBadge).toHaveBeenLastCalledWith(expect.objectContaining({ state: "re-pair-required" }));
    expect(f.alarms.has("connector-work")).toBe(false);
    await createConnectorBackground(f.ports).boot();
    await f.alarm("connector-work");
    expect((await f.background.status()).state).toBe("re-pair-required");
    expect(f.fake.rows()[extensionCredentialKey]).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(f.ports.transport.coordinate).not.toHaveBeenCalled();
  });

  describe("a refresh without an answer", () => {
    const unanswered: Record<string, () => Promise<Response>> = {
      lost: () => Promise.reject(new Error("synthetic response lost")),
      "cut off": async () => new Response('{"access_token":"cc_at_', { status: 200 }),
      busy: async () => Response.json({ error: "rate-limited" }, { status: 429 }),
      unavailable: async () => Response.json({ error: "unavailable" }, { status: 503 }),
      conflict: async () => Response.json({ error: "conflict" }, { status: 409 }),
      "a proxy's page": async () => new Response("<html>Bad gateway</html>", { status: 502 }),
      "a missing route": async () => new Response("404 Not Found", { status: 404 }),
    };
    const sentTokens = (f: ReturnType<typeof backgroundFixture>) =>
      Promise.all(
        vi
          .mocked(f.ports.transport.request)
          .mock.calls.map(async ([sent]) => (await sent.clone().json()).refresh_token as string),
      );

    it.each(Object.keys(unanswered))("%s: keeps the access and asks again with the same token", async (kind) => {
      const f = backgroundFixture("paired-idle");
      const initial = (await f.fake.custody.capture("connection_A")).credential!;
      const request = vi.mocked(f.ports.transport.request);
      request.mockImplementationOnce(unanswered[kind]);
      f.setTime(due);
      await f.alarm("connector-work");
      expect(await f.background.status()).toMatchObject({
        state: "paired-idle",
        connectionId: "connection_A",
        lastFailure: { kind: "chase-sets-unavailable" },
      });
      expect(f.alarms.get("connector-token-refresh")).toEqual({ when: due + 30_000 });

      // The old access may have ended, so nothing uses it, and no wake asks before its time.
      f.setTime(due + 29_999);
      await f.alarm("connector-work");
      await createConnectorBackground(f.ports).boot();
      expect(request).toHaveBeenCalledTimes(1);
      expect(f.ports.transport.coordinate).not.toHaveBeenCalled();

      const rotated = wire();
      request.mockResolvedValueOnce(Response.json(rotated));
      f.setTime(due + 30_000);
      await f.alarm("connector-token-refresh");
      expect(await sentTokens(f)).toEqual([initial.refreshToken, initial.refreshToken]);
      await f.alarm("connector-work");
      expect(f.ports.transport.coordinate).toHaveBeenCalledWith(
        expect.objectContaining({ accessToken: rotated.access_token }),
      );
      expect(f.session.rows()).not.toHaveProperty("channel-connector-refresh-wait");
      expect(f.fake.rows()[extensionCredentialKey]).toMatchObject({ refreshToken: rotated.refresh_token });
    });

    it("waits longer each time, also when the worker is restarted in between, and starts over after an answer", async () => {
      const f = backgroundFixture("paired-idle");
      const request = vi.mocked(f.ports.transport.request);
      let at = due;
      const waits: number[] = [];
      for (let attempt = 0; attempt < 6; attempt += 1) {
        request.mockImplementationOnce(unanswered.unavailable);
        f.setTime(at);
        await createConnectorBackground(f.ports).boot();
        expect(request).toHaveBeenCalledTimes(attempt + 1);
        const { when } = f.alarms.get("connector-token-refresh")!;
        waits.push((when! - at) / 1000);
        at = when!;
      }
      expect(waits).toEqual([30, 60, 120, 240, 300, 300]);
      f.setTime(at);
      await createConnectorBackground(f.ports).boot();
      expect((await f.background.status()).state).toBe("paired-idle");

      request.mockImplementationOnce(unanswered.unavailable);
      at += 3_600_000;
      f.setTime(at);
      await createConnectorBackground(f.ports).boot();
      expect(f.alarms.get("connector-token-refresh")).toEqual({ when: at + 30_000 });
    });

    it("ends the access when the next try is refused", async () => {
      const f = backgroundFixture("paired-idle");
      const request = vi.mocked(f.ports.transport.request);
      request
        .mockImplementationOnce(unanswered.lost)
        .mockResolvedValueOnce(Response.json({ error: "invalid-credential" }, { status: 400 }));
      f.setTime(due);
      await f.alarm("connector-work");
      f.setTime(due + 30_000);
      await f.alarm("connector-token-refresh");
      expect((await f.background.status()).state).toBe("re-pair-required");
      expect(f.fake.rows()[extensionCredentialKey]).toBeUndefined();
      expect(f.session.rows()).toEqual({});
      expect(f.alarms.has("connector-token-refresh")).toBe(false);
      expect(request).toHaveBeenCalledTimes(2);
    });

    it("waits through a pause and asks again after the seller resumes", async () => {
      const f = backgroundFixture("paired-idle");
      const request = vi.mocked(f.ports.transport.request);
      request.mockImplementationOnce(unanswered.unavailable);
      f.setTime(due);
      await f.alarm("connector-work");
      await f.command("pause");
      expect(f.alarms.has("connector-token-refresh")).toBe(false);
      f.setTime(due + 30_000);
      await f.alarm("connector-token-refresh");
      await f.alarm("connector-work");
      await createConnectorBackground(f.ports).boot();
      await f.command("start-pairing");
      expect(request).toHaveBeenCalledTimes(1);
      expect(await f.background.status()).toMatchObject({ state: "paused", pauseReason: "operator" });
      await f.command("resume");
      expect(f.alarms.get("connector-token-refresh")).toEqual({ when: due + 30_000 });
      await f.alarm("connector-token-refresh");
      expect(request).toHaveBeenCalledTimes(2);
      expect((await f.background.status()).state).toBe("paired-idle");
    });

    it("asks at once when the seller pairs again, and pairs when the old access has ended", async () => {
      const f = backgroundFixture("paired-idle");
      const request = vi.mocked(f.ports.transport.request);
      request.mockImplementationOnce(unanswered.unavailable);
      f.setTime(due);
      await f.alarm("connector-work");
      const paired = wire();
      request
        .mockResolvedValueOnce(Response.json({ error: "invalid-credential" }, { status: 400 }))
        .mockResolvedValueOnce(Response.json(paired));
      await f.command("start-pairing");
      expect(request).toHaveBeenCalledTimes(3);
      expect(await request.mock.calls[2][0].json()).toMatchObject({ grant_type: "authorization_code" });
      expect((await f.background.status()).state).toBe("paired-idle");
      expect(f.fake.rows()[extensionCredentialKey]).toMatchObject({ refreshToken: paired.refresh_token });
    });

    it("unpair ends the access that is still good", async () => {
      const f = backgroundFixture("paired-idle");
      const initial = (await f.fake.custody.capture("connection_A")).credential!;
      const request = vi.mocked(f.ports.transport.request);
      request.mockImplementationOnce(unanswered.unavailable);
      f.setTime(due);
      await f.alarm("connector-work");
      await f.command("unpair");
      expect(await request.mock.calls[1][0].json()).toEqual({ token: initial.accessToken });
      expect((await f.background.status()).state).toBe("unpaired");
      expect(f.session.rows()).toEqual({});
    });
  });

  it("asks again after a restart and never overwrites a newer pairing with the late response", async () => {
    const f = rotatingFixture();
    const wake = f.alarm("connector-work");
    await vi.waitFor(() => expect(f.ports.transport.request).toHaveBeenCalledTimes(1));
    const restart = createConnectorBackground(f.ports);
    // Auth took the token for the first request, whose answer this browser has not seen.
    vi.mocked(f.ports.transport.request).mockResolvedValueOnce(
      Response.json({ error: "invalid-credential" }, { status: 400 }),
    );
    expect((await restart.boot()).state).toBe("re-pair-required");
    expect(f.ports.transport.request).toHaveBeenCalledTimes(2);
    await f.command("start-pairing");
    const winner = f.fake.rows();
    expect(winner[extensionCredentialKey]).toBeDefined();
    f.response.resolve(Response.json(wire()));
    await wake;
    expect(f.fake.rows()).toEqual(winner);
  });

  it("preserves an operator pause and commits the rotated token for resume", async () => {
    const f = rotatingFixture();
    const wake = f.alarm("connector-work");
    await vi.waitFor(() => expect(f.ports.transport.request).toHaveBeenCalledTimes(1));
    await f.command("pause");
    const rotated = wire();
    f.response.resolve(Response.json(rotated));
    await wake;
    expect(await f.background.status()).toMatchObject({ state: "paused", pauseReason: "operator" });
    expect(f.ports.transport.coordinate).not.toHaveBeenCalled();
    expect(f.alarms.has("connector-work")).toBe(false);
    await f.command("resume");
    await f.alarm("connector-work");
    expect(f.ports.transport.coordinate).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: rotated.access_token }),
    );
    expect(f.ports.transport.request).toHaveBeenCalledTimes(1);
  });

  it("unpair fences claims immediately and revokes the newly issued credential", async () => {
    const f = rotatingFixture();
    const wake = f.alarm("connector-work");
    const request = vi.mocked(f.ports.transport.request);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    const unpair = f.command("unpair");
    await vi.waitFor(async () => expect((await f.background.status()).state).toBe("unpairing"));
    const rotated = wire();
    f.response.resolve(Response.json(rotated));
    await Promise.all([wake, unpair]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await request.mock.calls[1][0].json()).toEqual({ token: rotated.access_token });
    expect((await f.background.status()).state).toBe("unpaired");
    expect(f.fake.rows()[extensionCredentialKey]).toBeUndefined();
    expect(vi.mocked(f.ports.transport.coordinate!).mock.calls.map(([input]) => input.reason)).toEqual(["unpair"]);
  });

  it("honors server revocation of the replacement without trying a second refresh", async () => {
    const f = backgroundFixture("paired-idle");
    f.setTime(start + 3_600_000);
    vi.mocked(f.ports.transport.coordinate!).mockResolvedValue({ outcome: "invalid-credential" });
    await f.background.boot();
    await f.alarm("connector-work");
    expect((await f.background.status()).state).toBe("revoked");
    expect(f.fake.rows()[extensionCredentialKey]).toBeUndefined();
    expect(f.ports.transport.request).toHaveBeenCalledTimes(1);
  });
});
