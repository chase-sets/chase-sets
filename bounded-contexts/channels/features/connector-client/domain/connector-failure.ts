import { closedRecord } from "./extension-records";
import type { ExecutorResult } from "./operation-protocol";

// Issue: https://github.com/chase-sets/chase-sets/issues/13737
// Why the connector could not finish its last piece of work, as a closed kind. Nothing from a page,
// a credential or an order is ever part of it: only these words, the connection and the time are kept.

export const connectorFailureKinds = [
  /** Chase Sets did not answer, or answered that it could not take the request. */
  "chase-sets-unavailable",
  /** The run ended on an error of its own. */
  "stopped",
  /** Work was taken but could not be started, so nothing was sent to TCGplayer for it. */
  "work-not-started",
  /** A change was sent to TCGplayer and nothing proves whether it was saved. */
  "change-not-confirmed",
  /** The work ended, and Chase Sets has not confirmed that it received the result. */
  "result-not-confirmed",
  /** TCGplayer asked for a sign-in. */
  "sign-in",
  /** This browser is signed in to TCGplayer as another seller. */
  "wrong-seller",
  /** TCGplayer did not answer a read, or its answer could not be used. */
  "read-failed",
  /** TCGplayer turned a market price read away, so prices are left alone for a day. Nothing else waits for it. */
  "market-refused",
] as const;
export type ConnectorFailureKind = (typeof connectorFailureKinds)[number];

/** What went right, from the least to the most it proves. */
type ConnectorSuccess =
  /** Chase Sets accepted a request. */
  | "answered"
  /** The seller opened their connection page from the extension, which is where an unconfirmed change is checked. */
  | "page-opened"
  /** Chase Sets accepted a result that neither finished nor failed, such as work handed back. */
  | "reported"
  /** TCGplayer answered as the right seller. The read or the work it was for may still fail. */
  | "signed-in"
  /** TCGplayer answered a public read, which needs no sign-in, and Chase Sets took the answer. */
  | "read-public"
  /** TCGplayer answered a signed-in read and Chase Sets took the answer. */
  | "read"
  /** Market prices may be read: no stop, or it is over. */
  | "market-open"
  /** Chase Sets accepted a finished export or order pull, which only read from TCGplayer. */
  | "finished-read"
  /** Chase Sets accepted the result of a finished change. */
  | "finished";
export type ConnectorEvent = ConnectorSuccess | ConnectorFailureKind;

/** Work that finished says nothing about market prices. */
const workFailures = connectorFailureKinds.filter((kind) => kind !== "market-refused");

/** The failures each success ends. An idle run proves only that Chase Sets answers, so it ends no TCGplayer failure. */
const ends: Readonly<Record<ConnectorSuccess, readonly ConnectorFailureKind[]>> = {
  answered: ["chase-sets-unavailable", "stopped"],
  "page-opened": ["change-not-confirmed"],
  reported: ["result-not-confirmed"],
  "signed-in": ["sign-in", "wrong-seller"],
  "read-public": ["result-not-confirmed", "read-failed"],
  read: ["result-not-confirmed", "read-failed", "sign-in", "wrong-seller"],
  "market-open": ["market-refused"],
  "finished-read": workFailures.filter((kind) => kind !== "change-not-confirmed"),
  finished: workFailures,
};

/**
 * Failures only the seller can settle. The others pass by themselves and are cleared sooner, so one of
 * them never takes the place of one of these.
 */
const needsSeller: readonly ConnectorFailureKind[] = ["change-not-confirmed", "sign-in", "wrong-seller"];

export type ConnectorFailure = Readonly<{
  kind: ConnectorFailureKind;
  /** When it was recorded, by this browser's clock. */
  at: string;
}>;
export type KeptConnectorFailure = ConnectorFailure & Readonly<{ connectionId: string }>;

const isFailure = (value: unknown): value is ConnectorFailureKind =>
  connectorFailureKinds.some((kind) => kind === value);

/**
 * The failure still standing after a run's events, in order: a later failure replaces it unless only the
 * standing one needs the seller, and a success may end it. Stopped price reads are a wait and not a fault, so
 * they take the place of a failed read only, which they may have caused, and keep the time they were first said.
 */
export function standingFailure(
  kept: KeptConnectorFailure | null,
  events: readonly ConnectorEvent[],
  connectionId: string,
  at: string,
): KeptConnectorFailure | null {
  let standing = kept?.connectionId === connectionId ? kept : null;
  for (const event of events) {
    if (isFailure(event)) {
      if (
        !standing ||
        (event === "market-refused"
          ? standing.kind === "read-failed"
          : !needsSeller.includes(standing.kind) || needsSeller.includes(event))
      )
        standing = { connectionId, kind: event, at };
    } else if (standing && ends[event].includes(standing.kind)) standing = null;
  }
  return standing;
}

/** The retained record, or null for anything this module did not write. */
export function parseKeptFailure(value: unknown): KeptConnectorFailure | null {
  try {
    const { connectionId, kind, at } = closedRecord(value, ["connectionId", "kind", "at"]);
    if (typeof connectionId !== "string" || !connectionId || !isFailure(kind) || typeof at !== "string") return null;
    return new Date(at).toISOString() === at ? { connectionId, kind, at } : null;
  } catch {
    return null;
  }
}

/** Finished work that only read from TCGplayer, so it proves nothing about an earlier change. */
const finishedReads: readonly string[] = [
  "live-export-complete",
  "order-pull-complete",
  "order-pull-gaps",
  "order-pull-pending",
  "continuation-required",
];

/** What an accepted report says about its work, or null when it neither finished nor failed. */
export function reportEvent(
  outcomes: ExecutorResult["outcomes"],
): "finished" | "finished-read" | ConnectorFailureKind | null {
  let finished: "finished" | "finished-read" | null = null;
  let failure: ConnectorFailureKind | null = null;
  for (const { outcome } of outcomes) {
    if (outcome.kind === "outcome-unknown") return "change-not-confirmed";
    if (outcome.kind === "not-attempted")
      failure ??=
        outcome.reason === "session-unavailable"
          ? "sign-in"
          : outcome.reason === "detail-unavailable"
            ? "read-failed"
            : "work-not-started";
    else if (outcome.kind === "live-export-unknown" || outcome.kind === "order-pull-unknown")
      failure ??=
        outcome.reason === "session-lost"
          ? "sign-in"
          : outcome.reason === "admission-ambiguous"
            ? "result-not-confirmed"
            : "read-failed";
    // Work handed back or held says nothing by itself. A hold has its own words.
    else if (finishedReads.includes(outcome.kind)) finished ??= "finished-read";
    else if (outcome.kind !== "abandoned" || outcome.reason === "staged-satisfied") finished = "finished";
  }
  return failure ?? finished;
}

/** The failure in a TCGplayer read's own closed answer. */
export function readEvent(kind: string): ConnectorFailureKind {
  return kind === "sign-in" || kind === "wrong-seller" ? kind : "read-failed";
}
