#!/usr/bin/env node
// Fails a release whose new worker leaves standing a projection group that only the native host can run.
// Such a worker stays ready and runs everything else, so only its status shows it. A login that may not read that
// status gets a warning: the release then goes on unchecked.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { doksStandaloneNativeProjectionGroups } from "./render-platform-helm-values.mjs";

const DISCOVERY_HOSTS = { category: "discoveryCategoryHost", search: "discoverySearchHost" };

/** Discovery's category and search groups, and the shared groups without TypeScript handlers. */
export const nativeOnlyGroups = [...Object.keys(DISCOVERY_HOSTS), ...doksStandaloneNativeProjectionGroups];

/**
 * Judges the /internal/workers/status of the release's new worker pods. A group is served once the host of one of
 * them has applied a pass of it or is at its rebuild, however long that takes. Returns the groups that are not
 * served yet, and of those the ones that no pod will serve.
 */
export function assessNativeOnlyGroups(statuses, groups = nativeOnlyGroups) {
  const told = (status, group) =>
    Object.hasOwn(DISCOVERY_HOSTS, group) ? status?.[DISCOVERY_HOSTS[group]] : status?.nativeProjectionGroups?.[group];
  const waiting = groups.filter(
    (group) =>
      !statuses.some((status) => {
        const { mode, confirmed } = told(status, group) ?? {};
        return mode === "native" && confirmed === true;
      }),
  );
  const standing = waiting.filter(
    (group) => statuses.length > 0 && statuses.every((status) => told(status, group)?.mode !== "native"),
  );
  return { waiting, standing };
}

/** The names of the release's own worker pods that are ready. Pods of the release before it do not count. */
export function newWorkerPods(pods, digest) {
  return pods
    .filter(
      (pod) =>
        !pod.metadata.deletionTimestamp &&
        pod.spec.containers.some((container) => container.image.endsWith(`@${digest}`)) &&
        pod.status?.conditions?.some((condition) => condition.type === "Ready" && condition.status === "True"),
    )
    .map((pod) => pod.metadata.name);
}

/** Resolves once every group is served; throws with the names of those that are not. */
export async function checkNativeOnlyGroups({ readPods, readStatus, digest, budgetMs, delayMs, now, sleep, groups }) {
  const deadline = now() + budgetMs;
  for (;;) {
    let last;
    try {
      const pods = newWorkerPods(readPods(), digest);
      last = "no new worker pod is ready";
      if (pods.length > 0) {
        const { waiting, standing } = assessNativeOnlyGroups(pods.map(readStatus), groups);
        if (waiting.length === 0) return pods;
        if (standing.length > 0)
          throw Object.assign(new Error(`The native host refused ${standing.join(", ")} at start.`), { verdict: true });
        last = `no pass of ${waiting.join(", ")} yet`;
      }
    } catch (error) {
      if (error.verdict) throw error;
      last = `the worker's status could not be read (${describeFailure(error)})`;
    }
    if (now() + delayMs > deadline)
      throw new Error(`Within ${Math.round(budgetMs / 1000)} s the new worker reported: ${last}.`);
    await sleep(delayMs);
  }
}

/**
 * Whether the cluster lets this login read a pod through the API server. Only its own "no" counts as one: if the
 * question fails, the check goes on and tells what it finds. `ask` runs kubectl and returns what it printed.
 */
export function mayReadStatus(ask, namespace) {
  let answer;
  try {
    answer = ask(["auth", "can-i", "get", "pods", "--subresource=proxy", "--namespace", namespace]);
  } catch (error) {
    // kubectl exits 1 with its "no".
    answer = error.stdout;
  }
  return !/^no\b/u.test(String(answer ?? "").trim());
}

// The failure's kind and exit status only; kubectl's own output can quote the response body.
function describeFailure(error) {
  if (error.code === "ETIMEDOUT") return "timed out";
  if (typeof error.status === "number") return `kubectl exited ${error.status}`;
  return error instanceof SyntaxError ? "unreadable JSON" : "unavailable";
}

function kubectl(args) {
  return execFileSync("kubectl", ["--request-timeout=30s", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 45_000,
    // The status lists every runner and lease, which is several megabytes.
    maxBuffer: 64 * 1024 * 1024,
  });
}

const kubectlJson = (args) => JSON.parse(kubectl(args));

async function main(argv) {
  const option = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const [namespace, release, digest] = ["--namespace", "--release", "--image-digest"].map(option);
  if (!namespace || !release || !/^sha256:[0-9a-f]{64}$/u.test(digest ?? ""))
    throw new Error("--namespace, --release and --image-digest are required.");
  if (!mayReadStatus(kubectl, namespace)) {
    console.log(
      `::warning::Not checked whether the native host runs ${nativeOnlyGroups.join(", ")}: this login may not get pods/proxy in ${namespace}.`,
    );
    return;
  }
  const selector = `app.kubernetes.io/instance=${release},app.kubernetes.io/component=platform-worker`;
  const pods = await checkNativeOnlyGroups({
    readPods: () => kubectlJson(["get", "pods", "-n", namespace, "--selector", selector, "-o", "json"]).items,
    readStatus: (pod) =>
      kubectlJson(["get", "--raw", `/api/v1/namespaces/${namespace}/pods/${pod}:8080/proxy/internal/workers/status`]),
    digest,
    budgetMs: Number(option("--budget-ms") ?? 300_000),
    delayMs: 10_000,
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    groups: nativeOnlyGroups,
  });
  console.log(`${pods.join(", ")}: the native host runs ${nativeOnlyGroups.join(", ")}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
