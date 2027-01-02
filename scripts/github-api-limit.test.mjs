import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { API_LIMIT_WINDOW_MS, apiLimit } from "./github-api-limit.mjs";

const START = 1_800_000_000_000;
const MINUTE = 60_000;
/** A refusal by a limit that resets so many minutes after the start. */
const usedUp = (minutes, { status = 403, ...headers } = {}) =>
  new Response("{}", {
    status,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": `${START / 1000 + minutes * 60}`, ...headers },
  });

/** A limit on a clock that only moves while it sleeps. */
function clocked(options = {}) {
  let clock = START;
  const sleeps = [];
  const logs = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  const limit = apiLimit({ now: () => clock, sleep, log: (line) => logs.push(line), ...options });
  return { limit, sleeps, logs, minutes: () => (clock - START) / MINUTE };
}

describe("waiting for GitHub's API limit", () => {
  it.each([403, 429])("asks again every 30 seconds after HTTP %s, and not long after the reset", async (status) => {
    const { limit, sleeps, logs } = clocked();
    expect(await limit(usedUp(20, { status }))).toBe(true);
    expect(await limit(usedUp(1, { status }))).toBe(true);
    expect(await limit(usedUp(1, { status }))).toBe(true);
    expect(await limit(usedUp(0, { status, "x-ratelimit-reset": "soon" }))).toBe(true);
    expect(sleeps).toEqual([30_000, 30_000, 5_000, 30_000]);
    expect(logs[0]).toBe("GitHub's API limit is used up. Asking again in 30 s.");
  });

  it("keeps Retry-After in full, also when requests remain", async () => {
    const { limit, sleeps } = clocked();
    expect(await limit(usedUp(20, { "x-ratelimit-remaining": "4000", "retry-after": "120" }))).toBe(true);
    expect(sleeps).toEqual([125_000]);
  });

  it.each([
    ["a 403 with requests left", usedUp(20, { "x-ratelimit-remaining": "12" })],
    ["a 403 that names no limit", new Response("{}", { status: 403 })],
    ["a 429 that names no limit", new Response("{}", { status: 429 })],
    ["a 404 that used the last request", usedUp(20, { status: 404 })],
    ["a good answer that used the last request", usedUp(20, { status: 200 })],
    ["an answer without headers", { status: 403 }],
  ])("does not wait for %s", async (_name, response) => {
    const { limit, sleeps, logs } = clocked();
    expect(await limit(response)).toBe(false);
    expect([...sleeps, ...logs]).toEqual([]);
  });

  it("stops at its bound, which covers a whole window by default", async () => {
    for (const [options, bound] of [
      [{}, API_LIMIT_WINDOW_MS / MINUTE],
      [{ limitMs: 10 * MINUTE }, 10],
    ]) {
      const { limit, logs, minutes } = clocked(options);
      while (await limit(usedUp(200)));
      expect(minutes()).toBe(bound);
      expect(logs.at(-1)).toMatch(/cannot wait any longer/);
      expect(await limit(usedUp(200, { "retry-after": "1" }))).toBe(false);
    }
    expect(API_LIMIT_WINDOW_MS).toBeGreaterThan(60 * MINUTE);
  });
});

describe("the automatic dispatch", () => {
  const commit = "a".repeat(40);
  /** Runs the script against a server that gives these answers in turn. */
  const dispatch = async (answers, env = {}) => {
    const requests = [];
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push([request.method, request.url, request.headers.authorization, JSON.parse(body)]);
      const [status, headers] = answers.shift();
      response.writeHead(status, headers).end();
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const child = spawn(process.execPath, [resolve("scripts/dispatch-automatic-release.mjs")], {
        env: {
          ...process.env,
          GH_TOKEN: "synthetic",
          GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
          GITHUB_REPOSITORY: "example/shop",
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "2",
          RELEASE_COMMIT: commit,
          ...env,
        },
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const [status] = await once(child, "close");
      return { status, stderr, requests };
    } finally {
      server.close();
    }
  };
  const request = [
    "POST",
    "/repos/example/shop/actions/workflows/platform-production.yml/dispatches",
    "Bearer synthetic",
    {
      ref: "main",
      inputs: { release_ref: commit, dispatch_source: "automatic", dispatch_run_id: "123", dispatch_attempt: "2" },
    },
  ];

  it("names its own run, and is sent again only after a limit refused it", async () => {
    expect(await dispatch([[204, {}]])).toEqual({ status: 0, stderr: "", requests: [request] });
    const past = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" };
    const limited = await dispatch([
      [403, past],
      [204, {}],
    ]);
    expect(limited).toMatchObject({ status: 0, requests: [request, request] });
  }, 30_000);

  it.each([403, 422, 500])("is not repeated after HTTP %s", async (status) => {
    const result = await dispatch([[status, { "x-ratelimit-remaining": "9" }]]);
    expect(result).toMatchObject({ status: 1, requests: [request] });
    expect(result.stderr).toContain(`GitHub answered HTTP ${status}`);
    expect(result.stderr).not.toContain("synthetic");
  });

  it("needs a commit", async () => {
    expect(await dispatch([], { RELEASE_COMMIT: "main" })).toMatchObject({ status: 1, requests: [] });
  });
});
