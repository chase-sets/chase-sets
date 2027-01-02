import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { parse } from "yaml";
import { isNativeWorkerAlone } from "./dev-native-worker.mjs";
import { resolveDevDiscoveryHost } from "./dev-system-config.mjs";

// Runs one of the required browser suites (.github/workflows/native-browser.yml) with the API's native host in front of
// the TypeScript API, and tells how much of the API the host answered and which routes it left. With
// CHASE_SETS_DEV_NATIVE_WORKER=alone the worker runs without Node besides. The specs are those of
// the required job, read from its own step, so the two cannot drift apart.

const requiredChecks = fileURLToPath(new URL("../.github/workflows/platform-pr.yml", import.meta.url));
export const suites = ["marketplace", "admin", "public"];

/** The command a required browser job runs its specs with, and the system it runs them against. */
export function suiteCommand(workflow, suite) {
  if (!suites.includes(suite)) throw new Error(`name a suite: ${suites.join(", ")}`);
  const step = parse(workflow).jobs?.[`corten-${suite}-browser`]?.steps?.find(({ id }) => id === "specs");
  const system = step?.env?.CHASE_SETS_BROWSER_E2E_SYSTEM;
  if (!step?.run || !system) throw new Error(`platform-pr.yml has no specs for ${suite}`);
  if (step.run.includes("${{")) throw new Error(`the specs of ${suite} need more than their command`);
  return { run: step.run, system };
}

const kinds = new Map([
  ["platform-api.native.relayed", "relayed"],
  ["platform-api.native.relay-refused", "refused"],
]);

/** Probes of a host's health are not for the API. */
const isProbe = (route) => /^(?:\/api)?\/health(?:\/|$)/u.test(route);

/** What a line of the host's log says of a request it did not answer itself. */
export function handoverIn(line) {
  const text = stripVTControlCharacters(line);
  const field = (name) => new RegExp(`\\b${name}="?([^"\\s]+)"?`, "u").exec(text)?.[1];
  const kind = kinds.get(field("type"));
  if (!kind) return undefined;
  const [method, route, reason] = ["method", "route", "reason"].map(field);
  return method && route && reason && !isProbe(route) ? { kind, method, route, reason } : undefined;
}

/** A request that one of the two completed, by the pattern of its route. */
export function answerIn(line) {
  const text = stripVTControlCharacters(line);
  const of = text.includes("[platform-api-native] ")
    ? "native"
    : text.includes("[platform-api] ")
      ? "typescript"
      : undefined;
  if (!of) return undefined;
  const field = (name) => new RegExp(`\\b${name}"?[=:]"?([^",\\s]+)"?`, "u").exec(text)?.[1];
  if (field("type") !== "http.request.completed") return undefined;
  const [method, route] = ["method", "route"].map(field);
  return method && route && !isProbe(route) ? { of, method, route } : undefined;
}

/** What a stand-in for a provider says it was asked. */
export const askedIn = (line) =>
  /\[provider-stand-ins\] ([\w-]+ was asked \w+ \S+)/u.exec(stripVTControlCharacters(line))?.[1];

const told = (memory) => (memory ? `${memory} MiB at most` : "not measured");
const percent = (part, whole) => `${((100 * part) / whole).toFixed(1)} %`;

/**
 * What the host answered itself and what it left, as Markdown. The TypeScript API's own log says how often it was asked.
 * The host names each route it leaves once, with the reason, and each request it refuses. Where no rule of the host has
 * the route, only the TypeScript API knows its pattern.
 */
export function handoverReport(suite, { handovers, answers, minutes, memory, asked = [], worker }) {
  const counts = new Map();
  const add = (reason, { method, route }, by, label) => {
    const key = [route, method, label].join("\u0000");
    const row = counts.get(key) ?? { reasons: new Set(), count: 0 };
    if (reason) row.reasons.add(reason);
    row.count += by;
    counts.set(key, row);
  };
  for (const handover of handovers)
    if (handover.kind === "refused") add(handover.reason, handover, 1, "refused");
    else if (handover.reason !== "no-rule") add(handover.reason, handover, 0, "relayed");
  const left = answers.filter(({ of }) => of === "typescript");
  for (const answer of left) add(undefined, answer, 1, "relayed");
  const refused = handovers.filter(({ kind }) => kind === "refused").length;
  const all = answers.length + refused;
  const own = answers.length - left.length;
  const lines = [
    `### The API through its native host: ${suite}`,
    "",
    `The native host answered ${own} of ${all} requests itself${all ? ` (${percent(own, all)})` : ""}, ` +
      `left ${left.length} to the TypeScript API and refused ${refused}.`,
    `The suite took ${minutes.toFixed(1)} minutes. The host's memory was ${told(memory)}.`,
    worker
      ? `The worker ran without Node. Its memory was ${told(worker.memory)}.`
      : "The worker was the TypeScript one.",
  ];
  if (asked.length > 0) {
    const times = Map.groupBy(asked, (one) => one);
    lines.push("", "Providers' stand-ins refuse everything:", "");
    for (const [one, all] of [...times].sort()) lines.push(`- ${one}: ${all.length}`);
  }
  if (counts.size === 0) return [...lines, ""].join("\n");
  const rows = [...counts]
    .sort(([one, { count: first }], [other, { count: second }]) => second - first || (one < other ? -1 : 1))
    .map(([key, { reasons, count }]) => {
      const [route, method, label] = key.split("\u0000");
      const reason = [...reasons].sort().join(", ") || "no-rule";
      return `| ${count} | ${label} | ${reason} | ${method} | \`${route}\` |`;
    });
  return [
    ...lines,
    "",
    "| Requests | | Reason | Method | Route |",
    "| ---: | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

/** The most memory a running program has had so far, in MiB. Only Linux tells it. */
function peakMemory(binary) {
  if (process.platform !== "linux" || !binary) return 0;
  let most = 0;
  for (const id of readdirSync("/proc").filter((name) => /^\d+$/u.test(name)))
    try {
      if (readlinkSync(`/proc/${id}/exe`) !== binary) continue;
      const peak = /^VmHWM:\s+(\d+) kB$/mu.exec(readFileSync(`/proc/${id}/status`, "utf8"))?.[1];
      most = Math.max(most, Math.round(Number(peak ?? 0) / 1024));
    } catch {
      // It ended meanwhile, or is somebody else's.
    }
  return most;
}

async function main(suite) {
  const isWorkerAlone = isNativeWorkerAlone();
  const { run, system } = suiteCommand(readFileSync(requiredChecks, "utf8"), suite);
  // The specs know a run for one pull request and one for the merge queue. This one is for no pull request either.
  const given = mkdtempSync(path.join(tmpdir(), "native-browser-"));
  const event = path.join(given, "event.json");
  writeFileSync(event, JSON.stringify({ merge_group: {} }));
  const child = spawn("bash", ["-c", run], {
    env: { ...process.env, CHASE_SETS_BROWSER_E2E_SYSTEM: system, GITHUB_EVENT_PATH: event },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const handovers = [];
  const answers = [];
  const asked = [];
  const started = performance.now();
  let memory = 0;
  const worker = isWorkerAlone ? { memory: 0 } : undefined;
  const watch = setInterval(() => {
    memory = Math.max(memory, peakMemory(process.env.PLATFORM_API_NATIVE_BINARY));
    if (worker) worker.memory = Math.max(worker.memory, peakMemory(resolveDevDiscoveryHost().binary));
  }, 5_000);
  let wasInFront = false;
  let wasAlone = false;
  const ended = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
  for await (const line of createInterface({ input: child.stdout })) {
    console.log(line);
    wasInFront ||= line.includes("platform-api answers through its native host:");
    wasAlone ||= line.includes("platform-worker runs without Node");
    const handover = handoverIn(line);
    if (handover) handovers.push(handover);
    const answer = answerIn(line);
    if (answer) answers.push(answer);
    const one = askedIn(line);
    if (one) asked.push(one);
  }
  const code = await ended;
  clearInterval(watch);
  rmSync(given, { recursive: true, force: true });
  const minutes = (performance.now() - started) / 60_000;
  const report = handoverReport(suite, { handovers, answers, minutes, memory, asked, worker });
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  if (!wasInFront) throw new Error("the native host was not in front of the API, so the report says nothing");
  if (wasAlone !== isWorkerAlone) throw new Error("the worker did not run as it was asked to");
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv[2]);
}
