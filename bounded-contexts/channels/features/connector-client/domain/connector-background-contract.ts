import type { TrustedStorageArea } from "./extension-credential-custody";
import type { ConnectorFailure } from "./connector-failure";
import { closedRecord, type ExtensionProfileState, type ExtensionPauseReason } from "./extension-records";
import type { CoordinatorInput, CoordinatorResult } from "./operation-coordinator";

/**
 * What a caller may ask of the transport for one request. `beforeSend` is asked after the
 * transport's own checks and waits (such as the browser permission check), directly before the
 * request leaves; false refuses the request. The transport awaits it and then fetches at once, so an
 * asynchronous answer (the budget confirming it still holds its slot) is as final as a synchronous one.
 */
export type ConnectorRequestOptions = Readonly<{ beforeSend?: () => boolean | Promise<boolean> }>;

export type ConnectorCommand = Readonly<{ type: "start-pairing" | "pause" | "resume" | "unpair" | "status" }>;
/**
 * Why the last Pair did not finish, so the seller can be told what to do next. The platform's
 * authorization refusal does not separate a missing sign-in from a missing permission, and a
 * connection that is not active cannot open a pairing request, so it reads as a missing one.
 */
export const connectorPairingFailures = [
  "sign-in-needed",
  "pairing-code-missing",
  "pairing-code-ambiguous",
  "cancelled",
  "network",
  "refused",
  "unavailable",
] as const;
export type ConnectorPairingFailure = (typeof connectorPairingFailures)[number];
export type ConnectorStatus = Readonly<{
  state: ExtensionProfileState;
  connectionId: string | null;
  pauseReason: ExtensionPauseReason | null;
  pollWindowSeconds: number | null;
  pollWindowClamped: boolean;
  stagedHold?: CoordinatorResult["stagedHold"];
  needsHistoryAccess?: boolean;
  /** Present only while unpaired after a Pair that did not finish. */
  pairingFailure?: ConnectorPairingFailure;
  /**
   * Present only while paired after the platform refused this pairing's last claim or report (403),
   * as it does once the person who paired is no longer on the seller account. The pairing still
   * sends in what it sees but is given no work, so nothing syncs until someone on the account pairs
   * again from the connection page. An accepted claim ends it.
   */
  workRefused?: true;
  /**
   * Present only while paired after the extension could not finish its last piece of work: a closed
   * kind and the time, never what was being worked on. The next success of that sort ends it.
   */
  lastFailure?: ConnectorFailure;
}>;
/** Who sent an external message, as the browser reports it. */
export type ConnectorExternalSender = Readonly<{
  /** Set only when another extension sent it. */
  id?: string;
  origin?: string;
  url?: string;
  frameId?: number;
  hasTab: boolean;
  documentLifecycle?: string;
}>;
/**
 * Everything the connection page learns from asking the extension to pair. `paired` means this
 * browser now holds a working pairing for the connection asked for; `failed` says why Pair did not
 * finish, as the popup would; `paired-elsewhere` means the extension did not try because it holds
 * a pairing to another connection, which it does not name; `not-started` means it did not try for
 * any other reason (it is busy, was asked too often, or holds a pairing the platform refuses work
 * but has not ended); `refused` means the message or its sender was not accepted. No code, token
 * or other secret is ever part of it.
 */
export type ConnectorExternalPairingReply =
  | Readonly<{ outcome: "paired" }>
  | Readonly<{ outcome: "failed"; reason: ConnectorPairingFailure }>
  | Readonly<{ outcome: "paired-elsewhere" }>
  | Readonly<{ outcome: "not-started" }>
  | Readonly<{ outcome: "refused" }>;
type Sender = Readonly<{ id?: string; origin?: string }>;
type Result = Readonly<{ ok: true; status: ConnectorStatus }> | Readonly<{ ok: false; error: "message-refused" }>;
export type ConnectorBackgroundPorts = Readonly<{
  storage: TrustedStorageArea;
  session: TrustedStorageArea;
  alarms: Readonly<{
    get(name: string): Promise<Readonly<{ scheduledTime: number; periodInMinutes?: number }> | undefined>;
    create(name: string, schedule: Readonly<{ when?: number; periodInMinutes?: number }>): Promise<void>;
    clear(name: string): Promise<void>;
    onAlarm(listener: (alarm: Readonly<{ name: string }>) => Promise<void>): void;
  }>;
  identity: Readonly<{ launchWebAuthFlow(details: Readonly<{ url: string; interactive: true }>): Promise<string> }>;
  action: Readonly<{
    onClicked(listener: () => Promise<void>): void;
    setBadge(status: ConnectorStatus): Promise<void>;
    setTitle(status: ConnectorStatus): Promise<void>;
    openPage(url: string): Promise<void>;
  }>;
  runtime: Readonly<{
    id: string;
    onInstalled(listener: (details: Readonly<{ reason: string }>) => Promise<void>): void;
    onStartup(listener: () => Promise<void>): void;
    onMessage(listener: (message: unknown, sender: Sender) => Promise<Result>): void;
    /**
     * Messages from web pages the manifest's `externally_connectable` admits. The listener answers
     * null, at once, for a message that is not the connection page's pairing request, and otherwise
     * a promise of the only answer that page gets.
     */
    onMessageExternal?(
      listener: (message: unknown, sender: ConnectorExternalSender) => Promise<ConnectorExternalPairingReply> | null,
    ): void;
  }>;
  sweep: Readonly<{
    inspect?(): Promise<"ready" | "upgrade-required" | "cleanup-failed">;
    run(
      input: Readonly<{ reason: "boot" | "work" | "unpair" | "retention"; deleteAll: boolean }>,
    ): Promise<Readonly<{ ok: boolean; nextDeadline: number | null; error?: "upgrade-required" | "cleanup-failed" }>>;
  }>;
  transport: Readonly<{
    platformOrigin: string;
    clientId: string;
    /** Platform profile may reuse a separately pinned extension identity; seller defaults remain unchanged. */
    extensionId?: string;
    redirectUri?: string;
    request(request: Request, options?: ConnectorRequestOptions): Promise<Response>;
    coordinate?(input: CoordinatorInput): Promise<CoordinatorResult>;
  }>;
  clock: Readonly<{ now(): number }>;
  wait?(ms: number): Promise<void>;
}>;

export function parseConnectorCommand(value: unknown): ConnectorCommand | null {
  try {
    const row = closedRecord(value, ["type"]);
    return ["start-pairing", "pause", "resume", "unpair", "status"].includes(row.type as string)
      ? { type: row.type as ConnectorCommand["type"] }
      : null;
  } catch {
    return null;
  }
}

export function acceptsConnectorSender(sender: Sender, id: string): boolean {
  return sender.id === id && sender.origin === `chrome-extension://${id}`;
}
