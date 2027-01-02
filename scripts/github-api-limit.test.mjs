import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { dispatchAutomaticRelease } from "./dispatch-automatic-release.mjs";
import { API_LIMIT_WAIT_MS, apiLimit } from "./github-api-limit.mjs";
import { OPERATOR_RELEASE_WORKFLOWS } from "./wait-for-operator-release.mjs";

const START = 1_800_000_000_000;
const MINUTE = 60_000;
/** A refusal by a limit that resets so many minutes after the start. */
const usedUp = (minutes, { status = 403, ...headers } = {}) =>
  new Response("{}", {
    status,
    headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": `${START / 1000 + minutes * 60}`, ...headers },
  });

/** A limit on a clock that only moves while it sleeps. */
function clocked() {
  let clock = START;
  const sleeps = [];
  const logs = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  const limit = apiLimit({ now: () => clock, sleep, log: (line) => logs.push(line) });
  return { limit, pass: (ms) => (clock += ms), sleeps, logs, minutes: () => (clock - START) / MINUTE };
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

  it("stops 30 minutes after the first refusal, however late that comes", async () => {
    const world = clocked();
    world.pass(40 * MINUTE);
    while (await world.limit(usedUp(200)));
    expect(world.minutes()).toBe(70);
    expect(world.logs.at(-1)).toMatch(/cannot wait any longer/);
    expect(await world.limit(usedUp(200, { "retry-after": "1" }))).toBe(false);
  });

  it("fits into the job that waits twice", () => {
    const deploy = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
    // 30 minutes are for the release checks themselves.
    expect(deploy.jobs["resolve-release"]["timeout-minutes"] * MINUTE).toBeGreaterThan(
      2 * API_LIMIT_WAIT_MS + 30 * MINUTE,
    );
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
      if (request.method === "GET") {
        requests.push(`look at ${request.url.match(/workflows\/([^/]+)/)[1]}`);
        return response.end(JSON.stringify({ workflow_runs: [] }));
      }
      requests.push([request.method, request.url, request.headers.authorization, JSON.parse(body)]);
      const [status, headers] = answers.shift();
      return response.writeHead(status, headers).end();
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

  it("names its own run, and after a refusal by the limit looks for an operator run before it is sent again", async () => {
    expect(await dispatch([[204, {}]])).toEqual({ status: 0, stderr: "", requests: [request] });
    const past = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" };
    const limited = await dispatch([
      [403, past],
      [204, {}],
    ]);
    expect(limited.status).toBe(0);
    expect([limited.requests[0], limited.requests.at(-1)]).toEqual([request, request]);
    const looks = limited.requests.slice(1, -1);
    expect(looks).toHaveLength(OPERATOR_RELEASE_WORKFLOWS.length * 3);
    expect(new Set(looks)).toEqual(new Set(OPERATOR_RELEASE_WORKFLOWS.map((name) => `look at ${name}`)));
  }, 30_000);

  it.each([403, 422, 500])("is not repeated after HTTP %s", async (status) => {
    const result = await dispatch([[status, { "x-ratelimit-remaining": "9" }]]);
    expect(result).toMatchObject({ status: 1, requests: [request] });
    expect(result.stderr).toContain(`GitHub answered HTTP ${status}`);
    expect(result.stderr).not.toContain("synthetic");
  });

  describe("after a refusal by the limit", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it.each([
      ["clear", 2, undefined],
      ["unknown", 1, /not dispatched again: GitHub did not say whether an operator run waits/],
      ["still-waiting", 1, /not dispatched again: an operator run waits/],
    ])("with an operator check that says %s, sends %i in all", async (outcome, sent, refusal) => {
      vi.stubEnv("RELEASE_COMMIT", commit);
      vi.stubEnv("GITHUB_REPOSITORY", "example/shop");
      const answers = [usedUp(20), new Response(null, { status: 204 })];
      const fetch = vi.fn(async () => answers.shift());
      vi.stubGlobal("fetch", fetch);
      const waitForOperator = vi.fn(async () => ({ outcome }));
      const error = await dispatchAutomaticRelease({ limit: clocked().limit, waitForOperator }).catch(
        (caught) => caught,
      );
      if (refusal) expect(error.message).toMatch(refusal);
      else expect(error).toBeUndefined();
      expect(fetch.mock.calls.map(([, { method }]) => method)).toEqual(Array(sent).fill("POST"));
      expect(waitForOperator).toHaveBeenCalledOnce();
      expect(waitForOperator.mock.calls[0][0]).toMatchObject({ repository: "example/shop" });
    });
  });

  it("needs a commit", async () => {
    expect(await dispatch([], { RELEASE_COMMIT: "main" })).toMatchObject({ status: 1, requests: [] });
  });
});
