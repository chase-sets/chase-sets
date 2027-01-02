import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { API_LIMIT_WINDOW_MS, apiLimit } from "./github-api-limit.mjs";

const START = 1_800_000_000_000;
const MINUTE = 60_000;
/** An answer with a limit that resets `minutes` after the start. */
const usedUp = (minutes, { status = 403, remaining = "0", ...headers } = {}) =>
  new Response("{}", {
    status,
    headers: {
      "x-ratelimit-remaining": remaining,
      "x-ratelimit-reset": `${(START + minutes * MINUTE) / 1000}`,
      ...headers,
    },
  });

/** A limit on a clock that only moves while it sleeps. `rate` answers rate_limit from the minutes passed. */
function clocked({ rate, ...options } = {}) {
  let clock = START;
  const sleeps = [];
  const logs = [];
  const requests = [];
  const limit = apiLimit({
    env: { GH_TOKEN: "synthetic" },
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    log: (line) => logs.push(line),
    fetch: async (url, { headers }) => {
      requests.push([url, headers.Authorization]);
      return rate((clock - START) / MINUTE);
    },
    ...options,
  });
  return { limit, sleeps, logs, requests, pass: (minutes) => (clock += minutes * MINUTE) };
}
const core = (remaining, minutes = 20) =>
  Response.json({ resources: { core: { limit: 5000, remaining, reset: (START + minutes * MINUTE) / 1000 } } });

describe("waiting after an answer", () => {
  it("waits until just after the reset, for 403 and 429", async () => {
    for (const status of [403, 429]) {
      const { limit, sleeps, logs } = clocked();
      expect(await limit.answered(usedUp(20, { status }))).toBe(true);
      expect(sleeps).toEqual([20 * MINUTE + 5_000]);
      expect(logs).toEqual(["GitHub's API limit is used up. Waiting 1205 s until it resets."]);
    }
  });

  it("waits as long as Retry-After says, also when requests remain", async () => {
    const { limit, sleeps } = clocked();
    expect(await limit.answered(usedUp(20, { remaining: "4000", "retry-after": "60" }))).toBe(true);
    expect(sleeps).toEqual([65_000]);
  });

  it("still waits a little when the reset has just passed or is not named", async () => {
    const { limit, sleeps } = clocked();
    expect(await limit.answered(usedUp(-1))).toBe(true);
    expect(await limit.answered(usedUp(0, { "x-ratelimit-reset": "soon" }))).toBe(true);
    expect(sleeps).toEqual([5_000, 65_000]);
  });

  it.each([
    ["a 403 with requests left", usedUp(20, { remaining: "12" })],
    ["a 403 that names no limit", new Response("{}", { status: 403 })],
    ["a 429 that names no limit", new Response("{}", { status: 429 })],
    ["a 404 that used the last request", usedUp(20, { status: 404 })],
    ["a good answer that used the last request", usedUp(20, { status: 200 })],
    ["an answer without headers", { status: 403 }],
  ])("does not wait for %s", async (_name, response) => {
    const { limit, sleeps, logs } = clocked();
    expect(await limit.answered(response)).toBe(false);
    expect([...sleeps, ...logs]).toEqual([]);
  });

  it("never waits past its bound, which counts from the start and covers a whole window by default", async () => {
    const { limit, sleeps, logs, pass } = clocked({ limitMs: 50 * MINUTE });
    expect(await limit.answered(usedUp(30))).toBe(true);
    pass(15);
    expect(await limit.answered(usedUp(50))).toBe(false);
    expect(sleeps).toHaveLength(1);
    expect(logs.at(-1)).toMatch(/longer than this step can wait/);

    expect(API_LIMIT_WINDOW_MS).toBeGreaterThan(60 * MINUTE + 5_000);
    expect(await clocked().limit.answered(usedUp(60))).toBe(true);
  });
});

describe("waiting after a failed command", () => {
  it("waits when the limit is used up, and runs the read again", async () => {
    const { limit, sleeps, requests } = clocked({ rate: (minutes) => core(minutes < 20 ? 0 : 5000) });
    let reads = 0;
    const read = async () => {
      reads += 1;
      if (reads < 2) throw new Error("gh failed");
      return "answer";
    };
    expect(await limit.retry(read)).toBe("answer");
    expect(sleeps).toEqual([20 * MINUTE + 5_000]);
    expect(requests).toEqual([["https://api.github.com/rate_limit", "Bearer synthetic"]]);
  });

  it.each([
    ["requests remain", () => core(1)],
    ["the limit resets after the bound", () => core(0, 90)],
    ["GitHub refuses to say", () => new Response("{}", { status: 401 })],
    ["GitHub does not answer", () => Promise.reject(new TypeError("fetch failed"))],
    ["the answer is not the expected one", () => Response.json({})],
  ])("keeps the failure when %s", async (_name, rate) => {
    const { limit, sleeps } = clocked({ rate });
    let reads = 0;
    const read = () => {
      reads += 1;
      throw new Error("gh failed");
    };
    await expect(limit.retry(read)).rejects.toThrow("gh failed");
    expect([reads, ...sleeps]).toEqual([1]);
  });
});

// The stand-in commands are shell scripts, which Windows cannot start by these names.
describe.skipIf(process.platform === "win32")("the automatic dispatch", () => {
  const { run } = parse(readFileSync(resolve(".github/workflows/platform-release-candidate.yml"), "utf8")).jobs[
    "dispatch-release-candidate"
  ].steps.at(-1);

  /** `refusals` dispatches fail; the helper exits with the given codes in turn. */
  const dispatch = (refusals, helperExits) => {
    const directory = mkdtempSync(join(tmpdir(), "release-candidate-"));
    const command = (name, body) => writeFileSync(join(directory, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    try {
      command("git", `[ "$1" != rev-parse ] || echo ${"a".repeat(40)}`);
      command("gh", `echo "gh $*" >> calls\n[ "$(grep -c ^gh calls)" -gt ${refusals} ]`);
      command(
        "node",
        `echo "node $*" >> calls\nexit "$(echo ${helperExits.join(" ")} | cut -d' ' -f"$(grep -c ^node calls)")"`,
      );
      const { status } = spawnSync("bash", ["-c", run.replace(/\$\{\{.*?\}\}/g, "value")], {
        cwd: directory,
        env: {
          PATH: `${directory}:${process.env.PATH}`,
          RELEASE_COMMIT: "a".repeat(40),
          GITHUB_STEP_SUMMARY: join(directory, "summary"),
        },
      });
      const calls = readFileSync(join(directory, "calls"), "utf8").trim().split("\n");
      return { status, calls: calls.map((call) => call.split(" ").slice(0, 2).join(" ")) };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  const wait = "node ./scripts/github-api-limit.mjs";

  it("dispatches once when nothing refuses", () => {
    expect(dispatch(0, [1])).toEqual({ status: 0, calls: ["gh workflow"] });
  });

  it("dispatches again only after the limit explained the refusal", () => {
    expect(dispatch(1, [0])).toEqual({ status: 0, calls: ["gh workflow", wait, "gh workflow"] });
    expect(dispatch(5, [0, 1])).toEqual({ status: 1, calls: ["gh workflow", wait, "gh workflow", wait] });
  });
});
