#!/usr/bin/env node
// Fails a Compose boot smoke whose worker fell back to the TypeScript Discovery projections.
// A host that refuses at boot leaves the worker live, so only its status shows it.
import { pathToFileURL } from "node:url";
import { assessNativeDiscoveryHost } from "./preview-native-discovery-host.mjs";

/** Polls the worker's /internal/workers/status until both groups run on a live native host. */
export async function verifyComposeNativeDiscoveryHost({
  statusUrl,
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
      const verdict = assessNativeDiscoveryHost(status);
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
  verifyComposeNativeDiscoveryHost({ statusUrl }).then(
    () => console.log("The Compose worker runs the Discovery category and search projections on the native host."),
    (error) => {
      console.error(`::error::${error.message}`);
      process.exit(1);
    },
  );
}
