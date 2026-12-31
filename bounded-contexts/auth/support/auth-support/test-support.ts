import { vi } from "vitest";
import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import type { AuthServices, AuthSessionMembership } from "../runtime-support/services";
import type { AuthSessionEpochs } from "../../features/sessions/api/owner-epochs";
import type * as attemptCounts from "../../features/sign-in/read-model/attempt-counts";

/** Unit orchestration only; SQL closure and receipts are exercised by the DB proof. */
export function createAuthSessionEpochsFake(db: AuthServices["db"]): AuthSessionEpochs {
  return {
    transaction: (_keys, work) => work(db),
    source: async () => {
      throw new Error("Canonical epoch capture requires the DB fixture");
    },
    enrollOnClient: async () => undefined,
    settleClosure: async () => undefined,
    closeEndedSession: async () => true,
  };
}

/**
 * The store's sign-in evidence over fakes that answer no SQL: no first proof
 * overtakes a sign-in here. What one does to it is the DB proof's
 * (`features/sign-in/api/first-proof.db.test.ts`).
 */
export const signInEvidenceFake = {
  readSignInClock: async () => "2026-12-01T00:00:00.000Z",
  evidenceOf: () => ({ since: "2026-12-01T00:00:00.000Z" }),
  writeSignInCredential: <Result>(
    pool: AuthServices["db"],
    _signIn: unknown,
    write: (db: AuthServices["db"]) => Promise<Result>,
  ) => write(pool),
  SignInEndedError: class extends Error {},
  requireLiveSession: async () => undefined,
  stopOtherSignIns: async () => undefined,
};

const attemptsMade = new Map<string, { attempts: number; resetsAt: number }>();
const attemptId = ({ surface, key }: Readonly<{ surface: string; key: string }>) => `${surface}:${key}`;

/**
 * The shared attempt counts over fakes that answer no SQL. Counting them once
 * for every process is the DB proof's (`features/sign-in/read-model/attempt-counts.db.test.ts`).
 */
export const attemptCountsFake: Pick<typeof attemptCounts, "countAttempts" | "uncountAttempts"> = {
  countAttempts: async (_db, keys) =>
    keys.map((key) => {
      const now = Date.now();
      const made = attemptsMade.get(attemptId(key));
      const counted =
        made && made.resetsAt > now
          ? { ...made, attempts: made.attempts + 1 }
          : { attempts: 1, resetsAt: now + key.windowMs };
      attemptsMade.set(attemptId(key), counted);
      return { attempts: counted.attempts, retryAfterSeconds: Math.max(Math.ceil((counted.resetsAt - now) / 1000), 1) };
    }),
  uncountAttempts: async (_db, keys) => {
    for (const key of keys) {
      const made = attemptsMade.get(attemptId(key));
      if (made) made.attempts = Math.max(Math.min(made.attempts, key.max) - 1, 0);
    }
  },
};

export function forgetAttempts() {
  attemptsMade.clear();
}

const DEFAULT_MEMBERSHIP: AuthSessionMembership = {
  membershipId: "mbr_test",
  accountId: "acc_test",
  roleKey: "owner",
  status: "active",
  rolePermissions: ROLE_PERMISSIONS.owner,
};

type AuthServicesFakeSession = Readonly<{
  session_id: string;
  user_id: string;
  account_id: string;
  available_account_ids: readonly string[];
  authentication_method: string;
  status: string;
  expires_at: string;
  updated_at: string;
}>;

const DEFAULT_SESSION: AuthServicesFakeSession = {
  session_id: "ses_test",
  user_id: "usr_test",
  account_id: "acc_test",
  available_account_ids: ["acc_test"],
  authentication_method: "password",
  status: "active",
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  updated_at: new Date().toISOString(),
};

export type AuthServicesFakeOverrides = Readonly<{
  db?: unknown;
  auth?: Record<string, unknown>;
  identity?: Record<string, unknown>;
  sessions?: Record<string, unknown>;
  registrationAdmission?: Record<string, unknown>;
  session?: Partial<AuthServicesFakeSession>;
  memberships?: readonly AuthSessionMembership[];
  [key: string]: unknown;
}>;

/** What a mocked database was asked to email, as `recipient: title`. */
export function queuedEmails(calls: readonly (readonly unknown[])[]) {
  return calls
    .filter(([sql]) => String(sql).includes("INSERT INTO notification_outbox"))
    .map(([, params]) => {
      const [message, channel] = [6, 7].map((at) => JSON.parse(String((params as readonly unknown[])[at])));
      return `${channel.to[0].email}: ${message.title}`;
    });
}

/**
 * Shared AuthServices test double. The `sessions.commandHandler` /
 * `sessions.getSession` pair below was previously re-implemented
 * near-identically across passkey and social-login route tests; route test
 * files compose this baseline with their own db/identity overrides (plain
 * object spread -- the same shallow-merge convention `services.ts` uses for
 * `registrationAdmission`).
 */
export function createAuthServicesFake(overrides: AuthServicesFakeOverrides = {}): AuthServices {
  const { db, auth, identity, sessions, registrationAdmission, session, memberships, ...rest } = overrides;
  const resolvedSession = { ...DEFAULT_SESSION, ...session };
  const resolvedMemberships = memberships ?? [DEFAULT_MEMBERSHIP];
  const resolvedDb = (db ?? { query: vi.fn(async () => ({ rows: [] })) }) as AuthServices["db"];

  return {
    db: resolvedDb,
    pool: { query: resolvedDb.query, connect: vi.fn(async () => ({ query: resolvedDb.query, release: vi.fn() })) },
    sessionEpochs: createAuthSessionEpochsFake(resolvedDb),
    eventStore: { appendToStream: vi.fn(async () => ({ version: 1 })) },
    auth: {
      issueOpaqueToken: vi.fn((prefix: string) => `${prefix}_token`),
      issueChallenge: vi.fn(() => "challenge_value"),
      hashSecret: vi.fn((value: string) => `hashed:${value}`),
      verifySecret: vi.fn(() => true),
      hashPassword: vi.fn(async (value: string) => `password:${value}`),
      verifyPassword: vi.fn(async () => ({ valid: true })),
      ...auth,
    },
    identity: {
      normalizeEmail: vi.fn((value: string) => value.trim().toLowerCase()),
      getUser: vi.fn(async () => ({ user_id: resolvedSession.user_id, status: "active" })),
      getUserByEmail: vi.fn(async () => null),
      getUserByPhone: vi.fn(async () => null),
      findPendingInvitationByEmail: vi.fn(async () => null),
      listActiveMembershipsForUser: vi.fn(async () => resolvedMemberships),
      getActiveMembershipForUserAccount: vi.fn(async () => resolvedMemberships[0] ?? null),
      ...identity,
    },
    sessions: {
      commandHandler: vi.fn(async (input: { command: Record<string, unknown> }) => ({
        version: 1,
        state: {
          id: input.command.sessionId,
          userId: input.command.userId,
          accountId: input.command.accountId,
          availableAccountIds: input.command.availableAccountIds,
          authenticationMethod: input.command.authenticationMethod,
          status: "active",
          expiresAt: input.command.expiresAt,
        },
        storedEvents: [{ recordedAt: new Date().toISOString() }],
      })),
      getSession: vi.fn(async () => resolvedSession),
      // Projection-miss fallback read (`getSessionForAuth`). These fakes always
      // hit the projection above, so the default is the fail-closed answer.
      readAuthenticatedSession: vi.fn(async () => null),
      ...sessions,
    },
    registrationAdmission: {
      mode: "open",
      disposableEmailMode: "enforce",
      disposableEmailDomains: ["mailinator.com"],
      ...registrationAdmission,
    },
    socialLoginProviders: [],
    adminGoogleWorkspaceSso: null,
    notificationOutbox: { enqueueNotification: vi.fn(async () => undefined) },
    projectors: [],
    ...rest,
  } as unknown as AuthServices;
}
