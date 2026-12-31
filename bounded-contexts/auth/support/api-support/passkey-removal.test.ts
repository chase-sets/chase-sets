import {
  createTestApp,
  createTestEventStoreContext,
  useMockReset,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES } from "../../features/sign-in/api/password-change";
import { createAuthServicesFake } from "../auth-support/test-support";
import { registerPasskeyRoutes } from "./passkey-routes";
import type { AuthApiEnv } from "./support";

const { store, identity } = vi.hoisted(() => ({
  store: {
    consumeAccountSelectionTokensForUser: vi.fn(),
    listOtherLiveSessionIds: vi.fn(),
    listPasskeyCredentials: vi.fn(),
    otherWaysToSignIn: vi.fn(),
    removePasskeyCredential: vi.fn(),
  },
  identity: {
    disablePasskeySignIn: vi.fn(),
    readContactProof: vi.fn(),
    registerPasskeyCredential: vi.fn(),
    resolveSocialLoginSubject: vi.fn(),
  },
}));

vi.mock("../auth-support/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-support/store")>()),
  ...(await import("../auth-support/test-support")).signInEvidenceFake,
  ...store,
}));
vi.mock("@chase-sets/identity/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => identity,
}));

const ORIGIN = "https://marketplace.chasesets.test";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function signedIn(overrides: Partial<ResolvedActor> = {}): ResolvedActor {
  return {
    sessionId: "ses_this_browser",
    sessionProvenance: "auth-session",
    tenantId: "tnt_identity",
    userId: "usr_owner",
    accountId: "acc_test",
    membershipId: "mbr_test",
    roleKey: "owner",
    permissions: ["security.manage"],
    authenticatedAt: minutesAgo(1),
    ...overrides,
  };
}

function build(actor: ResolvedActor | null) {
  const services = createAuthServicesFake();
  const app = createTestApp<AuthApiEnv>({
    actor,
    context: createTestEventStoreContext(signedIn()),
    routes: (routes) => registerPasskeyRoutes(routes, services),
  });
  const remove = (headers: Record<string, string> = {}) =>
    app.request(`${ORIGIN}/passkeys/crd_phone/remove`, {
      method: "POST",
      headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", ...headers },
    });
  return { services, remove, list: () => app.request(`${ORIGIN}/passkeys`) };
}

function expectNothingRemoved(services: ReturnType<typeof build>["services"]) {
  expect(store.removePasskeyCredential).not.toHaveBeenCalled();
  expect(store.consumeAccountSelectionTokensForUser).not.toHaveBeenCalled();
  expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  expect(identity.disablePasskeySignIn).not.toHaveBeenCalled();
}

useMockReset(...Object.values(store), ...Object.values(identity));

beforeEach(() => {
  store.listOtherLiveSessionIds.mockResolvedValue([]);
  store.listPasskeyCredentials.mockResolvedValue([]);
  store.otherWaysToSignIn.mockResolvedValue(["password"]);
  store.removePasskeyCredential.mockResolvedValue("removed");
  identity.disablePasskeySignIn.mockResolvedValue({ ok: true });
  identity.readContactProof.mockResolvedValue({ proven: true, contactMethods: [] });
});

const notThePerson = [
  { name: "a guest", actor: { sessionId: "guest:tok_1", sessionProvenance: "guest-checkout" } },
  { name: "a linked agent", actor: { sessionId: "ucp:lpa_1", sessionProvenance: "linked-platform" } },
  {
    name: "an agent grant on the person's own session",
    actor: { agentGrant: {} as ResolvedActor["agentGrant"] },
  },
  { name: "a session of unknown origin", actor: { sessionProvenance: undefined } },
] satisfies readonly { name: string; actor: Partial<ResolvedActor> }[];

describe("GET /passkeys", () => {
  it("names no credential, key or counter", async () => {
    store.listPasskeyCredentials.mockResolvedValue([
      {
        credential_id: "crd_phone",
        external_credential_id: "external",
        public_key: "key",
        sign_count: 3,
        created_at: new Date("2026-11-01T10:00:00Z"),
        updated_at: new Date("2026-11-01T10:00:00Z"),
      },
    ]);
    const response = await build(signedIn({ authenticatedAt: minutesAgo(600) })).list();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      items: [{ id: "crd_phone", addedAt: "2026-11-01T10:00:00.000Z", lastUsedAt: null }],
      otherWays: ["password"],
      canRemove: true,
    });
  });

  it.each(notThePerson)("refuses $name", async ({ actor }) => {
    const response = await build(signedIn(actor)).list();
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "session_required" } });
    expect(store.listPasskeyCredentials).not.toHaveBeenCalled();
  });

  it("refuses somebody who is not signed in", async () => {
    expect((await build(null).list()).status).toBe(401);
  });
});

describe("POST /passkeys/:id/remove", () => {
  it("removes it for the person signed in and ends only their other sessions", async () => {
    store.listOtherLiveSessionIds.mockResolvedValue(["ses_phone", "ses_laptop"]);
    const { services, remove } = build(signedIn());

    const response = await remove();

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ endedSessionCount: 2 });
    expect(store.removePasskeyCredential).toHaveBeenCalledWith(expect.anything(), {
      userId: "usr_owner",
      credentialId: "crd_phone",
      hasSocialLogin: false,
      switchedOff: [],
    });
    expect(store.listOtherLiveSessionIds).toHaveBeenCalledWith(services.db, {
      userId: "usr_owner",
      keepSessionId: "ses_this_browser",
    });
    expect(vi.mocked(services.sessions.commandHandler).mock.calls.map(([input]) => input.streamId)).toEqual([
      "auth.session-ses_phone",
      "auth.session-ses_laptop",
    ]);
  });

  it("says why the only way to sign in stays, and ends nothing", async () => {
    store.removePasskeyCredential.mockResolvedValue("only-way");
    const { services, remove } = build(signedIn());

    const response = await remove();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "last_sign_in_method",
        message:
          "This passkey is the only way you can sign in. Set a password, add another passkey, or sign in once with an email link first.",
      },
    });
    expect(store.consumeAccountSelectionTokensForUser).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
    expect(identity.disablePasskeySignIn).not.toHaveBeenCalled();
  });

  it.each([
    { name: "too old", authenticatedAt: minutesAgo(PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES + 1) },
    { name: "unknown", authenticatedAt: null },
    { name: "in the future", authenticatedAt: minutesAgo(-5) },
  ])("refuses a sign-in that is $name", async ({ authenticatedAt }) => {
    const { services, remove } = build(signedIn({ authenticatedAt }));
    const response = await remove();
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "recent_sign_in_required" } });
    expectNothingRemoved(services);
  });

  it.each(notThePerson)("refuses $name", async ({ actor }) => {
    const { services, remove } = build(signedIn(actor));
    const response = await remove();
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "session_required" } });
    expectNothingRemoved(services);
  });

  it("refuses somebody who is not signed in", async () => {
    const { services, remove } = build(null);
    expect((await remove()).status).toBe(401);
    expectNothingRemoved(services);
  });

  it.each<{ name: string; headers: Record<string, string> }>([
    { name: "another origin", headers: { Origin: "https://evil.example" } },
    { name: "an opaque origin", headers: { Origin: "null" } },
    { name: "no origin", headers: { Origin: "" } },
    { name: "a cross-site fetch", headers: { "Sec-Fetch-Site": "cross-site" } },
  ])("refuses $name", async ({ headers }) => {
    const { services, remove } = build(signedIn());
    const response = await remove(headers);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "cross_site_request" } });
    expectNothingRemoved(services);
  });
});
