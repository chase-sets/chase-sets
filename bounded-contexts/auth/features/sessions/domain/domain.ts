import { isSyntheticAuthSessionId } from "@chase-sets/auth-context";
import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import type { AccountId, SessionId, UserId } from "@chase-sets/primitives/typed-ids";
import { unhandledVariantMessage } from "@chase-sets/primitives/unhandled-variant";
import type { AuthMethod } from "./auth-flow";
import { isSessionGeneration, sessionGenerationOf } from "./session-generation";

type SessionStatus = "active" | "revoked" | "expired";
type EmptyEventData = Readonly<Record<string, never>>;

const EMPTY_EVENT_DATA: EmptyEventData = {};

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

/** A session command the session's state refuses: who asked may be told, and nothing is recorded. */
export type SessionRefusalCode = "not-active" | "account-required" | "account-unavailable" | "account-current";

export class SessionRefusalError extends Error {
  constructor(
    readonly code: SessionRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "SessionRefusalError";
  }
}

function assertNever(value: never): never {
  throw new Error(unhandledVariantMessage(value));
}

function toSortedUniqueList<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

export type SessionState = Readonly<{
  id: SessionId | null;
  userId: UserId | null;
  accountId: AccountId | null;
  availableAccountIds: readonly string[];
  authenticationMethod: AuthMethod | null;
  adminWorkspaceSso?: true;
  status: SessionStatus;
  expiresAt: string | null;
  /** The User Session Authority generation this Session started in; `null` when its start event is malformed. */
  sessionGeneration: number | null;
}>;

export const initialSessionState: SessionState = {
  id: null,
  userId: null,
  accountId: null,
  availableAccountIds: [],
  authenticationMethod: null,
  status: "active",
  expiresAt: null,
  sessionGeneration: 0,
};

/** What a caller asks for. The generation is never caller-chosen: the start guard reads it from authority. */
export type StartSessionRequest = Readonly<{
  type: "StartSession";
  sessionId: SessionId;
  userId: UserId;
  accountId: AccountId;
  availableAccountIds: string[];
  authenticationMethod: AuthMethod;
  adminWorkspaceSso?: true;
  expiresAt: string;
}>;

export type StartSessionCommand = StartSessionRequest &
  Readonly<{
    sessionGeneration: number;
  }>;

export type SwitchSessionAccountCommand = Readonly<{
  type: "SwitchSessionAccount";
  accountId: AccountId;
}>;

export type RevokeSessionCommand = Readonly<{ type: "RevokeSession" }>;
export type ExpireSessionCommand = Readonly<{ type: "ExpireSession" }>;

export type SessionLifecycleCommand = SwitchSessionAccountCommand | RevokeSessionCommand | ExpireSessionCommand;

export type SessionCommand = StartSessionCommand | SessionLifecycleCommand;

/** The commands `SessionServices.commandHandler` accepts; a start is completed by its generation guard. */
export type SessionCommandRequest = StartSessionRequest | SessionLifecycleCommand;

export type SessionStartedEvent = DomainEvent<
  "auth.session.started",
  Readonly<{
    sessionId: SessionId;
    userId: UserId;
    accountId: AccountId;
    availableAccountIds: string[];
    authenticationMethod: AuthMethod;
    adminWorkspaceSso?: true;
    expiresAt: string;
    /** Absent on every start recorded before the Session Generation floor; read as 0. */
    sessionGeneration?: number;
  }>
>;

export type SessionAccountSwitchedEvent = DomainEvent<
  "auth.session.account-switched",
  Readonly<{ accountId: AccountId }>
>;
export type SessionRevokedEvent = DomainEvent<"auth.session.revoked", EmptyEventData>;
export type SessionExpiredEvent = DomainEvent<"auth.session.expired", EmptyEventData>;

export type SessionEvent =
  | SessionStartedEvent
  | SessionAccountSwitchedEvent
  | SessionRevokedEvent
  | SessionExpiredEvent;

export const decideSession: AggregateDecider<SessionState, SessionCommand, SessionEvent> = (state, command) => {
  switch (command.type) {
    case "StartSession":
      assert(state.id === null, "Session has already been started.");
      assert(!isSyntheticAuthSessionId(command.sessionId), "A synthetic actor handle cannot start a Session.");
      assert(isSessionGeneration(command.sessionGeneration), "Session start requires its authority generation.");
      assert(
        !command.adminWorkspaceSso || command.authenticationMethod === "google",
        "Admin Workspace SSO requires Google.",
      );
      return [
        {
          type: "auth.session.started",
          data: {
            sessionId: command.sessionId,
            userId: command.userId,
            accountId: command.accountId,
            availableAccountIds: [...toSortedUniqueList(command.availableAccountIds)],
            authenticationMethod: command.authenticationMethod,
            ...(command.adminWorkspaceSso === true ? { adminWorkspaceSso: true } : {}),
            expiresAt: command.expiresAt,
            sessionGeneration: command.sessionGeneration,
          },
        },
      ];
    case "SwitchSessionAccount":
      requireActiveSession(state);
      if (typeof command.accountId !== "string" || !command.accountId)
        throw new SessionRefusalError("account-required", "Session switch requires an account.");
      if (!state.availableAccountIds.includes(command.accountId))
        throw new SessionRefusalError("account-unavailable", "Session cannot switch to an unavailable account.");
      if (state.accountId === command.accountId)
        throw new SessionRefusalError("account-current", "Session is already active for that account.");
      return [
        {
          type: "auth.session.account-switched",
          data: { accountId: command.accountId },
        },
      ];
    case "RevokeSession":
      // A revoke of a revoked session has already happened, so a retry records nothing and succeeds.
      assert(state.id !== null, "Session must be created first.");
      if (state.status === "revoked") return [];
      requireActiveSession(state);
      return [{ type: "auth.session.revoked", data: EMPTY_EVENT_DATA }];
    case "ExpireSession":
      requireActiveSession(state);
      return [{ type: "auth.session.expired", data: EMPTY_EVENT_DATA }];
    default:
      return assertNever(command);
  }
};

export const evolveSession: AggregateEvolver<SessionState, SessionEvent> = (state, event) => {
  switch (event.type) {
    case "auth.session.started":
      return {
        id: event.data.sessionId,
        userId: event.data.userId,
        accountId: event.data.accountId,
        availableAccountIds: event.data.availableAccountIds,
        authenticationMethod: event.data.authenticationMethod,
        ...(event.data.authenticationMethod === "google" && event.data.adminWorkspaceSso === true
          ? { adminWorkspaceSso: true }
          : {}),
        status: "active",
        expiresAt: event.data.expiresAt,
        sessionGeneration: sessionGenerationOf(event.data),
      };
    case "auth.session.account-switched":
      return { ...state, accountId: event.data.accountId };
    case "auth.session.revoked":
      return { ...state, status: "revoked" };
    case "auth.session.expired":
      return { ...state, status: "expired" };
    default:
      return assertNever(event);
  }
};

function requireActiveSession(state: SessionState) {
  assert(state.id !== null, "Session must be created first.");
  if (state.status !== "active") throw new SessionRefusalError("not-active", "Only active sessions can change.");
}
