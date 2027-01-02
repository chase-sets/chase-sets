import { setTimeout as delay } from "node:timers/promises";

// A used-up limit resets within the hour.
export const API_LIMIT_WINDOW_MS = 61 * 60_000;
// GitHub counts this repository's requests in more than one place, each with its own reset, and does not say which one
// answers. So the next request can succeed long before the reset that a refusal names.
const ASK_AGAIN_MS = 30_000;
const MARGIN_MS = 5_000;

/** How long to wait before asking again, or undefined when the answer does not say that a limit is used up. */
function pauseAfter({ status, headers }, now) {
  if (status !== 403 && status !== 429) return undefined;
  const number = (name) => {
    const value = headers?.get(name);
    return /^\d+$/.test(value ?? "") ? Number(value) : undefined;
  };
  // GitHub counts requests before this time against the caller, so it is always kept.
  const retryAfter = number("retry-after");
  if (retryAfter !== undefined) return retryAfter * 1000 + MARGIN_MS;
  if (number("x-ratelimit-remaining") !== 0) return undefined;
  const untilReset = (number("x-ratelimit-reset") ?? Infinity) * 1000 - now;
  return Math.min(Math.max(untilReset, 0) + MARGIN_MS, ASK_AGAIN_MS);
}

/**
 * Waits for GitHub's API limit, which all workflows of this repository share. Returns a function that takes an answer
 * and says whether it waited, and so whether the caller should send the request again. No wait ends later than
 * `limitMs` after this call.
 */
export function apiLimit({
  limitMs = API_LIMIT_WINDOW_MS,
  sleep = delay,
  now = Date.now,
  log = (line) => console.error(line),
} = {}) {
  const deadline = now() + limitMs;
  return async (response) => {
    const ms = pauseAfter(response, now());
    if (ms === undefined) return false;
    if (now() + ms > deadline) {
      log("GitHub's API limit is used up, and this step cannot wait any longer.");
      return false;
    }
    log(`GitHub's API limit is used up. Asking again in ${Math.ceil(ms / 1000)} s.`);
    await response.body?.cancel().catch(() => {});
    await sleep(ms);
    return true;
  };
}

/** One request to this repository's API. A refused one was not carried out, so a POST can be sent again too. */
export async function githubRequest(path, { method = "GET", body, env = process.env, limit = apiLimit() } = {}) {
  let response;
  do {
    response = await fetch(`${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${env.GH_TOKEN}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } while (await limit(response));
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} for ${path.split("?")[0]}.`);
  return response;
}
