import {
  createTestApp,
  createTestEventStoreContext,
  useMockReset,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES } from "../../features/sign-in/api/password-change";
import { SessionRefusalError } from "../../features/sessions/domain/domain";
import { createAuthServicesFake } from "../auth-support/test-support";
import { registerPasswordRoutes } from "./password-routes";
import type { AuthApiEnv } from "./support";

const { store, enablePasswordCredential } = vi.hoisted(() => ({
  store: {
    consumeAccountSelectionTokensForUser: vi.fn(),
    listOtherLiveSessionIds: vi.fn(),
    readPasswordCredentialForChange: vi.fn(),
    replacePasswordCredential: vi.fn(),
  },
  enablePasswordCredential: vi.fn(),
}));

vi.mock("../../features/sign-in/read-model/attempt-counts", async () => ({
  ...(await import("../auth-support/test-support")).attemptCountsFake,
}));
vi.mock("../auth-support/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-support/store")>()),
  ...(await import("../auth-support/test-support")).signInEvidenceFake,
  ...store,
}));
vi.mock("@chase-sets/identity/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => ({
    enablePasswordCredential,
    readContactProof: async () => ({ proven: true, contactMethods: [] }),
  }),
}));

const ORIGIN = "https://marketplace.chasesets.test";
const OLD = "old password";
const NEW = "a new password";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** The limiter counts per person and per address, so each test signs in someone new from somewhere new. */
let person = 0;
let address = "";

function signedIn(overrides: Partial<ResolvedActor> = {}): ResolvedActor {
  return {
    sessionId: "ses_this_browser",
    sessionProvenance: "auth-session",
    tenantId: "tnt_identity",
    userId: `usr_password_${person}`,
    accountId: "acc_test",
    membershipId: "mbr_test",
    roleKey: "owner",
    permissions: ["security.manage"],
    authenticatedAt: minutesAgo(60),
    ...overrides,
  };
}

const recently = () => ({ authenticatedAt: minutesAgo(1) });

function storedPassword(overrides: Record<string, unknown> = {}) {
  store.readPasswordCredentialForChange.mockResolvedValue({
    credential_id: "crd_password",
    secret_hash: `password:${OLD}`,
    recently_written: false,
    ...overrides,
  });
}

function build(actor: ResolvedActor | null) {
  const services = createAuthServicesFake({
    auth: { verifyPassword: vi.fn(async (value: string, hash: string) => ({ valid: hash === `password:${value}` })) },
  });
  const app = createTestApp<AuthApiEnv>({
    actor,
    context: createTestEventStoreContext(signedIn()),
    routes: (routes) => registerPasswordRoutes(routes, services),
  });
  const send = (body: unknown, headers: Record<string, string> = {}) =>
    app.request(`${ORIGIN}/password`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        "x-forwarded-for": address,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  return { services, send };
}

function endedSessions(services: ReturnType<typeof build>["services"]) {
  return vi.mocked(services.sessions.commandHandler).mock.calls.map(([input]) => [input.streamId, input.command.type]);
}

function expectNothingChanged(services: ReturnType<typeof build>["services"]) {
  expect(store.replacePasswordCredential).not.toHaveBeenCalled();
  expect(store.consumeAccountSelectionTokensForUser).not.toHaveBeenCalled();
  expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  expect(enablePasswordCredential).not.toHaveBeenCalled();
}

useMockReset(...Object.values(store), enablePasswordCredential);

beforeEach(() => {
  person += 1;
  address = `198.51.100.${person}`;
  store.readPasswordCredentialForChange.mockResolvedValue(null);
  store.replacePasswordCredential.mockResolvedValue(true);
  store.listOtherLiveSessionIds.mockResolvedValue([]);
  enablePasswordCredential.mockResolvedValue({ ok: true });
});

describe("POST /password", () => {
  it("changes the password with the current one and ends only the other sessions", async () => {
    storedPassword();
    store.listOtherLiveSessionIds.mockResolvedValue(["ses_phone", "ses_laptop"]);
    const { services, send } = build(signedIn());

    const response = await send({ currentPassword: OLD, newPassword: NEW });

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ endedSessionCount: 2 });
    expect(store.replacePasswordCredential).toHaveBeenCalledWith(expect.anything(), {
      userId: signedIn().userId,
      verifiedHash: `password:${OLD}`,
      credentialId: "crd_password",
      secretHash: `password:${NEW}`,
      signedInAt: expect.any(String),
    });
    expect(store.listOtherLiveSessionIds).toHaveBeenCalledWith(services.db, {
      userId: signedIn().userId,
      keepSessionId: "ses_this_browser",
    });
    expect(endedSessions(services)).toEqual([
      ["auth.session-ses_phone", "RevokeSession"],
      ["auth.session-ses_laptop", "RevokeSession"],
    ]);
    expect(store.consumeAccountSelectionTokensForUser).toHaveBeenCalledWith(services.db, signedIn().userId, undefined);
    expect(enablePasswordCredential).toHaveBeenCalledWith({
      userId: signedIn().userId,
      credentialId: "crd_password",
    });
  });

  it("sets a first password, or replaces a forgotten one, right after signing in", async () => {
    const first = await build(signedIn(recently())).send({ newPassword: NEW });
    expect(first.status).toBe(200);
    expect(store.replacePasswordCredential).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ verifiedHash: null, credentialId: expect.stringMatching(/^crd_/) }),
    );

    storedPassword();
    const forgotten = await build(signedIn(recently())).send({ currentPassword: "", newPassword: NEW });
    expect(forgotten.status).toBe(200);
    expect(store.replacePasswordCredential).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ verifiedHash: `password:${OLD}`, credentialId: "crd_password" }),
    );
  });

  it("refuses a wrong current password even right after signing in", async () => {
    storedPassword();
    const { services, send } = build(signedIn(recently()));

    const response = await send({ currentPassword: "a guess", newPassword: NEW });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: { code: "current_password_incorrect", message: "That isn't your current password." },
    });
    expectNothingChanged(services);
  });

  it.each([
    { name: "too old", authenticatedAt: () => minutesAgo(PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES + 1) },
    { name: "unknown", authenticatedAt: () => null },
    { name: "in the future", authenticatedAt: () => minutesAgo(-5) },
  ])("refuses a sign-in that is $name in place of the current password", async ({ authenticatedAt }) => {
    const { services, send } = build(signedIn({ authenticatedAt: authenticatedAt() }));

    const none = await send({ newPassword: NEW });
    expect(none.status).toBe(403);
    await expect(none.json()).resolves.toMatchObject({ error: { code: "recent_sign_in_required" } });

    storedPassword();
    const left = await send({ newPassword: NEW });
    expect(left.status).toBe(403);
    await expect(left.json()).resolves.toMatchObject({ error: { code: "current_password_required" } });
    expectNothingChanged(services);
  });

  it.each([
    {
      name: "a guest",
      actor: () => signedIn({ ...recently(), sessionId: "guest:tok_1", sessionProvenance: "guest-checkout" }),
    },
    {
      name: "a linked agent",
      actor: () => signedIn({ ...recently(), sessionId: "ucp:lpa_1", sessionProvenance: "linked-platform" }),
    },
    {
      name: "an agent grant on the person's own session",
      actor: () => signedIn({ ...recently(), agentGrant: {} as ResolvedActor["agentGrant"] }),
    },
    { name: "a session of unknown origin", actor: () => signedIn({ ...recently(), sessionProvenance: undefined }) },
  ])("refuses $name", async ({ actor }) => {
    storedPassword();
    const { services, send } = build(actor());

    const response = await send({ currentPassword: OLD, newPassword: NEW });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "session_required" } });
    expect(store.readPasswordCredentialForChange).not.toHaveBeenCalled();
    expectNothingChanged(services);
  });

  it("refuses somebody who is not signed in", async () => {
    const { services, send } = build(null);
    const response = await send({ currentPassword: OLD, newPassword: NEW });
    expect(response.status).toBe(401);
    expectNothingChanged(services);
  });

  it.each<{ name: string; headers: Record<string, string> }>([
    { name: "another origin", headers: { Origin: "https://evil.example" } },
    { name: "an opaque origin", headers: { Origin: "null" } },
    { name: "no origin", headers: { Origin: "" } },
    { name: "a cross-site fetch", headers: { "Sec-Fetch-Site": "cross-site" } },
  ])("refuses a post from $name before reading it", async ({ headers }) => {
    storedPassword();
    const { services, send } = build(signedIn(recently()));

    const response = await send({ currentPassword: OLD, newPassword: NEW }, headers);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "cross_site_request" } });
    expect(store.readPasswordCredentialForChange).not.toHaveBeenCalled();
    expectNothingChanged(services);
  });

  it.each([
    { body: { currentPassword: OLD, newPassword: "" }, code: "new_password_required" },
    { body: { currentPassword: OLD }, code: "new_password_required" },
    { body: { currentPassword: OLD, newPassword: ["a", "list"] }, code: "new_password_required" },
    { body: { currentPassword: OLD, newPassword: OLD }, code: "new_password_unchanged" },
    { body: { currentPassword: OLD, newPassword: "elevenchars" }, code: "password_too_short" },
    { body: { currentPassword: OLD, newPassword: "Password1234" }, code: "password_too_common" },
  ])("refuses a new password that is not one: $code", async ({ body, code }) => {
    storedPassword();
    const { services, send } = build(signedIn());

    const response = await send(body);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
    expectNothingChanged(services);
  });

  it("takes a stored password that is shorter than a new one may be", async () => {
    storedPassword({ secret_hash: "password:short" });
    const response = await build(signedIn()).send({ currentPassword: "short", newPassword: NEW });
    expect(response.status).toBe(200);
  });

  it("limits wrong current passwords per person and per address, before checking another", async () => {
    storedPassword();
    const { services, send } = build(signedIn());
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await send(
        { currentPassword: "a guess", newPassword: NEW },
        { "x-forwarded-for": `203.0.113.${attempt}` },
      );
      expect(response.status).toBe(403);
    }
    const checks = vi.mocked(services.auth.verifyPassword).mock.calls.length;

    const limited = await send({ currentPassword: OLD, newPassword: NEW }, { "x-forwarded-for": "203.0.113.9" });

    expect(limited.status).toBe(429);
    await expect(limited.json()).resolves.toMatchObject({
      error: { code: "rate_limited", surface: "auth.password-change.user-failures" },
    });
    expect(services.auth.verifyPassword).toHaveBeenCalledTimes(checks);
    expectNothingChanged(services);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await build(signedIn({ userId: `usr_shared_address_${attempt}` })).send({
        currentPassword: "a guess",
        newPassword: NEW,
      });
    }
    const sameAddress = await build(signedIn({ userId: "usr_shared_address_6" })).send({
      currentPassword: OLD,
      newPassword: NEW,
    });
    expect(sameAddress.status).toBe(429);
    await expect(sameAddress.json()).resolves.toMatchObject({
      error: { surface: "auth.password-change.ip-failures" },
    });
  });

  it("refuses when the password changed between checking it and replacing it", async () => {
    storedPassword();
    store.replacePasswordCredential.mockResolvedValue(false);
    const { services, send } = build(signedIn());

    const response = await send({ currentPassword: OLD, newPassword: NEW });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "password_change_conflict" } });
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
    expect(enablePasswordCredential).not.toHaveBeenCalled();
  });

  it("finishes a repeated change without writing the password again", async () => {
    storedPassword({ secret_hash: `password:${NEW}`, recently_written: true });
    store.listOtherLiveSessionIds.mockResolvedValue(["ses_left_over"]);
    const { services, send } = build(signedIn());

    const response = await send({ currentPassword: OLD, newPassword: NEW });

    expect(response.status).toBe(200);
    expect(store.replacePasswordCredential).not.toHaveBeenCalled();
    expect(endedSessions(services)).toEqual([["auth.session-ses_left_over", "RevokeSession"]]);
    expect(enablePasswordCredential).toHaveBeenCalledTimes(1);
  });

  it("does not test the new password against an older one", async () => {
    storedPassword();
    const { services, send } = build(signedIn());

    const response = await send({ currentPassword: "a guess", newPassword: OLD });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "current_password_incorrect" } });
    expect(services.auth.verifyPassword).toHaveBeenCalledExactlyOnceWith("a guess", `password:${OLD}`);
  });

  it("tries every session before reporting one that could not end", async () => {
    storedPassword();
    store.listOtherLiveSessionIds.mockResolvedValue(["ses_expired", "ses_broken", "ses_phone"]);
    const { services, send } = build(signedIn());
    vi.mocked(services.sessions.commandHandler).mockImplementation(async (input) => {
      if (input.streamId.endsWith("ses_expired")) throw new SessionRefusalError("not-active", "Session is not active.");
      if (input.streamId.endsWith("ses_broken")) throw new Error("store unavailable");
      return { version: 2, state: { status: "revoked" } } as never;
    });

    const response = await send({ currentPassword: OLD, newPassword: NEW });

    expect(response.status).toBe(500);
    expect(endedSessions(services).map(([streamId]) => streamId)).toEqual([
      "auth.session-ses_expired",
      "auth.session-ses_broken",
      "auth.session-ses_phone",
    ]);
  });
});
