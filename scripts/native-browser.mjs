import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { parse } from "yaml";

// Runs one of the required browser suites (.github/workflows/native-browser.yml) with the API's native host in front of
// the TypeScript API, and tells which routes the host left to it. The specs are those of the required job, read from its
// own step, so the two cannot drift apart.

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

/** What a line of the host's log says of a request it did not answer itself. */
export function handoverIn(line) {
  const text = stripVTControlCharacters(line);
  const field = (name) => new RegExp(`\\b${name}="?([^"\\s]+)"?`, "u").exec(text)?.[1];
  const kind = kinds.get(field("type"));
  if (!kind) return undefined;
  const [method, route, reason] = ["method", "route", "reason"].map(field);
  return method && route && reason ? { kind, method, route, reason } : undefined;
}

/** A Markdown table of the routes, by reason. Refused ones are logged each time, so they are counted. */
export function handoverTable(suite, handovers) {
  const counts = new Map();
  for (const { kind, method, route, reason } of handovers) {
    const key = [reason, route, method, kind].join("\u0000");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const title = `### Routes the native host left to the TypeScript API: ${suite}`;
  if (counts.size === 0) return `${title}\n\nNone.\n`;
  const rows = [...counts]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([key, count]) => {
      const [reason, route, method, kind] = key.split("\u0000");
      return `| ${reason} | ${method} | \`${route}\` | ${kind === "refused" ? `refused ${count}` : "relayed"} |`;
    });
  return [title, "", "| Reason | Method | Route | |", "| --- | --- | --- | --- |", ...rows, ""].join("\n");
}

async function main(suite) {
  const { run, system } = suiteCommand(readFileSync(requiredChecks, "utf8"), suite);
  const child = spawn("bash", ["-c", run], {
    env: { ...process.env, CHASE_SETS_BROWSER_E2E_SYSTEM: system },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const handovers = [];
  let wasInFront = false;
  const ended = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
  for await (const line of createInterface({ input: child.stdout })) {
    console.log(line);
    wasInFront ||= line.includes("platform-api answers through its native host:");
    const handover = handoverIn(line);
    if (handover) handovers.push(handover);
  }
  const code = await ended;
  const table = handoverTable(suite, handovers);
  console.log(table);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
  if (!wasInFront) throw new Error("the native host was not in front of the API, so the table says nothing");
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv[2]);
}
