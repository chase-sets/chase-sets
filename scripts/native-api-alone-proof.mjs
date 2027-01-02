#!/usr/bin/env node
// Shows that a preview's API runs without Node: what its pods hold, which programs run in them now, and that the
// native host refused no route of the API. The preview was deployed with `--native-api-alone true`.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const container = "platform-api-native";
const host = "/usr/local/bin/chase-sets-platform-api";

// One line for each process but the shell that asks, and the most memory the container has used. The shell needs no
// other program for it, so an image without them can be asked too.
export const question = [
  'for one in /proc/[0-9]*; do if [ "$one" = "/proc/$$" ]; then :',
  `elif [ "$one/exe" -ef ${host} ]; then echo "host"`,
  'elif read -r name 2>/dev/null < "$one/comm"; then echo "other $name"',
  'elif [ -d "$one" ]; then echo "other unread"; fi; done',
  'if read -r peak 2>/dev/null < /sys/fs/cgroup/memory.peak; then echo "peak $peak"; fi',
].join("\n");

/** What is wrong with how a pod is made or with how it has run. */
export function faultsOfPod(pod) {
  const { containers = [], initContainers = [], ephemeralContainers = [], shareProcessNamespace } = pod.spec;
  const faults = [];
  const names = [...initContainers, ...containers, ...ephemeralContainers].map(({ name }) => name);
  if (names.length !== 1 || names[0] !== container) faults.push(`it holds ${names.join(", ") || "no container"}`);
  if (shareProcessNamespace) faults.push("its containers share their processes");
  // A restarted container has lost the log that names what was refused.
  const restarts = (pod.status?.containerStatuses ?? []).reduce((sum, { restartCount = 0 }) => sum + restartCount, 0);
  if (restarts > 0) faults.push(`it was restarted ${restarts} times`);
  return faults;
}

/** Reads what `question` printed: the programs that should not be there, and the peak in bytes, if it is known. */
export function readProcesses(output) {
  const others = [...output.matchAll(/^other (.*)$/gmu)].map(([, program]) => program);
  const peak = /^peak (\d+)$/mu.exec(output)?.[1];
  return { runsHost: /^host$/mu.test(output), others, peakBytes: peak === undefined ? null : Number(peak) };
}

/**
 * What the host's log says it did not answer, as `{ method, route, reason, count }`. An address that nobody has, and a
 * path that could be read in two ways, is told apart: anybody can ask a preview for one. The log names the first of a
 * kind only.
 */
export function readRefusals(log) {
  const counts = new Map();
  for (const line of log.replaceAll(/\u001b\[[\d;]*m/gu, "").split("\n")) {
    const type = /\btype="platform-api\.native\.(relay-refused|relayed|unknown-address)"/u.exec(line)?.[1];
    if (!type) continue;
    const told = (name) => new RegExp(`\\b${name}="([^"]*)"`, "u").exec(line)?.[1] ?? "untold";
    const why = type === "relayed" ? type : told("reason");
    const isUnknown = type === "unknown-address" || (told("route") === "none" && why === "unclear-path");
    const key = JSON.stringify([isUnknown, told("method"), told("route"), why]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const found = { refused: [], unknown: [] };
  for (const [key, count] of counts) {
    const [isUnknown, method, route, reason] = JSON.parse(key);
    found[isUnknown ? "unknown" : "refused"].push({ method, route, reason, count });
  }
  return found;
}

const kubectl = (args) =>
  execFileSync("kubectl", ["--request-timeout=30s", ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });

/** Asks the cluster through `run`. Gives the lines to tell and the faults, of which there should be none. */
export function prove({ namespace, release }, run = kubectl) {
  const selector = `app.kubernetes.io/instance=${release},app.kubernetes.io/component=platform-api`;
  const all = JSON.parse(run(["get", "pods", "--namespace", namespace, "--selector", selector, "--output", "json"]));
  const pods = all.items.filter((pod) => !pod.metadata.deletionTimestamp);
  const faults = pods.length > 0 ? [] : ["there is no pod of the API"];
  const lines = [];
  for (const pod of pods) {
    const { name } = pod.metadata;
    const wrong = faultsOfPod(pod);
    if (wrong.length === 0) {
      const inside = ["--namespace", namespace, name, "--container", container];
      const { runsHost, others, peakBytes } = readProcesses(run(["exec", ...inside, "--", "sh", "-c", question]));
      if (!runsHost) wrong.push("the native host was not among its processes");
      for (const other of others) wrong.push(`it also runs ${other}`);
      const { refused, unknown } = readRefusals(run(["logs", ...inside, "--tail=-1"]));
      const told = ({ method, route, reason }) => `${method} ${route} (${reason})`;
      for (const one of refused) wrong.push(`it did not answer ${told(one)}, count ${one.count}`);
      for (const one of unknown) lines.push(`${name}: was asked for what is no route that it knows: ${told(one)}`);
      const limit = pod.spec.containers[0].resources?.limits?.memory ?? "none";
      const peak = peakBytes === null ? "not known" : `${Math.ceil(peakBytes / 2 ** 20)} MiB`;
      lines.push(`${name}: most memory ${peak}, limit ${limit}`);
      if (wrong.length === 0) lines.push(`${name}: runs the native host alone, which refused no route of the API`);
    }
    faults.push(...wrong.map((fault) => `${name}: ${fault}`));
  }
  return { lines, faults };
}

// kubectl's own output can quote what it was sent, so a failure tells its kind alone.
const kindOf = (error) =>
  error.code === "ETIMEDOUT"
    ? "timed out"
    : typeof error.status === "number"
      ? `ended with ${error.status}`
      : "gave no answer that can be read";

function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const [namespace, release] = [option("--namespace"), option("--release")];
  if (!namespace || !release) throw new Error("--namespace and --release are required.");
  let found;
  try {
    found = prove({ namespace, release });
  } catch (error) {
    found = { lines: [], faults: [`kubectl ${kindOf(error)}`] };
  }
  for (const line of found.lines) console.log(line);
  for (const fault of found.faults) console.log(`::error::${fault}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const told = [...found.faults.map((fault) => `- **${fault}**`), ...found.lines.map((line) => `- ${line}`)];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## The API without Node\n\n${told.join("\n")}\n`);
  }
  if (found.faults.length > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
