import type { ConnectorFailureKind } from "@chase-sets/channels/client";

/** What the seller reads when the extension could not finish its last piece of work, in both builds. */
export const lastFailureMessages: Readonly<Record<ConnectorFailureKind, string>> = {
  "chase-sets-unavailable":
    "Chase Sets couldn't be reached, so the extension's work is waiting. It tries again by itself.",
  stopped: "The extension ran into a problem and stopped before it finished. It tries again by itself.",
  "work-not-started":
    "The extension couldn't start its last piece of work, so it changed nothing on TCGplayer. It tries again by itself.",
  "change-not-confirmed":
    "TCGplayer didn't confirm the last change, so it may not have been saved. Open your TCGplayer connection on Chase Sets to check it.",
  "result-not-confirmed":
    "Chase Sets didn't confirm that it received the last result from this browser. It tries again by itself.",
  "sign-in": "TCGplayer asked for a sign-in. Sign in to TCGplayer in this browser to continue.",
  "wrong-seller":
    "This browser is signed in to a different TCGplayer seller account. Sign in with the account you connected to Chase Sets.",
  "read-failed": "TCGplayer didn't answer, or its answer couldn't be read. It tries again by itself.",
  "market-refused":
    "TCGplayer turned away a price check, so the extension won't read market prices for a day. Orders and inventory keep syncing.",
};

/** The last failure in words with its time, or null for anything that is not one the background recorded. */
export function lastFailureText(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const { kind, at } = value as Readonly<Record<string, unknown>>;
  if (typeof kind !== "string" || !Object.hasOwn(lastFailureMessages, kind)) return null;
  const time = typeof at === "string" ? new Date(at) : null;
  if (!time || Number.isNaN(time.getTime())) return null;
  const when = time.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return `Last problem, ${when}: ${lastFailureMessages[kind as ConnectorFailureKind]}`;
}
