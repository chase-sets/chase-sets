#!/usr/bin/env node
// Fails a Compose boot smoke whose worker fell back to the TypeScript Discovery projections.
// A host that refuses at boot leaves the worker live, so only its status shows it.
import { pathToFileURL } from "node:url";
import { buildComposeSmokeValues } from "./platform-compose-smoke.mjs";
import { assessNativeOnlyGroups } from "./native-only-groups-check.mjs";
import { assessNativeDiscoveryHost } from "./preview-native-discovery-host.mjs";

/** The projection groups that the Compose worker without Node is told to run. */
export const composeWorkerGroups = () =>
  buildComposeSmokeValues({ worker: "native" })
    .components["platform-worker"].env.find(({ name }) => name === "WORKER_NATIVE_PROJECTION_GROUPS")
    .value.split(",");

/** The worker without Node has nothing to fall back to: each group it was given has to have had a turn. */
export function assessWorkerWithoutNode(status, given = composeWorkerGroups()) {
  const host = assessNativeDiscoveryHost(status);
  if (!host.done) return host;
  if (status.runtime !== "native") return { failed: "the worker runs on Node" };
  const groups = ["category", "search", ...given];
  const { waiting } = assessNativeOnlyGroups([status], groups);
  if (waiting.length === 0) return { done: true };
  return {
    done: false,
    reason: `${waiting.length} of ${groups.length} groups had no turn yet, first ${waiting.slice(0, 5).join(", ")}`,
  };
}

/** Polls the worker's /internal/workers/status until `assess` finds what it looks for. */
export async function verifyComposeNativeDiscoveryHost({
  statusUrl,
  assess = assessNativeDiscoveryHost,
  attempts = 36,
  delayMs = 5000,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let last = "no worker status";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let status;
    try {
      const response = await fetchImpl(statusUrl, { signal: AbortSignal.timeout(15_000) });
      // The status and kind only; the body is not echoed.
      if (response.ok) status = await response.json();
      else last = `worker status ${response.status}`;
    } catch (error) {
      last = `worker status ${error instanceof SyntaxError ? "unreadable JSON" : "unavailable"}`;
    }
    if (status) {
      const verdict = assess(status);
      if (verdict.failed) throw new Error(verdict.failed);
      if (verdict.done) return;
      last = verdict.reason;
    }
    if (attempt < attempts) await sleep(delayMs);
  }
  throw new Error(`The native Discovery host did not start: ${last}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const argv = process.argv.slice(2);
  const option = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const statusUrl = option("--status-url") ?? "http://localhost:18191/internal/workers/status";
  const isWithoutNode = option("--worker") === "native";
  // Each of some two hundred groups takes its first turn.
  const patience = isWithoutNode ? { assess: assessWorkerWithoutNode, attempts: 120 } : {};
  verifyComposeNativeDiscoveryHost({ statusUrl, ...patience }).then(
    () =>
      console.log(
        isWithoutNode
          ? "The Compose worker runs without Node, and each projection group had its turn."
          : "The Compose worker runs the Discovery category and search projections on the native host.",
      ),
    (error) => {
      console.error(`::error::${error.message}`);
      process.exit(1);
    },
  );
}
