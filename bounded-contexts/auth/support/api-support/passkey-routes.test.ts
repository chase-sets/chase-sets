import {
  createAnonymousTestActor,
  createInternalSystemTestActor,
  createTestApp,
  createTestEventStoreContext,
  useMockReset,
} from "@chase-sets/bounded-context-runtime/test-support";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import {
  AFFIRMED_REGISTRATION_CONSENT_SUBMISSION,
  SERVER_MINTED_REGISTRATION_CONSENT_SUBMISSION,
  withRegistrationConsentResolution,
} from "./registration-consent-test-support";
import {
  CHASE_SETS_COMMIT_RECEIPT_HEADER,
  decodeCommitReceipt,
  type SourceCommitPosition,
} from "@chase-sets/http/responses";
import { ROLE_PERMISSIONS, type ResolvedActor } from "@chase-sets/auth-context";
import { createAuthServicesFake, queuedEmails } from "../auth-support/test-support";
import type { AuthServices } from "../runtime-support/services";
import { passkeyMatchesChallengeUser, registerPasskeyRoutes, resolvePasskeyRegistrationUserId } from "./passkey-routes";
import type { AuthApiEnv } from "./support";

const {
  mockCreateIdentityAuthRequestClient,
  mockCreatePersonalIdentity,
  mockRegisterPasskeyCredential,
  mockVerifyAuthenticationResponse,
  mockVerifyRegistrationResponse,
} = vi.hoisted(() => ({
  mockCreateIdentityAuthRequestClient: vi.fn(),
  mockCreatePersonalIdentity: vi.fn(),
  mockRegisterPasskeyCredential: vi.fn(),
  mockVerifyAuthenticationResponse: vi.fn(),
  mockVerifyRegistrationResponse: vi.fn(),
}));

vi.mock("../../features/sign-in/read-model/attempt-counts", async () => ({
  ...(await import("../auth-support/test-support")).attemptCountsFake,
}));
vi.mock("../auth-support/store", async (original) => ({
  ...(await original<typeof import("../auth-support/store")>()),
  ...(await import("../auth-support/test-support")).signInEvidenceFake,
}));

vi.mock("@chase-sets/identity/server", async () => {
  const actual = await vi.importActual<typeof import("@chase-sets/identity/server")>("@chase-sets/identity/server");
  return {
    ...actual,
    createIdentityAuthRequestClient: (...args: readonly unknown[]) =>
      withRegistrationConsentResolution(mockCreateIdentityAuthRequestClient(...args) ?? {}),
  };
});

vi.mock("@simplewebauthn/server", () => ({
  verifyAuthenticationResponse: mockVerifyAuthenticationResponse,
  verifyRegistrationResponse: mockVerifyRegistrationResponse,
}));

function buildApp(services: AuthServices, actor: ResolvedActor | null = createAnonymousTestActor()) {
  return createTestApp<AuthApiEnv>({
    actor,
    context: createTestEventStoreContext(createInternalSystemTestActor(), {
      tenantId: "ten_test",
      trace: { traceId: "trc_test" as never },
    }),
    routes: (app) => {
      registerPasskeyRoutes(app, services);
      app.onError(errorHandler);
    },
  });
}

function createServices() {
  const accounts = new Map<string, string>();
  const db = {
    query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("INSERT INTO auth_identity_accounts")) {
        if (!accounts.has(String(params[0]))) accounts.set(String(params[0]), "active");
      }
      if (sql.includes("SELECT account_id FROM auth_identity_accounts")) {
        return {
          rows: (params[0] as readonly string[])
            .filter((accountId) => accounts.get(accountId) === "active")
            .map((account_id) => ({ account_id })),
        };
      }
      return { rows: [] };
    }),
  };

  return createAuthServicesFake({
    db,
    auth: {
      issueChallenge: vi.fn(() => "challenge_value"),
      issueOpaqueToken: vi.fn(() => "session_token"),
      hashSecret: vi.fn((value: string) => `hashed:${value}`),
    },
    identity: {
      normalizeEmail: vi.fn((value: string) => value.trim().toLowerCase()),
      getUserByEmail: vi.fn(async () => null),
      findPendingInvitationByEmail: vi.fn(async () => null),
      listActiveMembershipsForUser: vi.fn(async () => [
        {
          membershipId: "mbr_1",
          accountId: "acc_new",
          roleKey: "owner",
          status: "active",
          rolePermissions: ROLE_PERMISSIONS.owner,
        },
      ]),
    },
    sessions: {
      getSession: vi.fn(async (sessionId: string) => ({
        session_id: sessionId,
        user_id: "usr_new",
        account_id: "acc_new",
        available_account_ids: ["acc_new"],
        authentication_method: "passkey",
        status: "active",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        updated_at: new Date().toISOString(),
      })),
    },
  });
}

function withCommandReceipt<T extends object>(body: T, source: SourceCommitPosition): T {
  Object.defineProperty(body, "commandReceipt", {
    value: {
      mode: "eventual",
      commitEventIds: source.eventIds,
      commitPositions: [source],
    },
    enumerable: false,
  });
  return body;
}

useMockReset(
  mockCreateIdentityAuthRequestClient,
  mockCreatePersonalIdentity,
  mockRegisterPasskeyCredential,
  mockVerifyAuthenticationResponse,
  mockVerifyRegistrationResponse,
);

const registrationResponse = JSON.stringify({
  id: "external_credential",
  rawId: "external_credential",
  type: "public-key",
  response: {
    clientDataJSON: "e30",
    attestationObject: "attestation",
    transports: ["internal"],
  },
  clientExtensionResults: {},
});

const authenticationResponse = JSON.stringify({
  id: "external_credential",
  rawId: "external_credential",
  type: "public-key",
  response: {
    clientDataJSON: "e30",
    authenticatorData: "authenticator_data",
    signature: "signature",
  },
  clientExtensionResults: {},
});

function mockVerifiedRegistration() {
  mockVerifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: {
        id: "external_credential",
        publicKey: new Uint8Array([1, 2, 3]),
        counter: 7,
      },
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    },
  });
}

function mockVerifiedAuthentication() {
  mockVerifyAuthenticationResponse.mockResolvedValue({
    verified: true,
    authenticationInfo: {
      credentialID: "external_credential",
      newCounter: 8,
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    },
  });
}

describe("passkey route security", () => {
  const consentRejections = [
    {
      code: "registration_consent_not_server_minted",
      reason: "absent",
      message: "A server-minted registration consent resolution is required.",
    },
    {
      code: "registration_consent_expired",
      reason: "superseded",
      message: "The registration consent resolution no longer matches the current required bundle.",
    },
    {
      code: "registration_consent_affirmation_required",
      reason: "affirmation-required",
      message: "Registration consent must be affirmed before identity creation.",
    },
  ] as const;
  const conflicts = [
    { code: "registration_operation_consent_disagreement", message: "Consent disagreement." },
    { code: "registration_operation_participant_disagreement", message: "Participant disagreement." },
    { code: "conflict", message: "Conflict." },
    { code: "display_name_already_taken", message: "Display name is already taken." },
  ] as const;

  function identityError(status: number, body: unknown) {
    return Object.assign(new Error("synthetic Identity failure"), { status, body });
  }

  async function requestWithIdentityError(status: number, body: unknown, registrationConsent?: unknown) {
    const services = createServices();
    vi.mocked(services.db.query).mockResolvedValueOnce({
      rows: [
        {
          challenge_id: "cmd_contract",
          purpose: "passkey-register",
          email: "contract@chasesets.test",
          user_id: null,
          challenge_value: "challenge_value",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          consumed_at: new Date().toISOString(),
        },
      ],
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue({
      createPersonalIdentity: vi.fn(async (params: { registrationConsent: unknown }) => {
        expect(params.registrationConsent).toEqual(
          registrationConsent ?? SERVER_MINTED_REGISTRATION_CONSENT_SUBMISSION,
        );
        throw identityError(status, body);
      }),
      readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
      registerPasskeyCredential: mockRegisterPasskeyCredential,
    });
    const response = await buildApp(services).request("/passkeys/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeId: "cmd_contract",
        challenge: "challenge_value",
        displayName: "Contract User",
        externalCredentialId: "external_credential",
        label: "Passkey",
        webauthnResponse: registrationResponse,
        registrationConsent,
      }),
    });
    return response;
  }

  it("hands on the answer the page brought", async () => {
    const error = consentRejections[1];
    const response = await requestWithIdentityError(400, { error }, AFFIRMED_REGISTRATION_CONSENT_SUBMISSION);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error });
  });

  it.each(consentRejections)("relays the recognized $code rejection body unchanged", async (rejection) => {
    const response = await requestWithIdentityError(400, { error: rejection });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: rejection });
  });

  it.each(conflicts)("relays the listed $code conflict body unchanged", async (conflict) => {
    const response = await requestWithIdentityError(409, { error: conflict });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: conflict });
  });

  it("redacts an unknown consent-like rejection instead of accepting a prefix match", async () => {
    const response = await requestWithIdentityError(400, {
      error: { code: "registration_consent_unrecognized", message: "secret source message" },
    });
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toEqual({ error: { code: "internal_error", message: "Internal server error." } });
    expect(JSON.stringify(body)).not.toContain("secret source message");
  });

  it("redacts a 5xx Identity failure instead of exposing its source message", async () => {
    const response = await requestWithIdentityError(500, {
      error: { code: "unknown", message: "secret source message" },
    });
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toEqual({ error: { code: "internal_error", message: "Internal server error." } });
    expect(JSON.stringify(body)).not.toContain("secret source message");
  });

  beforeEach(() => {
    mockVerifiedRegistration();
    mockVerifiedAuthentication();
  });

  it("allows discoverable credentials only when they match the challenged user", () => {
    expect(passkeyMatchesChallengeUser(null, "usr_any")).toBe(false);
    expect(passkeyMatchesChallengeUser("usr_owner", "usr_owner")).toBe(true);
    expect(passkeyMatchesChallengeUser("usr_owner", "usr_other")).toBe(false);
  });

  it("does not let anonymous passkey registration choose a user id", () => {
    expect(
      resolvePasskeyRegistrationUserId({
        actorUserId: null,
        bodyUserId: "usr_victim",
        challengeUserId: null,
      }),
    ).toEqual({ status: "resolved", userId: null });
  });

  it("rejects authenticated passkey registration for another user", () => {
    expect(
      resolvePasskeyRegistrationUserId({
        actorUserId: "usr_owner",
        bodyUserId: "usr_other",
        challengeUserId: null,
      }),
    ).toEqual({ status: "forbidden" });
  });

  it("adds no passkey when Identity already knows the person", async () => {
    const services = createServices();
    vi.mocked(services.db.query).mockResolvedValueOnce({
      rows: [
        {
          challenge_id: "cmd_1",
          purpose: "passkey-register",
          email: "owner@pokebash.example",
          user_id: null,
          challenge_value: "challenge_value",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          consumed_at: new Date().toISOString(),
        },
      ],
    });
    mockCreatePersonalIdentity.mockResolvedValue({
      userId: "usr_known",
      accountId: "acc_known",
      membershipId: "mbr_known",
      userExisted: true,
    });
    mockCreateIdentityAuthRequestClient.mockReturnValue({
      createPersonalIdentity: mockCreatePersonalIdentity,
      readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
      registerPasskeyCredential: mockRegisterPasskeyCredential,
    });

    const response = await buildApp(services).request("/passkeys/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeId: "cmd_1",
        challenge: "challenge_value",
        displayName: "PokeBash TCG",
        externalCredentialId: "external_credential",
        label: "Passkey",
        webauthnResponse: registrationResponse,
      }),
    });

    expect(response.status).toBe(409);
    expect(mockRegisterPasskeyCredential).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("creates a personal identity, stores the passkey lookup, and starts the first session", async () => {
    const services = createServices();
    const identitySource = {
      sourceContextName: "identity",
      maxGlobalPosition: "61",
      eventIds: ["evt_identity_61"],
    } as const satisfies SourceCommitPosition;
    const credentialSource = {
      sourceContextName: "identity",
      maxGlobalPosition: "63",
      eventIds: ["evt_identity_63"],
    } as const satisfies SourceCommitPosition;
    const dbQuery = vi.mocked(services.db.query);
    dbQuery.mockResolvedValueOnce({
      rows: [
        {
          challenge_id: "cmd_1",
          purpose: "passkey-register",
          email: "owner@pokebash.example",
          user_id: null,
          challenge_value: "challenge_value",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          consumed_at: new Date().toISOString(),
        },
      ],
    });
    mockCreatePersonalIdentity.mockResolvedValue(
      withCommandReceipt(
        {
          userId: "usr_new",
          accountId: "acc_new",
          membershipId: "mbr_new",
        },
        identitySource,
      ),
    );
    mockRegisterPasskeyCredential.mockResolvedValue(
      withCommandReceipt(
        {
          ok: true,
          userId: "usr_new",
          snapshots: [],
        },
        credentialSource,
      ),
    );
    mockCreateIdentityAuthRequestClient.mockReturnValue({
      createPersonalIdentity: mockCreatePersonalIdentity,
      readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
      registerPasskeyCredential: mockRegisterPasskeyCredential,
    });
    const app = buildApp(services);

    const response = await app.request("/passkeys/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeId: "cmd_1",
        challenge: "challenge_value",
        displayName: "PokeBash TCG",
        externalCredentialId: "external_credential",
        label: "Passkey",
        webauthnResponse: registrationResponse,
      }),
    });

    expect(response.status).toBe(201);
    expect(decodeCommitReceipt(response.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER))).toEqual([
      {
        sourceContextName: "identity",
        maxGlobalPosition: "63",
        eventIds: ["evt_identity_61", "evt_identity_63"],
      },
    ]);
    const body = await response.json();
    expect(body).toEqual(
      expect.objectContaining({
        userId: "usr_new",
        authResult: expect.objectContaining({
          type: "session-started",
          sessionToken: "session_token",
        }),
      }),
    );
    expect(body).not.toHaveProperty("commandReceipt");
    expect(body.authResult.memberships).toEqual([
      expect.objectContaining({
        roleKey: "owner",
        rolePermissions: expect.arrayContaining(["pricing.view", "pricing.manage"]),
      }),
    ]);
    // The exact server-minted resolution reaches the constructor.
    expect(mockCreatePersonalIdentity).toHaveBeenCalledWith({
      email: "owner@pokebash.example",
      displayName: "PokeBash TCG",
      registrationConsent: SERVER_MINTED_REGISTRATION_CONSENT_SUBMISSION,
    });
    expect(mockRegisterPasskeyCredential).toHaveBeenCalledWith({
      userId: "usr_new",
      credentialId: expect.stringMatching(/^crd_/),
    });
    expect(dbQuery).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO identity_passkey_credentials"),
      expect.arrayContaining(["usr_new", "external_credential", "Passkey", "AQID", 7, "multiDevice", true]),
    );
    expect(dbQuery).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO identity_passkey_lookup"),
      expect.arrayContaining(["external_credential", "usr_new", "Passkey"]),
    );
    expect(dbQuery).not.toHaveBeenCalledWith(expect.stringContaining("auth_identity_user_emails"), expect.anything());
    expect(queuedEmails(dbQuery.mock.calls)).toEqual([]);
    expect(services.sessions.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "StartSession",
          userId: "usr_new",
          accountId: "acc_new",
          availableAccountIds: ["acc_new"],
        }),
      }),
    );
    expect(mockVerifyRegistrationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedChallenge: "challenge_value",
        expectedOrigin: "http://localhost",
        expectedRPID: "localhost",
        expectedType: "webauthn.create",
        requireUserPresence: true,
        requireUserVerification: true,
      }),
    );
  });

  describe("adding a passkey to the person signed in", () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

    function signedIn(overrides: Partial<ResolvedActor> = {}): ResolvedActor {
      return {
        sessionId: "ses_this_browser",
        sessionProvenance: "auth-session",
        tenantId: "tnt_identity",
        userId: "usr_owner",
        accountId: "acc_owner",
        membershipId: "mbr_owner",
        roleKey: "owner",
        permissions: ["security.manage"],
        authenticatedAt: minutesAgo(1),
        ...overrides,
      };
    }

    async function add(
      actor: ResolvedActor | null,
      headers: Record<string, string> = {},
      { challenged = true, verified = true } = {},
    ) {
      const services = createServices();
      const challenge = {
        challenge_id: "cmd_add",
        purpose: "passkey-register",
        email: "owner@chasesets.test",
        user_id: "usr_owner",
        challenge_value: "challenge_value",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        consumed_at: new Date().toISOString(),
      };
      vi.mocked(services.db.query)
        .mockResolvedValueOnce({ rows: challenged ? [challenge] : [] })
        .mockImplementation(async (sql) => ({
          rows: sql.includes("FROM auth_identity_user_emails") ? [{ email: "owner@chasesets.test" }] : [],
        }));
      if (verified) mockVerifiedRegistration();
      mockRegisterPasskeyCredential.mockResolvedValue({ ok: true });
      mockCreateIdentityAuthRequestClient.mockReturnValue({
        readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
        registerPasskeyCredential: mockRegisterPasskeyCredential,
      });
      const response = await buildApp(services, actor).request("/passkeys/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({
          addToSignedInUser: true,
          challengeId: "cmd_add",
          challenge: "challenge_value",
          externalCredentialId: "external_credential",
          label: "Passkey",
          webauthnResponse: registrationResponse,
        }),
      });
      return { services, response };
    }

    it("names a challenge that ran out and a credential it could not verify", async () => {
      mockVerifyRegistrationResponse.mockRejectedValue(new Error("Unexpected registration response"));
      const unverified = await add(signedIn(), {}, { verified: false });
      expect(unverified.response.status).toBe(401);
      await expect(unverified.response.json()).resolves.toMatchObject({ error: { code: "passkey_challenge_expired" } });

      const late = await add(signedIn(), {}, { challenged: false });
      expect(late.response.status).toBe(401);
      await expect(late.response.json()).resolves.toMatchObject({ error: { code: "passkey_challenge_expired" } });
      expect(mockRegisterPasskeyCredential).not.toHaveBeenCalled();
    });

    it("asks somebody whose session ended to sign in, and creates nobody", async () => {
      const { services, response } = await add(null);

      expect(response.status).toBe(409);
      expect(services.db.query).not.toHaveBeenCalled();
      expect(mockCreatePersonalIdentity).not.toHaveBeenCalled();
      expect(mockRegisterPasskeyCredential).not.toHaveBeenCalled();
    });

    it("adds it right after they signed in, without starting another session", async () => {
      const { services, response } = await add(signedIn(), {
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
      });

      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toMatchObject({ userId: "usr_owner", authResult: null });
      expect(mockRegisterPasskeyCredential).toHaveBeenCalledWith({
        userId: "usr_owner",
        credentialId: expect.stringMatching(/^crd_/),
      });
      expect(services.sessions.commandHandler).not.toHaveBeenCalled();
      expect(queuedEmails(vi.mocked(services.db.query).mock.calls)).toEqual([
        "owner@chasesets.test: A passkey was added to your Chase Sets account",
      ]);
    });

    it.each<{ name: string; actor: Partial<ResolvedActor>; headers?: Record<string, string>; code: string }>([
      {
        name: "a guest",
        actor: { sessionId: "guest:tok_1", sessionProvenance: "guest-checkout" },
        code: "session_required",
      },
      {
        name: "a linked agent",
        actor: { sessionId: "ucp:lpa_1", sessionProvenance: "linked-platform" },
        code: "session_required",
      },
      {
        name: "an agent grant on the person's own session",
        actor: { agentGrant: {} as ResolvedActor["agentGrant"] },
        code: "session_required",
      },
      { name: "an old sign-in", actor: { authenticatedAt: minutesAgo(11) }, code: "recent_sign_in_required" },
      {
        name: "another origin",
        actor: {},
        headers: { Origin: "https://evil.example" },
        code: "cross_site_request",
      },
      {
        name: "a cross-site fetch",
        actor: {},
        headers: { "Sec-Fetch-Site": "cross-site" },
        code: "cross_site_request",
      },
    ])("refuses $name before using the challenge", async ({ actor, headers, code }) => {
      const { services, response } = await add(signedIn(actor), headers);

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: { code } });
      expect(services.db.query).not.toHaveBeenCalled();
      expect(mockRegisterPasskeyCredential).not.toHaveBeenCalled();
    });
  });

  describe("registering in a browser that already carries an actor", () => {
    const guest: ResolvedActor = {
      sessionId: "guest:tok_1",
      sessionProvenance: "guest-checkout",
      tenantId: "tnt_identity",
      userId: "usr_guest_checkout",
      accountId: "acc_guest",
      membershipId: "guest:tok_1",
      roleKey: "guest-buyer",
      permissions: ["guest-checkout.manage"],
    };
    const person: ResolvedActor = {
      ...guest,
      sessionId: "ses_this_browser",
      sessionProvenance: "auth-session",
      userId: "usr_owner",
      accountId: "acc_owner",
      membershipId: "mbr_owner",
      roleKey: "owner",
      permissions: ["security.manage"],
      authenticatedAt: new Date().toISOString(),
    };

    async function register(actor: ResolvedActor, knownUserId: string | null) {
      const services = createServices();
      vi.mocked(services.db.query).mockResolvedValueOnce({
        rows: [
          {
            challenge_id: "cmd_new",
            purpose: "passkey-register",
            email: "new@chasesets.test",
            user_id: knownUserId,
            challenge_value: "challenge_value",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            consumed_at: new Date().toISOString(),
          },
        ],
      });
      mockCreatePersonalIdentity.mockResolvedValue({
        userId: "usr_new",
        accountId: "acc_new",
        membershipId: "mbr_new",
      });
      mockRegisterPasskeyCredential.mockResolvedValue({ ok: true });
      mockCreateIdentityAuthRequestClient.mockReturnValue({
        createPersonalIdentity: mockCreatePersonalIdentity,
        readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
        registerPasskeyCredential: mockRegisterPasskeyCredential,
      });
      const response = await buildApp(services, actor).request("/passkeys/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: "cmd_new",
          challenge: "challenge_value",
          email: "new@chasesets.test",
          externalCredentialId: "external_credential",
          label: "Passkey",
          webauthnResponse: registrationResponse,
        }),
      });
      return { services, response };
    }

    it.each([
      ["a guest checkout", guest],
      ["a person signed in", person],
    ])("makes a new person of %s, who starts the session and owns the passkey", async (_, actor) => {
      const { services, response } = await register(actor, null);

      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toMatchObject({
        userId: "usr_new",
        authResult: { type: "session-started", session: { user_id: "usr_new", account_id: "acc_new" } },
      });
      expect(mockRegisterPasskeyCredential.mock.calls).toEqual([
        [{ userId: "usr_new", credentialId: expect.stringMatching(/^crd_/) }],
      ]);
      expect(JSON.stringify(vi.mocked(services.db.query).mock.calls)).not.toContain(actor.userId);
    });

    it.each([
      ["a guest checkout", guest],
      ["the person with that email, signed in", person],
    ])("answers %s for an email with an account as it answers anybody", async (_, actor) => {
      const { services, response } = await register(actor, "usr_owner");

      expect(response.status).toBe(409);
      expect(mockCreatePersonalIdentity).not.toHaveBeenCalled();
      expect(mockRegisterPasskeyCredential).not.toHaveBeenCalled();
      expect(services.sessions.commandHandler).not.toHaveBeenCalled();
    });
  });

  describe("a passkey sign-in that is refused", () => {
    const challenge = (userId: string | null) => ({
      challenge_id: "cmd_1",
      purpose: "passkey-sign-in",
      email: userId ? "owner@chasesets.test" : "nobody@chasesets.test",
      user_id: userId,
      challenge_value: "challenge_value",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      consumed_at: new Date().toISOString(),
    });
    const stored = {
      credential_id: "crd_1",
      user_id: "usr_somebody_else",
      external_credential_id: "external_credential",
      label: "Passkey",
      public_key: "AQID",
      sign_count: 7,
      credential_device_type: "multiDevice",
      credential_backed_up: true,
    };

    async function refusal(...found: readonly (Record<string, unknown> | null)[]) {
      const services = createServices();
      for (const row of found) vi.mocked(services.db.query).mockResolvedValueOnce({ rows: row ? [row] : [] });
      const response = await buildApp(services).request("/passkeys/sign-in", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          challengeId: "cmd_1",
          challenge: "challenge_value",
          externalCredentialId: "external_credential",
          webauthnResponse: authenticationResponse,
        }),
      });
      expect(response.status).toBe(401);
      expect(services.sessions.commandHandler).not.toHaveBeenCalled();
      return response.json();
    }

    it("names a challenge that ran out or was used", async () => {
      expect(await refusal(null)).toMatchObject({ error: { code: "passkey_challenge_expired" } });
    });

    it.each([
      ["a passkey Auth does not have", null, "passkey_unknown"],
      ["somebody else's passkey", stored, "passkey_refused"],
    ])("answers %s alike whether or not the email has an account", async (_, passkey, code) => {
      const withAccount = await refusal(challenge("usr_owner"), passkey);

      expect(withAccount).toMatchObject({ error: { code } });
      expect(await refusal(challenge(null), passkey)).toEqual(withAccount);
    });
  });

  it("rejects passkey sign-in when the WebAuthn assertion is missing", async () => {
    const services = createServices();
    const dbQuery = vi.mocked(services.db.query);
    dbQuery
      .mockResolvedValueOnce({
        rows: [
          {
            challenge_id: "cmd_1",
            purpose: "passkey-sign-in",
            email: "owner@pokebash.example",
            user_id: "usr_owner",
            challenge_value: "challenge_value",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            consumed_at: new Date().toISOString(),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            credential_id: "crd_1",
            user_id: "usr_owner",
            external_credential_id: "external_credential",
            label: "Passkey",
            public_key: "AQID",
            sign_count: 7,
            credential_device_type: "multiDevice",
            credential_backed_up: true,
          },
        ],
      });
    const app = buildApp(services);

    const response = await app.request("/passkeys/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeId: "cmd_1",
        challenge: "challenge_value",
        externalCredentialId: "external_credential",
      }),
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "passkey_refused" } });
    expect(mockVerifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  describe("asking for a challenge", () => {
    async function ask(body: unknown) {
      const services = createServices();
      const response = await buildApp(services).request("/passkeys/challenge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const stored = vi
        .mocked(services.db.query)
        .mock.calls.filter(([sql]) => sql.includes("INSERT INTO identity_auth_challenges"));
      return { response, stored };
    }

    it.each(["passkey-register", "passkey-sign-in"])("stores one for %s", async (purpose) => {
      const { response, stored } = await ask({ purpose, email: "owner@example.com" });
      expect(response.status).toBeLessThan(300);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.[1]).toContain(purpose);
    });

    it("limits them by the visitor's address", async () => {
      const services = createServices();
      const from = (address: string) =>
        buildApp(services).request("/passkeys/challenge", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": address },
          body: JSON.stringify({ purpose: "passkey-sign-in" }),
        });
      for (let asked = 0; asked < 30; asked += 1) expect((await from("203.0.113.40")).status).toBe(200);

      const refused = await from("203.0.113.40");
      expect(refused.status).toBe(429);
      expect(refused.headers.get("Retry-After")).toBeTruthy();
      const stored = vi
        .mocked(services.db.query)
        .mock.calls.filter(([sql]) => sql.includes("INSERT INTO identity_auth_challenges"));
      expect(stored).toHaveLength(30);
      expect((await from("198.51.100.40")).status).toBe(200);
    });

    it.each([
      ["no purpose", { email: "owner@example.com" }],
      ["another purpose", { purpose: "something-else", email: "owner@example.com" }],
      ["a very long purpose", { purpose: "p".repeat(100_000), email: "owner@example.com" }],
      ["an email over 320 characters", { purpose: "passkey-sign-in", email: `${"a".repeat(320)}@example.com` }],
    ])("refuses %s and stores nothing", async (_name, body) => {
      const { response, stored } = await ask(body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "validation_failed" } });
      expect(stored).toHaveLength(0);
    });
  });

  it("rejects anonymous sign-in challenges instead of matching any passkey credential", async () => {
    const services = createServices();
    const dbQuery = vi.mocked(services.db.query);
    dbQuery
      .mockResolvedValueOnce({
        rows: [
          {
            challenge_id: "cmd_1",
            purpose: "passkey-sign-in",
            email: null,
            user_id: null,
            challenge_value: "challenge_value",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            consumed_at: new Date().toISOString(),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            credential_id: "crd_1",
            user_id: "usr_owner",
            external_credential_id: "external_credential",
            label: "Passkey",
            public_key: "AQID",
            sign_count: 7,
            credential_device_type: "multiDevice",
            credential_backed_up: true,
          },
        ],
      });
    const app = buildApp(services);

    const response = await app.request("/passkeys/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeId: "cmd_1",
        challenge: "challenge_value",
        externalCredentialId: "external_credential",
        webauthnResponse: authenticationResponse,
      }),
    });

    expect(response.status).toBe(401);
    expect(mockVerifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("rejects assertions whose credential id does not match the stored credential id", async () => {
    const services = createServices();
    const dbQuery = vi.mocked(services.db.query);
    dbQuery
      .mockResolvedValueOnce({
        rows: [
          {
            challenge_id: "cmd_1",
            purpose: "passkey-sign-in",
            email: "owner@pokebash.example",
            user_id: "usr_owner",
            challenge_value: "challenge_value",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            consumed_at: new Date().toISOString(),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            credential_id: "crd_1",
            user_id: "usr_owner",
            external_credential_id: "external_credential",
            label: "Passkey",
            public_key: "AQID",
            sign_count: 7,
            credential_device_type: "multiDevice",
            credential_backed_up: true,
          },
        ],
      });
    const app = buildApp(services);

    const response = await app.request("/passkeys/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeId: "cmd_1",
        challenge: "challenge_value",
        externalCredentialId: "external_credential",
        webauthnResponse: authenticationResponse.replaceAll("external_credential", "other_credential"),
      }),
    });

    expect(response.status).toBe(401);
    expect(mockVerifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("rejects assertions posted from an origin that does not match the request host", async () => {
    const services = createServices();
    const dbQuery = vi.mocked(services.db.query);
    dbQuery
      .mockResolvedValueOnce({
        rows: [
          {
            challenge_id: "cmd_1",
            purpose: "passkey-sign-in",
            email: "owner@pokebash.example",
            user_id: "usr_owner",
            challenge_value: "challenge_value",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            consumed_at: new Date().toISOString(),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            credential_id: "crd_1",
            user_id: "usr_owner",
            external_credential_id: "external_credential",
            label: "Passkey",
            public_key: "AQID",
            sign_count: 7,
            credential_device_type: "multiDevice",
            credential_backed_up: true,
          },
        ],
      });
    const app = buildApp(services);

    const response = await app.request("https://app.test/passkeys/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.test" },
      body: JSON.stringify({
        challengeId: "cmd_1",
        challenge: "challenge_value",
        externalCredentialId: "external_credential",
        webauthnResponse: authenticationResponse,
      }),
    });

    expect(response.status).toBe(401);
    expect(mockVerifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });

  it("verifies challenge, origin, rpId, signature material, and updates sign counter before passkey sign-in succeeds", async () => {
    const services = createServices();
    mockCreateIdentityAuthRequestClient.mockReturnValue({
      readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
    });
    const dbQuery = vi.mocked(services.db.query);
    dbQuery
      .mockResolvedValueOnce({
        rows: [
          {
            challenge_id: "cmd_1",
            purpose: "passkey-sign-in",
            email: "owner@pokebash.example",
            user_id: "usr_owner",
            challenge_value: "challenge_value",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            consumed_at: new Date().toISOString(),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            credential_id: "crd_1",
            user_id: "usr_owner",
            external_credential_id: "external_credential",
            label: "Passkey",
            public_key: "AQID",
            sign_count: 7,
            credential_device_type: "multiDevice",
            credential_backed_up: true,
          },
        ],
      })
      .mockImplementation(async (sql: string) => ({
        rows: sql.includes("FROM identity_passkey_credentials") ? [{ credential_id: "crd_1" }] : [],
      }));
    const app = buildApp(services);

    const response = await app.request("https://app.test/passkeys/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://app.test" },
      body: JSON.stringify({
        challengeId: "cmd_1",
        challenge: "challenge_value",
        externalCredentialId: "external_credential",
        accountId: "acc_new",
        webauthnResponse: authenticationResponse,
      }),
    });

    expect(response.status).toBe(200);
    expect(mockVerifyAuthenticationResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedChallenge: "challenge_value",
        expectedOrigin: "https://app.test",
        expectedRPID: "app.test",
        expectedType: "webauthn.get",
        requireUserVerification: true,
        credential: {
          id: "external_credential",
          publicKey: new Uint8Array([1, 2, 3]),
          counter: 7,
        },
      }),
    );
    expect(dbQuery).toHaveBeenCalledWith(expect.stringContaining("UPDATE identity_passkey_credentials"), [
      "external_credential",
      8,
      "multiDevice",
      true,
    ]);
    expect(services.sessions.commandHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "StartSession",
          userId: "usr_owner",
          accountId: "acc_new",
        }),
      }),
    );
  });

  it("rejects invalid signatures and sign counter regressions reported by WebAuthn verification", async () => {
    mockVerifyAuthenticationResponse.mockRejectedValue(new Error("Response counter value was lower than expected"));
    const services = createServices();
    const dbQuery = vi.mocked(services.db.query);
    dbQuery
      .mockResolvedValueOnce({
        rows: [
          {
            challenge_id: "cmd_1",
            purpose: "passkey-sign-in",
            email: "owner@pokebash.example",
            user_id: "usr_owner",
            challenge_value: "challenge_value",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            consumed_at: new Date().toISOString(),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            credential_id: "crd_1",
            user_id: "usr_owner",
            external_credential_id: "external_credential",
            label: "Passkey",
            public_key: "AQID",
            sign_count: 7,
            credential_device_type: "multiDevice",
            credential_backed_up: true,
          },
        ],
      });
    const app = buildApp(services);

    const response = await app.request("https://app.test/passkeys/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://app.test" },
      body: JSON.stringify({
        challengeId: "cmd_1",
        challenge: "challenge_value",
        externalCredentialId: "external_credential",
        accountId: "acc_new",
        webauthnResponse: authenticationResponse,
      }),
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "passkey_refused" } });
    expect(services.sessions.commandHandler).not.toHaveBeenCalled();
  });
});
