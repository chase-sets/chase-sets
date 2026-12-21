// @ts-check
/** The one message the Chase Sets TCGplayer extension takes from a connection's page. */
const PAIR_REQUEST = "pair-pending-request";
/** How long the extension may take to answer before the page stops waiting for it. */
const HAND_OFF_WAIT_MS = 45_000;

/**
 * How one extension answered the request to finish pairing: `"paired"`, `"elsewhere"` when it is
 * paired to a different connection, `"unfinished"` for any other answer it gave, or null when it
 * is not in this browser (or gave no answer of that shape). The message names only the
 * connection; the answer carries only how Pair ended.
 * @param {{ sendMessage: (extension: string, message: unknown) => unknown }} runtime
 * @param {string} extension
 * @param {string} connection
 * @returns {Promise<"paired" | "elsewhere" | "unfinished" | null>}
 */
async function ask(runtime, extension, connection) {
  try {
    const reply = await runtime.sendMessage(extension, { type: PAIR_REQUEST, connectionId: connection });
    if (typeof reply !== "object" || reply === null || Array.isArray(reply)) return null;
    const outcome = Reflect.get(reply, "outcome");
    if (typeof outcome !== "string") return null;
    if (outcome === "paired") return "paired";
    return outcome === "paired-elsewhere" ? "elsewhere" : "unfinished";
  } catch {
    return null;
  }
}

/**
 * ExtensionPairingWaiting, in the answer to the seller's own Pair: asks the Chase Sets extension
 * in this browser to finish the pairing request Channels just opened. Paired reads the panel
 * again (the Check pairing form); paired to a different connection says so; another answer, or
 * none in time, says to finish in the extension. A browser without the extension shows the panel
 * as it is. Nothing is asked twice.
 * @param {HTMLFormElement} form Check pairing: its answer is the panel as Channels has it.
 * @param {HTMLParagraphElement} trying
 * @param {HTMLParagraphElement} unfinished
 * @param {HTMLParagraphElement} elsewhere
 * @param {string} extensions The extensions' ids, separated by spaces, in the order to ask.
 * @param {string} connection
 * @param {AbortSignal} signal
 */
export async function handOff(form, trying, unfinished, elsewhere, extensions, connection, signal) {
  /** @type {any} */
  const chrome = Reflect.get(globalThis, "chrome");
  const runtime = chrome && typeof chrome === "object" ? chrome.runtime : undefined;
  if (!runtime || typeof runtime.sendMessage !== "function") return;
  trying.hidden = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<"unfinished">} */
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve("unfinished"), HAND_OFF_WAIT_MS);
  });
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  /** @type {"paired" | "elsewhere" | "unfinished" | null} */
  let outcome = null;
  for (const extension of extensions.split(" ")) {
    if (!extension) continue;
    outcome = await Promise.race([ask(runtime, extension, connection), late]);
    if (outcome !== null || signal.aborted) break;
  }
  clearTimeout(timer);
  if (signal.aborted || !form.isConnected) return;
  trying.hidden = true;
  if (outcome === "paired") form.requestSubmit();
  else if (outcome === "elsewhere") elsewhere.hidden = false;
  else if (outcome === "unfinished") unfinished.hidden = false;
}

/** @param {HTMLFormElement} form @param {AbortSignal} signal */
export function poll(form, signal) {
  const timer = setTimeout(() => {
    if (form.isConnected && !signal.aborted) form.requestSubmit();
  }, 3000);
  const cancel = () => clearTimeout(timer);
  form.addEventListener("submit", cancel, { once: true, signal });
  signal.addEventListener("abort", cancel, { once: true });
}
