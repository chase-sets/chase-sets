import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityAuthMutationClient } from "@chase-sets/identity/server";
import type { AuthServices, RegistrationAdmissionHostConfig } from "../../../support/runtime-support/services";
import { createAuthSessionEpochsFake, queuedEmails } from "../../../support/auth-support/test-support";
import {
  createInternalSystemTestActor,
  createTestEventStoreContext,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createInMemoryEventStore as createSessionEventStore } from "@chase-sets/event-core/test-support";
import { createInMemoryEventStore } from "../../../../identity/tests/in-memory-event-store";
import { createSessionRuntime } from "../../sessions/api/runtime";
import { toSessionStreamId } from "../../sessions/domain/auth-flow";
import {
  SESSION_GENERATION_ADVANCED_EVENT_TYPE,
  toUserSessionAuthorityStreamId,
} from "../../sessions/domain/session-generation";
import { ATTEMPT_STAGES } from "../domain/attempt";
import { acceptInvitationAttempt, lookupInvitationAttempt } from "./journey";
import { readAttempt } from "./attempt-store";
import { invitationAttemptRollout } from "./rollout";
import { consumeChallenge } from "../../../support/auth-support/store";
import { verifyPasskeyRegistration } from "../../../support/auth-support/webauthn";

vi.mock("./rollout", () => ({ invitationAttemptRollout: { active: true, requireAttempt: true } }));
vi.mock("../../../support/auth-support/webauthn", () => ({
  verifyPasskeyRegistration: vi.fn(async () => ({
    externalCredentialId: "synthetic-handle",
    publicKey: "synthetic-public-key",
    signCount: 0,
    credentialDeviceType: "singleDevice",
    credentialBackedUp: false,
  })),
}));
vi.mock("../../../support/auth-support/store", async (original) => ({
  ...(await original<object>()),
  readSignInClock: async () => "2026-12-01T00:00:00.000Z",
  consumeChallenge: vi.fn(async () => ({ email: "recipient@example.com", challenge_value: "synthetic-challenge" })),
}));
const { start } = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../../../support/runtime-support/services", async (original) => ({
  ...(await original<object>()),
  startInteractiveAuth: start,
}));

const context = createTestEventStoreContext(createInternalSystemTestActor());
const attemptId = "01c9f50d-cb3e-42ac-a0a8-8b5f887a01ea";
const request = new Request("https://marketplace.test/invite/ivt_invited");

const admittedSignup = { signup_id: "wls_admitted", beta_invitation_id: "bin_admitted", admitted_wave: 1 };
function admission(
  mode: RegistrationAdmissionHostConfig["mode"],
  findAdmittedWaitlistSignupByEmail: NonNullable<RegistrationAdmissionHostConfig["findAdmittedWaitlistSignupByEmail"]>,
): RegistrationAdmissionHostConfig {
  return { mode, disposableEmailMode: "log-only", disposableEmailDomains: [], findAdmittedWaitlistSignupByEmail };
}

function fixture(
  kind: "password" | "passkey",
  existing: boolean,
  storedPassword = false,
  registrationAdmission?: RegistrationAdmissionHostConfig,
) {
  const store = createInMemoryEventStore();
  const counts = { registration: 0, acceptance: 0, email: 0, credential: 0, session: 0, token: 0, store: 0 };
  let userId: string | null = existing ? "usr_existing" : null;
  let accepted = false;
  let emailVerified = false;
  let credentialId: string | null = null;
  const credentials = new Map<string, Record<string, unknown>>();
  if (storedPassword) {
    credentialId = "crd_existing";
    credentials.set(userId!, {
      credential_id: credentialId,
      user_id: userId,
      secret_hash: "synthetic-password:synthetic-password",
    });
  }
  const sessions = new Map<string, object>();
  const lock = { held: true, released: true };
  const lockQuery = vi.fn(async (sql: string) => {
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: lock.held }] };
    if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: lock.released }] };
    return { rows: [] };
  });
  const lockRelease = vi.fn();
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql.startsWith("INSERT INTO identity_password_credentials")) {
      credentials.set(String(values[1]), { credential_id: values[0], user_id: values[1], secret_hash: values[2] });
      counts.store++;
    }
    if (sql.startsWith("INSERT INTO identity_passkey_credentials")) {
      credentials.set(String(values[0]), { credential_id: values[0], user_id: values[1] });
      counts.store++;
    }
    if (sql.includes("FROM auth_identity_user_emails")) return { rows: [{ email: "recipient@example.com" }] };
    if (sql.includes("FROM identity_password_credentials"))
      return { rows: credentials.has(String(values[0])) ? [credentials.get(String(values[0]))!] : [] };
    if (sql.includes("FROM identity_passkey_credentials"))
      return { rows: credentials.has(String(values[0])) ? [credentials.get(String(values[0]))!] : [] };
    return { rows: [] };
  });
  const services = {
    eventStore: store,
    db: { query },
    pool: { query, connect: async () => ({ query, release: vi.fn() }) },
    pendingRegistrationLocks: { query: lockQuery, connect: async () => ({ query: lockQuery, release: lockRelease }) },
    identity: {
      getUser: async () => (existing ? { user_id: userId, status: "active" } : null),
      getUserByEmail: async () => (existing ? { user_id: userId, status: "active" } : null),
      normalizeEmail: (email: string) => email.trim().toLowerCase(),
    },
    auth: {
      hashSecret: (value: string) => `synthetic-hash:${value}`,
      hashPassword: async (value: string) => `synthetic-password:${value}`,
      verifyPassword: vi.fn<AuthServices["auth"]["verifyPassword"]>(async (value, hash) => ({
        valid: hash === `synthetic-password:${value}`,
      })),
    },
    sessions: { getSessionState: async (id: string) => sessions.get(id) ?? null },
    registrationAdmission,
  } as unknown as AuthServices;
  const identity = {
    readInvitationAcceptanceAuthority: vi.fn(
      async (params: Parameters<IdentityAuthMutationClient["readInvitationAcceptanceAuthority"]>[0]) => {
        if (
          params.acceptanceTokenHash !== "synthetic-hash:synthetic-token" ||
          (params.operation &&
            ((params.operation.userId !== userId && userId !== null) ||
              params.operation.invitationId !== "ivt_invited"))
        )
          throw new Error("synthetic authority refused");
        return {
          invitationId: "ivt_invited",
          accountId: "acc_invited",
          roleKey: "viewer",
          email: "recipient@example.com",
          expiresAt: new Date(Date.now() + 86400_000).toISOString(),
          accepted,
          user: userId
            ? {
                userId,
                passwordCredentialId: kind === "password" ? credentialId : null,
                passkeyCredentialIds: kind === "passkey" && credentialId ? [credentialId] : [],
                authMethods: credentialId ? [kind] : [],
                emailVerified,
              }
            : null,
        };
      },
    ),
    resolveRegistrationConsent: vi.fn(async () => ({ requirements: [] })),
    createPersonalIdentity: vi.fn(
      async (params: Parameters<IdentityAuthMutationClient["createPersonalIdentity"]>[0]) => {
        counts.registration++;
        userId = params.reservedUserId!;
        return { userId, accountId: "acc_personal", membershipId: "mbr_personal", snapshots: [] };
      },
    ),
    acceptInvitationForUser: vi.fn(
      async (params: Parameters<IdentityAuthMutationClient["acceptInvitationForUser"]>[0]) => {
        counts.acceptance++;
        accepted = true;
        return { membershipId: params.operation!.membershipId, snapshots: [] };
      },
    ),
    readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
    verifyEmailContactMethod: vi.fn(async () => {
      counts.email++;
      emailVerified = true;
      return { userId: userId!, snapshots: [] };
    }),
    enablePasswordCredential: vi.fn(
      async (params: Parameters<IdentityAuthMutationClient["enablePasswordCredential"]>[0]) => {
        counts.credential++;
        credentialId = params.credentialId;
        return { ok: true, userId, snapshots: [] };
      },
    ),
    registerPasskeyCredential: vi.fn(
      async (params: Parameters<IdentityAuthMutationClient["registerPasskeyCredential"]>[0]) => {
        counts.credential++;
        credentialId = params.credentialId;
        return { ok: true, userId, snapshots: [] };
      },
    ),
  } as unknown as IdentityAuthMutationClient;
  start.mockImplementation(async (_services, params) => {
    counts.session++;
    counts.token++;
    sessions.set(params.sessionId, { id: params.sessionId, status: "active" });
    return { type: "session-started", sessionId: params.sessionId, sessionToken: "synthetic-first-response-secret" };
  });
  const input = {
    attemptId,
    invitationId: "ivt_invited",
    token: "synthetic-token",
    ...(kind === "password"
      ? { password: "synthetic-password" }
      : { challengeId: "cmd_ceremony", challenge: "synthetic-challenge", webauthnResponse: "{}" }),
  };
  return { services, identity, input, counts, store, query, lock, lockQuery, lockRelease };
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(invitationAttemptRollout, { active: true });
  start.mockReset();
});
describe("invitation-acceptance-stage-recovery", () => {
  it("F1 replays the registration-started instant for an admitted wave member's Founders Window", async () => {
    const lookup = vi.fn(async () => admittedSignup);
    const f = fixture("password", false, false, admission("invitation", lookup));
    const create = f.identity.createPersonalIdentity;
    vi.mocked(create).mockRejectedValueOnce(new Error("synthetic registration fault"));
    await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).rejects.toThrow();
    const events = [...f.store.streams.values()].flat();
    const at = events.find((event) => event.payload.stage === "registration-started")!.payload.at;
    expect(vi.mocked(create).mock.calls.at(-1)?.[0].foundersBetaAccessStartedAt).toBe(at);
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    expect(vi.mocked(create).mock.calls.at(-1)?.[0].foundersBetaAccessStartedAt).toBe(at);
    expect(lookup).toHaveBeenCalledWith("recipient@example.com");
  });
  it.each([
    ["no admitted Waitlist Signup", admission("invitation", async () => null)],
    ["open registration, even with an admitted Waitlist Signup", admission("open", async () => admittedSignup)],
  ])("F1 opens no Founders Window for a new User with %s, on the first try or a replay", async (_label, config) => {
    const f = fixture("password", false, false, config);
    const create = f.identity.createPersonalIdentity;
    vi.mocked(create).mockRejectedValueOnce(new Error("synthetic registration fault"));
    await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).rejects.toThrow();
    expect(vi.mocked(create).mock.calls.at(-1)?.[0]).not.toHaveProperty("foundersBetaAccessStartedAt");
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    expect(vi.mocked(create)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(create).mock.calls.at(-1)?.[0]).not.toHaveProperty("foundersBetaAccessStartedAt");
  });
  it("F1 fails the attempt without registering when the wave lookup fails, and stays resumable", async () => {
    const lookup = vi.fn<() => Promise<typeof admittedSignup | null>>(async () => {
      throw new Error("synthetic wave lookup fault");
    });
    const f = fixture("password", false, false, admission("invitation", lookup));
    await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).rejects.toThrow(
      "synthetic wave lookup fault",
    );
    expect(f.identity.createPersonalIdentity).not.toHaveBeenCalled();
    lookup.mockResolvedValue(null);
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    expect(f.counts.registration).toBe(1);
  });
  it("F1 never reads the wave for an existing User", async () => {
    const lookup = vi.fn(async () => admittedSignup);
    const f = fixture("password", true, false, admission("invitation", lookup));
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    expect(lookup).not.toHaveBeenCalled();
    expect(f.identity.createPersonalIdentity).not.toHaveBeenCalled();
  });
  it("F6 carries this request's acceptance snapshots and excludes them from replay and lookup", async () => {
    const f = fixture("password", true);
    const accept = f.identity.acceptInvitationForUser;
    const original = vi.mocked(accept).getMockImplementation()!;
    const snapshots = [{ aggregate: "membership" as const, id: "mbr_receipt", version: 1, status: "active" }];
    vi.mocked(accept).mockImplementation(async (params) => ({ ...(await original(params)), snapshots }));
    const result = await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    expect(result).toMatchObject({ mutationSources: expect.arrayContaining([expect.objectContaining({ snapshots })]) });
    expect(await lookupInvitationAttempt(f.services, f.identity, f.input, context)).not.toHaveProperty(
      "mutationSources",
    );
    expect(await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).not.toHaveProperty(
      "mutationSources",
    );
  });
  it("F4 wrong stored password refuses before any acceptance, credential or Session effects", async () => {
    const f = fixture("password", true, true);
    await expect(
      acceptInvitationAttempt(f.services, f.identity, { ...f.input, password: "wrong" }, request, context),
    ).rejects.toMatchObject({ code: "invitation_attempt_invalid" });
    expect(f.counts).toEqual({
      registration: 0,
      acceptance: 0,
      email: 0,
      credential: 0,
      session: 0,
      token: 0,
      store: 0,
    });
    expect(f.identity.acceptInvitationForUser).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "refuses a first password that is easy to guess before the attempt starts, and goes on with another: %s",
    async (existing) => {
      const f = fixture("password", existing);
      await expect(
        acceptInvitationAttempt(f.services, f.identity, { ...f.input, password: "short" }, request, context),
      ).rejects.toMatchObject({ code: "password_too_short" });
      expect(await readAttempt(f.store, attemptId, context)).toBeNull();
      expect(Object.values(f.counts).every((count) => count === 0)).toBe(true);

      await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).resolves.toMatchObject({
        type: "session-started",
      });
    },
  );
  it("refuses it when an attempt that has stored no password yet resumes", async () => {
    const f = fixture("password", true);
    const append = f.store.appendToStream;
    const services = {
      ...f.services,
      eventStore: {
        ...f.store,
        appendToStream: async (input: Parameters<typeof append>[0]) => {
          if (input.events[0]?.payload.stage === "ceremony-started") throw new Error("synthetic checkpoint fault");
          return append(input);
        },
      },
    };
    await expect(acceptInvitationAttempt(services, f.identity, f.input, request, context)).rejects.toThrow();
    await expect(
      acceptInvitationAttempt(f.services, f.identity, { ...f.input, password: "short" }, request, context),
    ).rejects.toMatchObject({ code: "password_too_short" });
    expect(f.counts.store).toBe(0);
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    expect(f.counts).toMatchObject({ store: 1, session: 1 });
  });
  it("takes a stored password that is shorter than a new one may be", async () => {
    const f = fixture("password", true, true);
    vi.mocked(f.services.auth.verifyPassword).mockResolvedValue({ valid: true });
    await expect(
      acceptInvitationAttempt(f.services, f.identity, { ...f.input, password: "short" }, request, context),
    ).resolves.toMatchObject({ type: "session-started" });
  });
  it.each(ATTEMPT_STAGES)(
    "F4 stored-password User resumes after %s without replacing the credential",
    async (stage) => {
      const f = fixture("password", true, true);
      const append = f.store.appendToStream;
      let faulted = false;
      const services = {
        ...f.services,
        eventStore: {
          ...f.store,
          appendToStream: async (input: Parameters<typeof append>[0]) => {
            if (!faulted && input.events[0]?.payload.stage === stage) {
              faulted = true;
              throw new Error("synthetic checkpoint fault");
            }
            return append(input);
          },
        },
      };
      await expect(acceptInvitationAttempt(services, f.identity, f.input, request, context)).rejects.toThrow();
      await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
      expect(f.counts).toEqual({
        registration: 0,
        acceptance: 1,
        email: 1,
        credential: 0,
        session: 1,
        token: 1,
        store: 0,
      });
      expect((await readAttempt(f.store, attemptId, context))?.binding.credentialId).toBe("crd_existing");
    },
  );
  it("F4 resolves second Consent activation afresh after preflight and retries registration faults deterministically", async () => {
    const f = fixture("password", false);
    const resolution = {
      bundleKey: "registration" as const,
      resolvedAt: new Date().toISOString(),
      signature: "synthetic-proof",
      requirements: [
        { policyKey: "terms-of-service", version: "synthetic-v1", href: "/terms" },
        { policyKey: "privacy-policy", version: "synthetic-v1", href: "/privacy" },
      ],
    };
    vi.mocked(f.identity.resolveRegistrationConsent)
      .mockResolvedValueOnce({ ...resolution, requirements: [] })
      .mockResolvedValue(resolution);
    vi.mocked(f.identity.createPersonalIdentity).mockImplementation(async (params) => {
      expect(params.registrationConsent).toEqual({ affirmed: false, resolution });
      throw new Error("synthetic second-Consent registration refusal");
    });
    for (let retry = 0; retry < 2; retry++) {
      await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).rejects.toThrow(
        "synthetic second-Consent",
      );
      expect(f.counts).toEqual({
        registration: 0,
        acceptance: 0,
        email: 0,
        credential: 0,
        session: 0,
        token: 0,
        store: 0,
      });
      expect((await readAttempt(f.store, attemptId, context))?.stage).toBe("registration-started");
    }
    expect(f.identity.resolveRegistrationConsent).toHaveBeenCalledTimes(3);
  });
  it("reads stored passkey ceremony material after a pre-checkpoint fault without consuming or verifying again", async () => {
    const f = fixture("passkey", true);
    await f.identity.verifyEmailContactMethod({ userId: "usr_existing", email: "recipient@example.com" });
    const append = f.store.appendToStream;
    let faulted = false;
    const services = {
      ...f.services,
      eventStore: {
        ...f.store,
        appendToStream: async (input: Parameters<typeof append>[0]) => {
          if (!faulted && input.events[0]?.payload.stage === "ceremony-stored") {
            faulted = true;
            throw new Error("synthetic pre-checkpoint fault");
          }
          return append(input);
        },
      },
    };
    await expect(acceptInvitationAttempt(services, f.identity, f.input, request, context)).rejects.toThrow();
    expect((await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).type).toBe(
      "session-started",
    );
    expect(consumeChallenge).toHaveBeenCalledOnce();
    expect(verifyPasskeyRegistration).toHaveBeenCalledOnce();
    expect(f.counts.store).toBe(1);
    expect(queuedEmails(f.query.mock.calls)).toEqual([
      "recipient@example.com: A passkey was added to your Chase Sets account",
    ]);
  });
  it.each([
    ["an account without a password", true, false, ["A password was added to your Chase Sets account"]],
    ["an account that already has the password", true, true, []],
    ["no account yet", false, false, []],
  ])("emails about a password only when it was added to an account: %s", async (_label, existing, stored, titles) => {
    const f = fixture("password", existing, stored);
    if (existing) await f.identity.verifyEmailContactMethod({ userId: "usr_existing", email: "recipient@example.com" });
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    expect(queuedEmails(f.query.mock.calls)).toEqual(titles.map((title) => `recipient@example.com: ${title}`));
  });
  it("a Session committed before its completed checkpoint is recovered without a second Session or token", async () => {
    const f = fixture("password", true);
    const append = f.store.appendToStream;
    let faulted = false;
    const services = {
      ...f.services,
      eventStore: {
        ...f.store,
        appendToStream: async (input: Parameters<typeof append>[0]) => {
          if (!faulted && input.events[0]?.payload.stage === "completed") {
            faulted = true;
            throw new Error("synthetic pre-checkpoint fault");
          }
          return append(input);
        },
      },
    };
    await expect(acceptInvitationAttempt(services, f.identity, f.input, request, context)).rejects.toThrow();
    expect((await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).type).toBe(
      "accepted-reauth-required",
    );
    expect(f.counts.session).toBe(1);
    expect(f.counts.token).toBe(1);
    expect((await readAttempt(f.store, attemptId, context))?.stage).toBe("completed");
  });
  it("records what a new person agreed to, and stores nothing for any other answer", async () => {
    const f = fixture("password", false);
    const now = {
      bundleKey: "registration" as const,
      resolvedAt: new Date().toISOString(),
      signature: "synthetic-proof",
      requirements: [
        { policyKey: "terms-of-service", version: "v3", href: "/terms" },
        { policyKey: "privacy-policy", version: "v2", href: "/privacy" },
      ],
    };
    vi.mocked(f.identity.resolveRegistrationConsent).mockResolvedValue(now);
    const reordered = { ...now, requirements: [...now.requirements].reverse() };
    const older = { ...now, requirements: [{ ...now.requirements[0]!, version: "v2" }, now.requirements[1]!] };
    const stale = { ...now, resolvedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() };
    for (const [registrationConsent, code] of [
      [undefined, "registration_consent_affirmation_required"],
      [{ resolution: now, affirmed: false }, "registration_consent_affirmation_required"],
      [{ resolution: now, affirmed: "true" }, "registration_consent_affirmation_required"],
      [{ affirmed: true }, "registration_consent_expired"],
      [{ resolution: older, affirmed: true }, "registration_consent_expired"],
      [{ resolution: reordered, affirmed: true }, "registration_consent_expired"],
      [{ resolution: stale, affirmed: true }, "registration_consent_expired"],
    ] as const) {
      await expect(
        acceptInvitationAttempt(f.services, f.identity, { ...f.input, registrationConsent }, request, context),
      ).rejects.toMatchObject({ name: "RegistrationConsentNeededError", code });
      expect(await readAttempt(f.store, attemptId, context)).toBeNull();
    }
    expect(f.identity.createPersonalIdentity).not.toHaveBeenCalled();

    const agreed = { resolution: { ...now, resolvedAt: new Date(Date.now() - 60_000).toISOString() }, affirmed: true };
    await acceptInvitationAttempt(
      f.services,
      f.identity,
      { ...f.input, registrationConsent: agreed },
      request,
      context,
    );
    expect(f.identity.createPersonalIdentity).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ registrationConsent: agreed }),
    );
  });
  it("refuses unaffirmed nonempty Consent before attempt, credential or Session writes", async () => {
    const f = fixture("password", false);
    vi.mocked(f.identity.resolveRegistrationConsent).mockResolvedValue({
      bundleKey: "registration",
      resolvedAt: new Date().toISOString(),
      signature: "synthetic-not-a-server-proof",
      requirements: [{ policyKey: "terms-of-service", version: "synthetic-v1", href: "/terms" }],
    });
    vi.mocked(f.identity.createPersonalIdentity).mockRejectedValue(new Error("synthetic owner Consent refusal"));
    await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).rejects.toThrow();
    expect(f.store.streams.size).toBe(0);
    expect(f.identity.createPersonalIdentity).not.toHaveBeenCalled();
    expect(f.counts).toEqual({
      registration: 0,
      acceptance: 0,
      email: 0,
      credential: 0,
      session: 0,
      token: 0,
      store: 0,
    });
  });
  for (const kind of ["password", "passkey"] as const)
    for (const existing of [false, true]) {
      it.each(ATTEMPT_STAGES)(
        `${kind} ${existing ? "existing" : "new"} User resumes after a lost %s checkpoint without repeat effects`,
        async (stage) => {
          const f = fixture(kind, existing);
          const append = f.store.appendToStream;
          let injected = false;
          f.services = {
            ...f.services,
            eventStore: {
              ...f.store,
              appendToStream: async (input) => {
                const result = await append(input);
                if (!injected && input.events[0]?.payload.stage === stage) {
                  injected = true;
                  throw new Error("synthetic lost checkpoint response");
                }
                return result;
              },
            },
          };
          await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).rejects.toThrow();
          const resumed = await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
          expect(resumed.type).toBe(stage === "completed" ? "accepted-reauth-required" : "session-started");
          expect(f.counts).toEqual({
            registration: existing ? 0 : 1,
            acceptance: 1,
            email: 1,
            credential: 1,
            session: 1,
            token: 1,
            store: 1,
          });
          expect((await readAttempt(f.store, attemptId, context))?.stage).toBe("completed");
          expect(JSON.stringify([...f.store.streams.values()])).not.toMatch(
            /synthetic-token|synthetic-password|synthetic-challenge|synthetic-public-key|synthetic-first-response-secret/,
          );
        },
      );
    }
});

describe("invitation-acceptance-compatibility-floor", () => {
  for (const kind of ["password", "passkey"] as const)
    for (const existing of [false, true]) {
      it.each(ATTEMPT_STAGES)(
        `${kind} ${existing ? "existing" : "new"} User keeps the recorded attempt after deactivation at %s`,
        async (stage) => {
          const f = fixture(kind, existing);
          const append = f.store.appendToStream;
          let interrupted = false;
          const interruptedServices = {
            ...f.services,
            eventStore: {
              ...f.store,
              appendToStream: async (input: Parameters<typeof append>[0]) => {
                const result = await append(input);
                if (!interrupted && input.events[0]?.payload.stage === stage) {
                  interrupted = true;
                  throw new Error("synthetic activation handoff");
                }
                return result;
              },
            },
          };
          await expect(
            acceptInvitationAttempt(interruptedServices, f.identity, f.input, request, context),
          ).rejects.toThrow("synthetic activation handoff");
          const recorded = await readAttempt(f.store, attemptId, context);
          const beforeLookup = { ...f.counts };
          Object.assign(invitationAttemptRollout, { active: false });
          expect(await lookupInvitationAttempt(f.services, f.identity, f.input, context)).toEqual({
            type: beforeLookup.acceptance ? "accepted-reauth-required" : "confirming",
            attemptId,
          });
          expect(f.counts).toEqual(beforeLookup);
          expect((await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).type).toBe(
            stage === "completed" ? "accepted-reauth-required" : "session-started",
          );
          expect((await readAttempt(f.store, attemptId, context))?.binding).toEqual(recorded?.binding);
          expect(f.counts).toEqual({
            registration: existing ? 0 : 1,
            acceptance: 1,
            email: 1,
            credential: 1,
            session: 1,
            token: 1,
            store: 1,
          });
          const completed = await readAttempt(f.store, attemptId, context);
          expect(completed?.stage).toBe("completed");
          const counts = { ...f.counts };
          expect((await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).type).toBe(
            "accepted-reauth-required",
          );
          expect(await readAttempt(f.store, attemptId, context)).toEqual(completed);
          expect(f.counts).toEqual(counts);
          expect(
            await acceptInvitationAttempt(
              f.services,
              f.identity,
              { ...f.input, attemptId: "fe477381-15cc-4ca8-9a40-a004a01ee107" },
              request,
              context,
            ),
          ).toEqual({ type: "attempts-not-active" });
          expect(f.counts).toEqual(counts);
        },
      );
    }
});

describe("invitation-acceptance-response-loss", () => {
  it("F2 an accepted in-flight attempt with an expired token cannot issue a Session", async () => {
    const f = fixture("password", true);
    const append = f.store.appendToStream;
    const services = {
      ...f.services,
      eventStore: {
        ...f.store,
        appendToStream: async (input: Parameters<typeof append>[0]) => {
          if (input.events[0]?.payload.stage === "accepted") throw new Error("synthetic checkpoint fault");
          return append(input);
        },
      },
    };
    await expect(acceptInvitationAttempt(services, f.identity, f.input, request, context)).rejects.toThrow();
    const read = vi.mocked(f.identity.readInvitationAcceptanceAuthority).getMockImplementation()!;
    vi.mocked(f.identity.readInvitationAcceptanceAuthority).mockImplementation(async (params) => ({
      ...(await read(params)),
      tokenExpired: true,
    }));
    const before = { ...f.counts };
    expect(await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).toEqual({
      type: "accepted-reauth-required",
      attemptId,
    });
    expect(await lookupInvitationAttempt(f.services, f.identity, f.input, context)).toEqual({
      type: "accepted-reauth-required",
      attemptId,
    });
    expect(f.counts).toEqual(before);
    expect(start).not.toHaveBeenCalled();
  });
  it("does not treat revoked credential authority as a completed checkpoint", async () => {
    const f = fixture("password", true);
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    const state = await readAttempt(f.store, attemptId, context);
    vi.mocked(f.identity.readInvitationAcceptanceAuthority).mockResolvedValue({
      invitationId: f.input.invitationId,
      accountId: "acc_invited",
      roleKey: "viewer",
      email: "recipient@example.com",
      expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      accepted: true,
      tokenExpired: false,
      user: {
        userId: state!.binding.userId,
        passwordCredentialId: state!.binding.credentialId,
        passkeyCredentialIds: [],
        authMethods: [],
        emailVerified: true,
      },
    });
    await expect(lookupInvitationAttempt(f.services, f.identity, f.input, context)).rejects.toThrow();
    expect(f.counts.session).toBe(1);
    expect(f.counts.token).toBe(1);
  });
  it("invitation-acceptance-compatibility-floor retains completed attempts after deactivation and refuses new ones", async () => {
    const f = fixture("password", true);
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    const counts = { ...f.counts };
    Object.assign(invitationAttemptRollout, { active: false });
    expect((await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).type).toBe(
      "accepted-reauth-required",
    );
    expect(
      await acceptInvitationAttempt(
        f.services,
        f.identity,
        { ...f.input, attemptId: "fe477381-15cc-4ca8-9a40-a004a01ee107" },
        request,
        context,
      ),
    ).toEqual({ type: "attempts-not-active" });
    expect(f.counts).toEqual(counts);
  });
  it("a lost Session response and repeated lookup never create another Session or token", async () => {
    const f = fixture("password", true);
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    const before = { ...f.counts };
    expect(await lookupInvitationAttempt(f.services, f.identity, f.input, context)).toEqual({
      type: "accepted-reauth-required",
      attemptId,
    });
    expect((await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).type).toBe(
      "accepted-reauth-required",
    );
    expect(f.counts).toEqual(before);
    expect(f.identity.readInvitationAcceptanceAuthority).toHaveBeenCalled();
  });
  it("verifier-only lookup is inert and a different ceremony or Invitation conflicts", async () => {
    const f = fixture("password", true);
    expect(await lookupInvitationAttempt(f.services, f.identity, f.input, context)).toEqual({
      type: "ambiguous",
      attemptId,
    });
    expect(f.counts.session).toBe(0);
    await acceptInvitationAttempt(f.services, f.identity, f.input, request, context);
    await expect(
      acceptInvitationAttempt(f.services, f.identity, { ...f.input, challengeId: "cmd_other" }, request, context),
    ).rejects.toThrow();
    await expect(
      acceptInvitationAttempt(f.services, f.identity, { ...f.input, invitationId: "ivt_other" }, request, context),
    ).rejects.toThrow();
  });
});

describe("invitation-acceptance-session-generation-guard", () => {
  it("a guard-conflicted Session start leaves no Session or token and the replay starts one guarded Session", async () => {
    const f = fixture("password", true);
    const actual = await vi.importActual<typeof import("../../../support/runtime-support/services")>(
      "../../../support/runtime-support/services",
    );
    start.mockImplementation(actual.startInteractiveAuth);
    const sessionStore = createSessionEventStore();
    const authorityStreamId = toUserSessionAuthorityStreamId("usr_existing");
    let contending = true;
    let generation = 0;
    const sessions = createSessionRuntime({
      eventStore: {
        ...sessionStore.eventStore,
        readStream: async (input) => {
          const page = await sessionStore.eventStore.readStream(input);
          if (contending && input.streamId === authorityStreamId) {
            // A concurrent advance commits between this start's authority read and its guarded append.
            await sessionStore.eventStore.appendToStream({
              streamId: authorityStreamId,
              expectedVersion: generation === 0 ? "no_stream" : generation,
              context,
              events: [
                {
                  eventType: SESSION_GENERATION_ADVANCED_EVENT_TYPE,
                  payload: { userId: "usr_existing", sessionGeneration: (generation += 1) },
                },
              ],
            });
          }
          return page;
        },
      },
      checkpointStore: {} as never,
      db: { query: vi.fn(async () => ({ rows: [] })) } as never,
    });
    const baseQuery = (f.services.db as unknown as { query: (sql: string, values?: unknown[]) => Promise<unknown> })
      .query;
    const tokenWrites: unknown[][] = [];
    const query = vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM auth_identity_accounts")) return { rows: [{ account_id: "acc_invited" }] };
      if (sql.includes("INSERT INTO identity_session_tokens")) tokenWrites.push(values);
      return baseQuery(sql, values);
    });
    const services = {
      ...f.services,
      db: { query },
      sessionEpochs: createAuthSessionEpochsFake({ query } as AuthServices["db"]),
      auth: { ...f.services.auth, issueOpaqueToken: () => "synthetic-guarded-session-secret" },
      sessions,
    } as unknown as AuthServices;

    await expect(acceptInvitationAttempt(services, f.identity, f.input, request, context)).rejects.toMatchObject({
      code: "concurrency_conflict",
    });
    const attempted = (await readAttempt(f.store, attemptId, context))!;
    expect(attempted.stage).not.toBe("completed");
    expect(await sessions.getSessionState(attempted.binding.sessionId)).toBeNull();
    expect(sessionStore.streams.get(toSessionStreamId(attempted.binding.sessionId)) ?? []).toEqual([]);
    expect(tokenWrites).toEqual([]);

    contending = false;
    const replayed = await acceptInvitationAttempt(services, f.identity, f.input, request, context);

    expect(replayed.type).toBe("session-started");
    expect(await sessions.getSessionState(attempted.binding.sessionId)).toMatchObject({
      status: "active",
      sessionGeneration: generation,
    });
    expect(generation).toBeGreaterThan(0);
    expect(tokenWrites).toHaveLength(1);
    expect(tokenWrites[0]?.[0]).toBe(attempted.binding.sessionId);
    expect((await readAttempt(f.store, attemptId, context))?.stage).toBe("completed");
  });
});

describe("invitation-acceptance-attempt-lock", () => {
  const noEffects = { registration: 0, acceptance: 0, email: 0, credential: 0, session: 0, token: 0, store: 0 };
  const key = "auth:invitation-acceptance:" + context.tenantId + ":ivt_invited";

  it("holds the attempt lock on the direct lock pool and never on the transaction-pooled query pool", async () => {
    const f = fixture("password", true);
    expect((await acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).type).toBe(
      "session-started",
    );
    const lockStatements = f.lockQuery.mock.calls.map(([sql]) => sql);
    expect(lockStatements[0]).toContain("pg_try_advisory_lock");
    expect(lockStatements.at(-1)).toContain("pg_advisory_unlock");
    expect(f.lockQuery.mock.calls.map((call) => (call as unknown[])[1])).toEqual([[key], [key]]);
    // Transaction locks (credentials) may use the query pool; a session lock such as the attempt's may not.
    expect(f.query.mock.calls.filter(([sql]) => /advisory_(?!xact_)/.test(sql))).toEqual([]);
    expect(f.lockRelease).toHaveBeenCalledTimes(1);
    expect(f.lockRelease).toHaveBeenCalledWith(undefined);
  });

  it("refuses without a direct lock pool before reading or writing the attempt", async () => {
    const f = fixture("password", false);
    const services = { ...f.services, pendingRegistrationLocks: undefined } as AuthServices;
    await expect(acceptInvitationAttempt(services, f.identity, f.input, request, context)).rejects.toMatchObject({
      code: "invitation_attempt_ambiguous",
    });
    expect(f.identity.readInvitationAcceptanceAuthority).not.toHaveBeenCalled();
    expect(await readAttempt(f.store, attemptId, context)).toBeNull();
    expect(f.counts).toEqual(noEffects);
  });

  it("a lock loser writes nothing and releases its lock connection", async () => {
    const f = fixture("password", false);
    f.lock.held = false;
    await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).rejects.toMatchObject({
      code: "invitation_attempt_ambiguous",
    });
    expect(f.lockQuery.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes("pg_advisory_unlock"))).toEqual([]);
    expect(await readAttempt(f.store, attemptId, context)).toBeNull();
    expect(f.counts).toEqual(noEffects);
    expect(f.lockRelease).toHaveBeenCalledWith(undefined);
  });

  it("an unlock that does not release the lock reports an ambiguous attempt and discards the lock connection", async () => {
    const f = fixture("password", true);
    f.lock.released = false;
    await expect(acceptInvitationAttempt(f.services, f.identity, f.input, request, context)).rejects.toMatchObject({
      code: "invitation_attempt_ambiguous",
    });
    expect(f.lockRelease).toHaveBeenCalledWith(expect.objectContaining({ code: "invitation_attempt_ambiguous" }));
  });
});
