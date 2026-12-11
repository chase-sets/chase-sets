import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { runStartupRetry } from "../src/startup-retry.ts";

const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), "Pass the absolute compiled Rust example path.");

const cases = [
  { name: "immediate success", times: [100], success: 1 },
  { name: "transient failure with defaults", times: [100, 1_100], success: 2 },
  { name: "clipped delay and last error at the deadline", times: [580, 600], budget: 500, delay: 400 },
  { name: "last attempt succeeds beyond the deadline", times: [580, 660], budget: 500, delay: 400, success: 2 },
  { name: "slow first failure exhausts without sleeping", times: [601], budget: 500, delay: 200 },
  { name: "backwards wall clock clamps elapsed time", times: [95, 102, 106], budget: 5, delay: 4 },
  { name: "time spent by the operation counts", times: [107, 123, 140], budget: 40, delay: 10 },
];

for (const { name, times, success, budget, delay } of cases) {
  const trace = [];
  const failures = times.map((_, index) => new Error(String(index + 1)));
  let attempt = 0;
  let currentTime = 100;
  const observe = (level, message, fields) => {
    const { type, operationName, attempt, retryBudgetMs, elapsedMs, delayMs, error } = fields;
    const retrying = delayMs !== undefined;
    assert.equal(level, retrying ? "warn" : "error");
    assert.equal(
      message,
      retrying ? "Worker startup operation failed; retrying." : "Worker startup operation failed after retry budget.",
    );
    assert.equal(error, failures[attempt - 1]);
    trace.push(
      [type, operationName, attempt, retryBudgetMs, elapsedMs, error.message, ...(retrying ? [delayMs] : [])].join(":"),
    );
  };
  const incumbent = runStartupRetry({
    operationName: "fixture",
    retryBudgetMs: budget,
    retryDelayMs: delay,
    now: () => currentTime,
    sleep: async (ms) => {
      trace.push(`sleep:${ms}`);
    },
    run: async () => {
      currentTime = times[attempt];
      assert.notEqual(currentTime, undefined, name);
      attempt++;
      trace.push(`run:${attempt}`);
      if (attempt !== success) throw failures[attempt - 1];
      return attempt;
    },
    logger: {
      warn: (message, fields) => observe("warn", message, fields),
      error: (message, fields) => observe("error", message, fields),
    },
  });
  const result = await incumbent.then(
    (value) => `ok:${value}`,
    (error) => {
      assert.equal(error, failures[attempt - 1], name);
      return `error:${error.message}`;
    },
  );
  trace.push(result);
  const args = [
    ...(budget === undefined ? ["default"] : ["custom", String(budget), String(delay)]),
    ...times.map((time, index) => `${time}:${success === index + 1 ? "ok" : "err"}`),
  ];
  const rust = execFileSync(executable, args, { env: {}, encoding: "utf8", timeout: 5_000 }).trimEnd();
  assert.deepEqual(rust.split(/\r?\n/), trace, name);
}

console.log(`Worker startup retry: ${cases.length} incumbent/Rust traces matched.`);
