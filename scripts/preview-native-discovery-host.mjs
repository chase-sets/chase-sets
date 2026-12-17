#!/usr/bin/env node
// Fails a preview whose worker does not run both Discovery groups on a live native host.
// Current workers fail startup when the host refuses at boot; older images stayed ready
// on the TypeScript projections and reported `fallback`, which this still refuses.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/**
 * Reads the worker's /internal/workers/status payload. Returns { done: true } once
 * both groups run on a live native host, { failed: reason } on a fallback, and
 * { done: false, reason } while the host is still starting.
 */
export function assessNativeDiscoveryHost(status) {
  const category = status?.discoveryCategoryHost;
  const search = status?.discoverySearchHost;
  if (!category || !search) return { failed: "the worker reports no Discovery host status" };
  if (category.mode !== "native") return { failed: `the category host mode is ${String(category.mode)}` };
  if (category.fallback) return { failed: "the category projection fell back to TypeScript" };
  if (search.mode !== "native") return { failed: `the search host mode is ${String(search.mode)}` };
  if (search.fallback) return { failed: "the search projection fell back to TypeScript" };
  if (category.running !== true) return { done: false, reason: "the category host is not running yet" };
  // A host restarting in a loop can still be up when polled; a started preview has no reason to restart.
  if (category.restarts !== 0) return { failed: `the category host restarted ${String(category.restarts)} times` };
  return { done: true };
}

function kubectlJson(args) {
  return JSON.parse(
    execFileSync("kubectl", ["--request-timeout=15s", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    }),
  );
}

// The failure's kind and exit status only; kubectl's own output can quote the response body.
function describeFailure(error) {
  if (error.code === "ETIMEDOUT") return "timed out";
  if (typeof error.status === "number") return `kubectl exited ${error.status}`;
  return error instanceof SyntaxError ? "unreadable JSON" : "unavailable";
}

function readyWorkerPod(namespace, release) {
  const pods = kubectlJson([
    "get",
    "pods",
    "--namespace",
    namespace,
    "--selector",
    `app.kubernetes.io/instance=${release},app.kubernetes.io/component=platform-worker`,
    "--output",
    "json",
  ]).items;
  return pods.find(
    (pod) =>
      !pod.metadata.deletionTimestamp &&
      pod.status?.conditions?.some((condition) => condition.type === "Ready" && condition.status === "True"),
  );
}

async function main(argv) {
  const option = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const namespace = option("--namespace");
  const release = option("--release");
  const port = Number(option("--port") ?? 8080);
  const attempts = Number(option("--attempts") ?? 36);
  const delayMs = Number(option("--delay-ms") ?? 5000);
  if (!namespace || !release) throw new Error("--namespace and --release are required.");
  let last = "no ready worker pod";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let pod;
    try {
      const ready = readyWorkerPod(namespace, release);
      if (!ready) last = "no ready worker pod";
      // A restarted worker container also restarts the host's own counter.
      const restarts = (ready?.status?.containerStatuses ?? []).reduce(
        (sum, item) => sum + (item.restartCount ?? 0),
        0,
      );
      if (restarts > 0)
        throw Object.assign(new Error(`${ready.metadata.name}: the worker restarted ${restarts} times`), {
          verdict: true,
        });
      pod = ready?.metadata.name;
    } catch (error) {
      if (error.verdict) throw error;
      last = `worker pod lookup ${describeFailure(error)}`;
    }
    if (pod) {
      let status;
      try {
        status = kubectlJson([
          "get",
          "--raw",
          `/api/v1/namespaces/${namespace}/pods/${pod}:${port}/proxy/internal/workers/status`,
        ]);
      } catch (error) {
        last = `${pod}: worker status ${describeFailure(error)}`;
      }
      if (status) {
        const verdict = assessNativeDiscoveryHost(status);
        if (verdict.failed) throw new Error(`${pod}: ${verdict.failed}`);
        if (verdict.done) {
          console.log(`${pod}: the Discovery category and search projections run on the native host.`);
          return;
        }
        last = `${pod}: ${verdict.reason}`;
      }
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`The native Discovery host did not start: ${last}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
