import {
  createAnonymousTestActor,
  createInternalSystemTestActor,
  createTestApp,
  createTestEventStoreContext,
  useMockReset,
} from "@chase-sets/bounded-context-runtime/test-support";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthServices } from "../runtime-support/services";
import { registerPasswordRoutes } from "./password-routes";
import type { AuthApiEnv } from "./support";

const {
  mockConsumeAccountSelectionToken,
  mockGetPasswordCredentialByUserId,
  mockRevokeSession,
  mockStartInteractiveAuth,
  mockUpgradePasswordCredentialHash,
} = vi.hoisted(() => ({
  mockConsumeAccountSelectionToken: vi.fn(),
  mockGetPasswordCredentialByUserId: vi.fn(),
  mockRevokeSession: vi.fn(),
  mockStartInteractiveAuth: vi.fn(),
  mockUpgradePasswordCredentialHash: vi.fn(),
}));

vi.mock("../../features/sign-in/read-model/attempt-counts", async () => ({
  ...(await import("../auth-support/test-support")).attemptCountsFake,
}));
vi.mock("../auth-support/store", async () => ({
  ...(await import("../auth-support/test-support")).signInEvidenceFake,
  consumeAccountSelectionToken: mockConsumeAccountSelectionToken,
  getPasswordCredentialByUserId: mockGetPasswordCredentialByUserId,
  upgradePasswordCredentialHash: mockUpgradePasswordCredentialHash,
}));

vi.mock("@chase-sets/identity/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => ({ readContactProof: async () => ({ proven: true, contactMethods: [] }) }),
}));
vi.mock("../runtime-support/services", () => ({
  revokeSession: mockRevokeSession,
  startInteractiveAuth: mockStartInteractiveAuth,
}));

function buildApp(services: unknown) {
  return createTestApp<AuthApiEnv>({
    actor: createAnonymousTestActor(),
    context: createTestEventStoreContext(
      createInternalSystemTestActor({
        userId: "usr_test",
        accountId: "acc_test",
      }),
      {
        tenantId: "ten_test",
        trace: {},
      },
    ),
    routes: (app) => {
      registerPasswordRoutes(app, services as AuthServices);
    },
  });
}

function createServices() {
  return {
    db: {
      query: vi.fn(async (_sql: string, _params?: readonly unknown[]) => ({ rows: [] })),
    },
    auth: {
      hashSecret: vi.fn((value: string) => `hashed:${value}`),
      verifyPassword: vi.fn<AuthServices["auth"]["verifyPassword"]>(async () => ({ valid: true })),
    },
    identity: {
      normalizeEmail: vi.fn((value: string) => value.trim().toLowerCase()),
      getUserByEmail: vi.fn(
        async () => ({ user_id: "usr_existing", status: "active" }) as { user_id: string; status: string } | null,
      ),
    },
  };
}

function signInRequest(app: ReturnType<typeof buildApp>, body: unknown, forwardedFor: string) {
  return app.request("/password-sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": forwardedFor },
    body: JSON.stringify(body),
  });
}

useMockReset(
  mockConsumeAccountSelectionToken,
  mockGetPasswordCredentialByUserId,
  mockRevokeSession,
  mockStartInteractiveAuth,
  mockUpgradePasswordCredentialHash,
);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("password auth routes", () => {
  it("signs in with a matching email and password", async () => {
    const services = createServices();
    mockGetPasswordCredentialByUserId.mockResolvedValue({
      credential_id: "pwd_1",
      user_id: "usr_existing",
      secret_hash: "hash_correct",
    });
    mockStartInteractiveAuth.mockResolvedValue({
      type: "session-started",
      userId: "usr_existing",
      sessionId: "ses_1",
      sessionToken: "session_token",
      session: { session_id: "ses_1", expires_at: new Date(Date.now() + 60_000).toISOString() },
      memberships: [],
    });
    const app = buildApp(services);

    const response = await signInRequest(
      app,
      { email: "Buyer@Example.com", password: "correct-horse" },
      "203.0.113.60",
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      type: "session-started",
      sessionToken: "session_token",
    });
    expect(services.identity.getUserByEmail).toHaveBeenCalledWith("buyer@example.com");
    expect(mockGetPasswordCredentialByUserId).toHaveBeenCalledWith(services.db, "usr_existing");
    expect(services.auth.verifyPassword).toHaveBeenCalledWith("correct-horse", "hash_correct");
    expect(mockUpgradePasswordCredentialHash).not.toHaveBeenCalled();
    expect(mockStartInteractiveAuth).toHaveBeenCalledWith(
      services,
      expect.objectContaining({
        userId: "usr_existing",
        authenticationMethod: "password",
      }),
    );
  });

  it("rejects sign-in for an email with no account, without starting a session", async () => {
    const services = createServices();
    services.identity.getUserByEmail = vi.fn(async () => null);
    const app = buildApp(services);

    const response = await signInRequest(app, { email: "nobody@example.com", password: "whatever" }, "203.0.113.61");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Invalid email or password." });
    expect(mockGetPasswordCredentialByUserId).not.toHaveBeenCalled();
    expect(mockStartInteractiveAuth).not.toHaveBeenCalled();
  });

  it("verifies a password once for an unknown email", async () => {
    const services = createServices();
    services.identity.getUserByEmail.mockResolvedValue(null);
    const app = buildApp(services);

    const response = await signInRequest(app, { email: "missing@example.test", password: "whatever" }, "203.0.113.64");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Invalid email or password." });
    expect(services.auth.verifyPassword).toHaveBeenCalledExactlyOnceWith("whatever", null);
  });

  it("rejects sign-in for a wrong password with the same generic error, without starting a session", async () => {
    const services = createServices();
    mockGetPasswordCredentialByUserId.mockResolvedValue({
      credential_id: "pwd_1",
      user_id: "usr_existing",
      secret_hash: "hash_correct",
    });
    services.auth.verifyPassword = vi.fn(async () => ({ valid: false }));
    const app = buildApp(services);

    const response = await signInRequest(app, { email: "buyer@example.com", password: "wrong" }, "203.0.113.62");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Invalid email or password." });
    expect(services.auth.verifyPassword).toHaveBeenCalledExactlyOnceWith("wrong", "hash_correct");
    expect(mockStartInteractiveAuth).not.toHaveBeenCalled();
    expect(mockUpgradePasswordCredentialHash).not.toHaveBeenCalled();
  });

  it("rejects sign-in when the user has no password credential on file", async () => {
    const services = createServices();
    mockGetPasswordCredentialByUserId.mockResolvedValue(null);
    const app = buildApp(services);

    const response = await signInRequest(app, { email: "buyer@example.com", password: "whatever" }, "203.0.113.63");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Invalid email or password." });
    expect(services.auth.verifyPassword).toHaveBeenCalledExactlyOnceWith("whatever", null);
    expect(mockStartInteractiveAuth).not.toHaveBeenCalled();
  });

  it("persists the upgraded hash when verify returns a rehash (transparent migration)", async () => {
    const services = createServices();
    mockGetPasswordCredentialByUserId.mockResolvedValue({
      credential_id: "pwd_1",
      user_id: "usr_existing",
      secret_hash: "a".repeat(64),
    });
    services.auth.verifyPassword = vi.fn(async () => ({
      valid: true,
      upgradedHash: "scrypt$N=32768,r=8,p=1$c2FsdA==$aGFzaA==",
    }));
    mockStartInteractiveAuth.mockResolvedValue({ type: "session-started", sessionToken: "session_token" });
    const app = buildApp(services);

    const response = await signInRequest(
      app,
      { email: "buyer@example.com", password: "correct-horse" },
      "203.0.113.70",
    );

    expect(response.status).toBe(200);
    expect(mockUpgradePasswordCredentialHash).toHaveBeenCalledWith(services.db, {
      credentialId: "pwd_1",
      verifiedHash: "a".repeat(64),
      upgradedHash: "scrypt$N=32768,r=8,p=1$c2FsdA==$aGFzaA==",
    });
    expect(mockStartInteractiveAuth).toHaveBeenCalled();
  });

  it.each([
    {
      started: { type: "session-started", sessionId: "ses_old_password", sessionToken: "session_token" },
      undone: () =>
        expect(mockRevokeSession).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ sessionId: "ses_old_password" }),
        ),
    },
    {
      started: { type: "account-selection-required", selectionToken: "acct_old_password" },
      undone: () =>
        expect(mockConsumeAccountSelectionToken).toHaveBeenCalledWith(expect.anything(), "hashed:acct_old_password"),
    },
  ])("undoes a $started.type sign-in whose password was changed meanwhile", async ({ started, undone }) => {
    const services = createServices();
    mockGetPasswordCredentialByUserId
      .mockResolvedValueOnce({ credential_id: "pwd_1", user_id: "usr_existing", secret_hash: "hash_old" })
      .mockResolvedValueOnce({ credential_id: "pwd_1", user_id: "usr_existing", secret_hash: "hash_new" });
    services.auth.verifyPassword.mockImplementation(async (_password, hash) => ({ valid: hash === "hash_old" }));
    mockStartInteractiveAuth.mockResolvedValue(started);

    const response = await signInRequest(
      buildApp(services),
      { email: "buyer@example.com", password: "old password" },
      "203.0.113.71",
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "Invalid email or password." });
    undone();
  });

  it("rate limits failed password verification per identifier and per IP", async () => {
    const services = createServices();
    services.identity.getUserByEmail = vi.fn(async () => null);
    const app = buildApp(services);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await signInRequest(
        app,
        { email: "locked@example.test", password: "wrong" },
        `203.0.113.${90 + attempt}`,
      );
      expect(response.status).toBe(401);
    }

    const identifierLimited = await signInRequest(
      app,
      { email: "locked@example.test", password: "wrong" },
      "203.0.113.96",
    );
    expect(identifierLimited.status).toBe(429);
    await expect(identifierLimited.json()).resolves.toMatchObject({
      error: { code: "rate_limited", surface: "auth.sign-in.identifier-failures" },
    });

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await signInRequest(
        app,
        { email: `unknown-${attempt}@example.test`, password: "wrong" },
        "203.0.113.100",
      );
      expect(response.status).toBe(401);
    }

    const ipLimited = await signInRequest(app, { email: "unknown-6@example.test", password: "wrong" }, "203.0.113.100");
    expect(ipLimited.status).toBe(429);
    await expect(ipLimited.json()).resolves.toMatchObject({
      error: { code: "rate_limited", surface: "auth.sign-in.ip-failures" },
    });
    expect(services.auth.verifyPassword).toHaveBeenCalledTimes(10);
    expect(mockStartInteractiveAuth).not.toHaveBeenCalled();
  });

  it("checks no more passwords than the limit when guesses arrive together", async () => {
    const services = createServices();
    services.auth.verifyPassword.mockResolvedValue({ valid: false });
    const app = buildApp(services);

    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, guess) =>
        signInRequest(app, { email: "together@example.test", password: `guess ${guess}` }, `198.51.100.${guess + 1}`),
      ),
    );

    expect(responses.filter((response) => response.status === 401)).toHaveLength(5);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(15);
    expect(services.auth.verifyPassword).toHaveBeenCalledTimes(5);
  });

  it("does not use up attempts with the right password", async () => {
    const services = createServices();
    mockGetPasswordCredentialByUserId.mockResolvedValue({
      credential_id: "pwd_1",
      user_id: "usr_existing",
      secret_hash: "hash_correct",
    });
    mockStartInteractiveAuth.mockResolvedValue({ type: "session-started", sessionId: "ses_1" });
    const app = buildApp(services);
    const signIn = () => signInRequest(app, { email: "often@example.test", password: "right" }, "198.51.100.40");

    for (let attempt = 1; attempt <= 8; attempt += 1) expect((await signIn()).status).toBe(200);
  });

  it("does not use up attempts when the check itself fails", async () => {
    const services = createServices();
    const app = buildApp(services);
    const signIn = () => signInRequest(app, { email: "outage@example.test", password: "any" }, "198.51.100.41");

    services.identity.getUserByEmail.mockRejectedValue(new Error("synthetic outage"));
    for (let attempt = 1; attempt <= 8; attempt += 1) expect((await signIn()).status).toBe(500);

    services.identity.getUserByEmail.mockResolvedValue(null);
    expect((await signIn()).status).toBe(401);
  });
});
