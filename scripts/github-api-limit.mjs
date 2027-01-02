#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// A used-up limit resets within the hour.
export const API_LIMIT_WINDOW_MS = 61 * 60_000;
// For clocks that differ a little, and so that no wait is ever empty.
const MARGIN_MS = 5_000;
const UNKNOWN_RESET_MS = 60_000;

/** How long GitHub asks to wait, or undefined when the answer does not say that a limit is used up. */
function requestedWait({ status, headers }, now) {
  if (status !== 403 && status !== 429) return undefined;
  const number = (name) => {
    const value = headers?.get(name);
    return /^\d+$/.test(value ?? "") ? Number(value) : undefined;
  };
  const retryAfter = number("retry-after");
  if (retryAfter !== undefined) return retryAfter * 1000;
  if (number("x-ratelimit-remaining") !== 0) return undefined;
  const reset = number("x-ratelimit-reset");
  return reset === undefined ? UNKNOWN_RESET_MS : reset * 1000 - now;
}

/**
 * Waits for GitHub's API limit, which all workflows of this repository share. No wait ends later than `limitMs` after
 * this call. Each method says whether it waited, and so whether the caller should ask GitHub again.
 */
export function apiLimit({
  limitMs = API_LIMIT_WINDOW_MS,
  env = process.env,
  fetch = globalThis.fetch,
  sleep = delay,
  now = Date.now,
  log = (line) => console.error(line),
} = {}) {
  const deadline = now() + limitMs;
  const pause = async (requested) => {
    const ms = Math.max(0, requested) + MARGIN_MS;
    const seconds = Math.ceil(ms / 1000);
    if (now() + ms > deadline) {
      log(`GitHub's API limit is used up for another ${seconds} s, which is longer than this step can wait.`);
      return false;
    }
    log(`GitHub's API limit is used up. Waiting ${seconds} s until it resets.`);
    await sleep(ms);
    return true;
  };

  /** For an answer to a request. */
  const answered = async (response) => {
    const requested = requestedWait(response, now());
    if (requested === undefined || !(await pause(requested))) return false;
    await response.body?.cancel().catch(() => {});
    return true;
  };

  /** For a command that failed without showing its answer. Reading the limit does not count against it. */
  const failed = async () => {
    try {
      const response = await fetch(`${env.GITHUB_API_URL || "https://api.github.com"}/rate_limit`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${env.GH_TOKEN || env.GITHUB_TOKEN}`,
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) return await answered(response);
      const { remaining, reset } = (await response.json()).resources.core;
      return remaining === 0 && Number.isSafeInteger(reset) && (await pause(reset * 1000 - now()));
    } catch {
      return false;
    }
  };

  /** Runs `read` again after each failure that the limit explains. Only for reads. */
  const retry = async (read) => {
    for (;;) {
      try {
        return await read();
      } catch (error) {
        if (!(await failed())) throw error;
      }
    }
  };
  return { answered, failed, retry };
}

// For a shell step: exits 0 after waiting, and 1 when the limit does not explain the failure or resets too late.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = (await apiLimit().failed()) ? 0 : 1;
}
