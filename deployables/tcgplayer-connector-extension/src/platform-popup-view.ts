import type { OperatorFailureCode } from "@chase-sets/catalog/client";
import type { ConnectorPairingFailure } from "@chase-sets/channels/client";

/** What the seller reads when Pair did not finish, and what to do next. */
export const pairingFailureMessages: Readonly<Record<ConnectorPairingFailure, string>> = {
  "sign-in-needed":
    "Sign in to Chase Sets in this browser with the account that manages your TCGplayer connection, then click Pair this browser again.",
  "pairing-code-missing":
    "Chase Sets isn't expecting this browser yet. On Chase Sets, open your active TCGplayer connection and choose Pair this browser's extension, then click Pair this browser here within 10 minutes.",
  "pairing-code-ambiguous":
    "More than one connection is waiting to pair. On Chase Sets, choose Pair this browser's extension again on the connection you want, then click Pair this browser here.",
  cancelled: "Pairing was closed before it finished. Click Pair this browser to try again.",
  network: "Chase Sets couldn't be reached. Check your internet connection, then try again.",
  refused:
    "Chase Sets didn't accept this pairing. On Chase Sets, choose Pair this browser's extension on your connection again, then click Pair this browser here.",
  unavailable: "The extension couldn't start pairing. Close this window, open it again, then try again.",
};

/**
 * What the seller reads while paired but refused work by Chase Sets, which happens once the person
 * who paired is no longer on the seller account. This browser holds the old pairing until Chase
 * Sets ends it, which the connection page's action does, and that action then finishes pairing in
 * this browser. Pair is offered for when it did not: it asks Chase Sets first and pairs only once
 * the old pairing has ended, so before that action it changes nothing.
 */
export const workRefusedView = {
  state: "Needs pairing again",
  detail:
    "Chase Sets isn't giving this browser work, so TCGplayer sync has stopped. This usually means the person who paired it is no longer on your seller account. On Chase Sets, open your TCGplayer connection and choose Pair this browser's extension. If this browser still isn't paired after that, click Pair this browser here.",
} as const;

const sellerStates: Readonly<Record<string, string>> = {
  unpaired: "Not paired",
  "pairing-pending": "Pairing...",
  "paired-idle": "Paired",
  paused: "Paused",
  unpairing: "Unpairing...",
  revoked: "Pairing ended. Pair again to continue.",
  "cleanup-pending": "Finishing cleanup...",
  "re-pair-required": "Pair again to continue.",
  "upgrade-required": "Update the extension to continue.",
};
const pairableStates = new Set(["unpaired", "re-pair-required", "revoked"]);

export type SellerView = Readonly<{ state: string; detail: string | null; canPair: boolean }>;

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/** The seller connection as the popup shows it, from the background's `connector-status` answer. */
export function sellerView(value: unknown): SellerView {
  const answer = record(value);
  const status = answer?.ok === true ? record(answer.status) : null;
  const state = typeof status?.state === "string" ? status.state : null;
  if (!state || !Object.hasOwn(sellerStates, state)) return { state: "Unavailable", detail: null, canPair: false };
  if (state === "paired-idle" && status?.workRefused === true) return { ...workRefusedView, canPair: true };
  if (state === "paired-idle")
    return {
      state: sellerStates[state]!,
      detail: typeof answer?.lastFailure === "string" ? answer.lastFailure : null,
      canPair: false,
    };
  const failure = status?.pairingFailure;
  const detail =
    typeof failure === "string" && Object.hasOwn(pairingFailureMessages, failure)
      ? pairingFailureMessages[failure as ConnectorPairingFailure]
      : null;
  return { state: sellerStates[state]!, detail, canPair: pairableStates.has(state) };
}

/** A Catalog operator environment's state, as its background answers it. */
export function catalogState(value: unknown): string {
  const state = record(value)?.state;
  return typeof state === "string" ? state : "Unavailable";
}

const catalogEnvironments = ["staging", "production"] as const;

/** Asks each Catalog environment for its status on its own, so one that does not answer never hides the other. */
export function readCatalog(send: (message: { action: "status"; environment: string }) => Promise<unknown>) {
  return Promise.all(
    catalogEnvironments.map(async (environment) => {
      try {
        return await send({ action: "status", environment });
      } catch {
        return { state: "unavailable" };
      }
    }),
  );
}

/**
 * What the operator reads for each kind of failed check for work, or failed work. Catalog's own
 * words, repeated here because importing them gives the background worker a shared chunk, which the
 * build refuses. A test keeps the two the same.
 */
export const catalogFailureMessages: Readonly<Record<OperatorFailureCode, string>> = {
  "poll-unavailable": "Chase Sets wasn't available, so no work was picked up.",
  "poll-refused": "Chase Sets refused the check for work.",
  "poll-invalid-response": "The answer from Chase Sets couldn't be read. The extension may need an update.",
  "poll-exception": "The extension hit a problem while checking for work.",
  "dispatch-unavailable": "Chase Sets didn't confirm it received the result.",
  "dispatch-refused": "Chase Sets didn't accept the result.",
  "dispatch-expired":
    "The request ran out of time before a result was sent. Check this computer's clock if it keeps happening.",
  "dispatch-exception": "The extension hit a problem while doing the work, so there is no result.",
};
const failureTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

/** One line for each environment's failures, naming the environment and when it happened. */
export function catalogFailures(values: readonly unknown[]): string[] {
  return catalogEnvironments.flatMap((environment, index) => {
    const failures = record(values[index])?.failures;
    if (!Array.isArray(failures)) return [];
    return failures.flatMap((value: unknown) => {
      const { code, at } = record(value) ?? {};
      if (typeof code !== "string" || !Object.hasOwn(catalogFailureMessages, code)) return [];
      if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) return [];
      const message = catalogFailureMessages[code as OperatorFailureCode];
      return [`${environment}, ${failureTime.format(new Date(at))}: ${message}`];
    });
  });
}

/** The popup's frame: a fixed width, and the height the sandboxed page reports, within these bounds. */
export const popupFrame = { width: 340, initialHeight: 220, minHeight: 120, maxHeight: 560 } as const;

/** The frame height for the sandboxed page's reported content height, or null when it is not one. */
export function frameHeight(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(popupFrame.maxHeight, Math.max(popupFrame.minHeight, Math.ceil(value)));
}

/**
 * Delivers the latest status to the sandboxed page. A message posted before its listener exists is
 * lost, so every status is posted at once and the latest is posted again when the page says it is
 * ready.
 */
export function createStatusRelay(post: (payload: unknown) => void) {
  let latest: { payload: unknown } | null = null;
  return {
    publish(payload: unknown) {
      latest = { payload };
      post(payload);
    },
    ready() {
      if (latest) post(latest.payload);
    },
  };
}
