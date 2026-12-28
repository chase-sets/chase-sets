#!/usr/bin/env node
// Prints what one staging kept-spec list did, from its Playwright JSON report or, when the run ended before
// reporting, from its progress file. Staging pages show live values, so only repo-derived metadata, counts and
// fixed categories are printed. The workflow takes this file from its own commit; it imports only Node built-ins.
// Usage: staging-kept-spec-report.mjs <system> <report> <progress> <spec...>, with the checkout that ran the
// specs in GITHUB_WORKSPACE.
import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";

const [system, reportPath, progressPath, ...specs] = process.argv.slice(2);
const lines = [];
try {
  if (!existsSync(reportPath)) {
    lines.push(`${system}: no Playwright report; the run ended before reporting (deadline, setup failure or crash).`);
    // The progress lines name what finished and what was still running when the run ended. Only the
    // list's own spec files and lines, fixed statuses and whole-second durations are printed; never a title.
    const knownSpecs = new Set(specs);
    const statuses = new Set(["passed", "failed", "timedOut", "skipped", "interrupted"]);
    const tests = new Map();
    const entries = existsSync(progressPath) ? readFileSync(progressPath, "utf8").split("\n") : [];
    for (const text of entries) {
      let entry;
      try {
        entry = JSON.parse(text);
      } catch {
        continue;
      }
      if (!knownSpecs.has(entry?.file) || !Number.isSafeInteger(entry?.line)) continue;
      // Tests generated at one source line share it, so the opaque test id keys them; it is never printed.
      if (typeof entry.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(entry.id)) continue;
      const key = entry.id;
      const where = `${entry.file}:${entry.line}`;
      const attempts = (Number.isSafeInteger(entry.retry) ? entry.retry : 0) + 1;
      if (entry.event === "begin") tests.set(key, { where, attempts, status: null, ms: tests.get(key)?.ms ?? 0 });
      else if (entry.event === "end" && tests.get(key)?.where === where)
        tests.set(key, {
          where,
          attempts,
          status: statuses.has(entry.status) ? entry.status : "unknown",
          ms: (tests.get(key).ms ?? 0) + (Number.isFinite(entry.durationMs) ? entry.durationMs : 0),
        });
    }
    const ended = [...tests.values()].filter((test) => test.status !== null);
    const tally = (status) => ended.filter((test) => test.status === status).length;
    lines.push(
      `  before it ended: ${ended.length} finished (${tally("passed")} passed, ${ended.length - tally("passed") - tally("skipped")} not passed, ${tally("skipped")} skipped)`,
    );
    for (const test of tests.values()) {
      const key = test.where;
      const seconds = Math.round(test.ms / 1000);
      if (test.status === null) lines.push(`  unfinished ${key}: attempt ${test.attempts} was running`);
      else if (test.status !== "passed" && test.status !== "skipped")
        lines.push(`  not passed ${key}: ${test.status} after ${test.attempts} attempt(s), ${seconds}s`);
      else if (seconds >= 60) lines.push(`  slow ${key}: ${test.status} in ${seconds}s`);
    }
  } else {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const knownSpecs = new Set(specs);
    const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : "?");
    const stats = report.stats ?? {};
    const seconds = Number.isFinite(stats.duration) ? Math.round(stats.duration / 1000) : "?";
    lines.push(
      `${system}: ${count(stats.expected)} passed, ${count(stats.unexpected)} failed, ${count(stats.flaky)} flaky, ${count(stats.skipped)} skipped in ${seconds}s`,
    );
    // Fixed categories only: the matched text is never printed.
    const category = (error) => {
      const first = String(error?.message ?? "")
        .replace(/\u001b\[[0-9;]*m/gu, "")
        .split("\n")[0]
        .replace(/^\w*Error: /u, "")
        .trim();
      if (/^Test timeout of \d+ms exceeded/u.test(first)) return "test-timeout";
      if (/^expect\(/u.test(first)) return "assertion";
      if (/: Timeout \d+ms exceeded/u.test(first)) return "action-timeout";
      if (/net::ERR_/u.test(first)) return "network-error";
      return "other";
    };
    // Only the list's own spec files are printed; any other path (support files, stack-derived names) is withheld.
    const where = (location) => {
      const file = relative(process.env.GITHUB_WORKSPACE ?? process.cwd(), String(location?.file ?? "")).replaceAll(
        "\\",
        "/",
      );
      return knownSpecs.has(file) && Number.isSafeInteger(location?.line)
        ? `${file}:${location.line}`
        : "location withheld";
    };
    const statuses = new Set(["passed", "failed", "timedOut", "skipped", "interrupted"]);
    const walk = (suite, titles) => {
      const path = suite.title && suite.title !== suite.file ? [...titles, String(suite.title)] : titles;
      for (const spec of suite.specs ?? []) {
        for (const test of spec.tests ?? []) {
          if (test.status !== "unexpected") continue;
          const results = Array.isArray(test.results) ? test.results : [];
          const last = results.at(-1);
          const error = last?.errors?.[0] ?? last?.error;
          const specLine =
            knownSpecs.has(spec.file) && Number.isSafeInteger(spec.line)
              ? `${spec.file}:${spec.line}`
              : "unlisted spec";
          const project = /^[a-z][a-z-]*$/u.test(String(test.projectName)) ? test.projectName : "unknown project";
          const status = statuses.has(last?.status) ? last.status : "unknown";
          lines.push(
            `  failed ${specLine} [${project}] ${[...path, String(spec.title)].join(" > ")}: ${status} after ${results.length} attempt(s); ${category(error)} at ${where(error?.location)}`,
          );
        }
      }
      for (const child of suite.suites ?? []) walk(child, path);
    };
    for (const suite of report.suites ?? []) walk(suite, []);
    for (const error of report.errors ?? []) lines.push(`  run error: ${category(error)} at ${where(error?.location)}`);
  }
} catch {
  lines.length = 0;
  lines.push(`${system}: the Playwright report was unreadable; details withheld.`);
}
console.log(lines.join("\n"));
