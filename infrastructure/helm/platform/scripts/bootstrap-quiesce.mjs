import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import https from "node:https";
import process from "node:process";

const serviceAccountPath = "/var/run/secrets/kubernetes.io/serviceaccount";
const kedaPausedReplicasAnnotation = "autoscaling.keda.sh/paused-replicas";
export const quiesceOwnerAnnotation = "chase-sets.com/quiesce-owner";

export function parseQuiesceOptions(argv, env = process.env) {
  const separatorIndex = argv.indexOf("--");
  const command = separatorIndex === -1 ? argv : argv.slice(separatorIndex + 1);
  const deployments = parseDeploymentList(env.CHASE_SETS_QUIESCE_DEPLOYMENTS);

  return {
    mode: env.CHASE_SETS_QUIESCE_MODE ?? "helm-hook",
    owner: env.CHASE_SETS_QUIESCE_OWNER,
    deployments,
    command,
    namespace: env.CHASE_SETS_KUBERNETES_NAMESPACE ?? null,
    timeoutMs: Number(env.CHASE_SETS_QUIESCE_TIMEOUT_SECONDS ?? "300") * 1000,
    commandTimeoutMs: Number(env.CHASE_SETS_BOOTSTRAP_COMMAND_TIMEOUT_SECONDS ?? "780") * 1000,
    pollIntervalMs: Number(env.CHASE_SETS_QUIESCE_POLL_INTERVAL_MS ?? "2000"),
    restoreOnFailure: env.CHASE_SETS_QUIESCE_RESTORE_ON_FAILURE !== "false",
    restoreOnSuccess: env.CHASE_SETS_QUIESCE_RESTORE_ON_SUCCESS === "true",
    ignoreMissingDeployments: env.CHASE_SETS_QUIESCE_IGNORE_MISSING_DEPLOYMENTS !== "false",
  };
}

export function parseDeploymentList(value) {
  return String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export async function runQuiescedBootstrap(options) {
  validateOptions(options);

  const originals = new Map();
  const kedaManagedDeployments = new Set();
  const pausedScaledObjects = new Set();

  async function resumePausedScaledObjects() {
    for (const deployment of pausedScaledObjects) {
      await options.log(`Resuming KEDA autoscaling for ${deployment}.`);
      await options.kubernetes.resumeScaledObject(deployment);
      pausedScaledObjects.delete(deployment);
    }
  }

  async function restoreDirectlyManagedDeployments() {
    for (const [deployment, replicas] of originals) {
      if (kedaManagedDeployments.has(deployment)) continue;
      await options.log(`Restoring ${deployment} to ${replicas} replicas after bootstrap.`);
      await options.kubernetes.scaleDeployment(deployment, replicas);
      await options.kubernetes.waitForReplicas(deployment, replicas, {
        timeoutMs: options.timeoutMs,
        pollIntervalMs: options.pollIntervalMs,
      });
    }
  }

  for (const deployment of options.deployments) {
    try {
      const scale = await options.kubernetes.readScale(deployment);
      originals.set(deployment, scale.specReplicas);
    } catch (error) {
      if (options.ignoreMissingDeployments && isKubernetesNotFound(error)) {
        await options.log(`Skipping missing deployment ${deployment}; first install has no workers to quiesce.`);
        continue;
      }
      throw error;
    }
  }

  try {
    for (const deployment of originals.keys()) {
      await options.log(`Quiescing ${deployment} before bootstrap.`);
      if (await options.kubernetes.pauseScaledObject(deployment, options.owner)) {
        kedaManagedDeployments.add(deployment);
        pausedScaledObjects.add(deployment);
      } else {
        await options.log(`No ScaledObject found for ${deployment}; scaling the Deployment directly.`);
      }
      await options.kubernetes.scaleDeployment(deployment, 0);
    }

    const drainDeadline = Date.now() + options.timeoutMs;
    for (const deployment of originals.keys()) {
      await options.kubernetes.waitForReplicas(deployment, 0, {
        timeoutMs: options.timeoutMs,
        pollIntervalMs: options.pollIntervalMs,
      });
    }

    // The bootstrap records a worker quiesce only for a target with no pod left, terminating pods
    // included, within the same drain budget; a missing deployment has none. A pod still exiting, or
    // a pod list that cannot be read, does not fail the bootstrap; it only withholds that record.
    const quiescedDeployments = [];
    for (const deployment of options.deployments) {
      let gone = !originals.has(deployment);
      if (!gone) {
        try {
          gone = await options.kubernetes.waitForNoPods(deployment, {
            timeoutMs: Math.max(0, drainDeadline - Date.now()),
            pollIntervalMs: options.pollIntervalMs,
          });
        } catch (error) {
          await options.log(`Could not list pods of ${deployment}: ${error.message}`);
        }
      }
      if (gone) {
        quiescedDeployments.push(deployment);
      } else {
        await options.log(
          `Pods of ${deployment} may still be running; the bootstrap will not record a worker quiesce.`,
        );
      }
    }

    const exitCode = await options.spawnCommand(options.command, {
      timeoutMs: options.commandTimeoutMs,
      log: options.log,
      env: { CHASE_SETS_QUIESCED_DEPLOYMENTS: quiescedDeployments.join(",") },
    });
    if (exitCode === 0) {
      if (options.restoreOnSuccess) {
        await restoreDirectlyManagedDeployments();
      }
      await options.log("Bootstrap completed; Helm may continue the rollout.");
      return 0;
    }

    await options.log(`Bootstrap failed with exit code ${exitCode}.`);
    if (options.restoreOnFailure) {
      await resumePausedScaledObjects();

      const directlyManagedDeployments = [...originals].filter(
        ([deployment]) => !kedaManagedDeployments.has(deployment),
      );
      for (const [deployment, replicas] of directlyManagedDeployments) {
        await options.log(`Restoring ${deployment} to ${replicas} replicas after failed bootstrap.`);
        await options.kubernetes.scaleDeployment(deployment, replicas);
      }

      for (const [deployment, replicas] of directlyManagedDeployments) {
        await options.kubernetes.waitForReplicas(deployment, replicas, {
          timeoutMs: options.timeoutMs,
          pollIntervalMs: options.pollIntervalMs,
        });
      }
    }

    return exitCode;
  } finally {
    await resumePausedScaledObjects();
  }
}

export function createKubernetesClient(options = {}) {
  const namespace = options.namespace ?? readFileSync(`${serviceAccountPath}/namespace`, "utf8").trim();
  const host = options.host ?? process.env.KUBERNETES_SERVICE_HOST;
  const port = options.port ?? process.env.KUBERNETES_SERVICE_PORT ?? "443";
  const token = options.token ?? readFileSync(`${serviceAccountPath}/token`, "utf8").trim();
  const ca = options.ca ?? readFileSync(`${serviceAccountPath}/ca.crt`);

  if (!host) {
    throw new Error("KUBERNETES_SERVICE_HOST is required for bootstrap quiesce.");
  }

  const request = options.request ?? httpsRequest;

  async function httpsRequest(method, pathname, body) {
    const payload = body == null ? null : JSON.stringify(body);
    const response = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          method,
          host,
          port,
          path: pathname,
          ca,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(payload == null
              ? {}
              : {
                  "Content-Type": "application/merge-patch+json",
                  "Content-Length": Buffer.byteLength(payload),
                }),
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            if ((res.statusCode ?? 500) >= 400) {
              const error = new Error(`Kubernetes ${method} ${pathname} failed with ${res.statusCode}: ${text}`);
              error.statusCode = res.statusCode;
              reject(error);
              return;
            }
            try {
              resolve(text ? JSON.parse(text) : {});
            } catch (error) {
              reject(error);
            }
          });
        },
      );

      req.on("error", reject);
      if (payload != null) {
        req.write(payload);
      }
      req.end();
    });

    return response;
  }

  function deploymentPath(name) {
    return `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(name)}`;
  }

  async function countPods(name, matchLabels) {
    const labelSelector = Object.entries(matchLabels ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join(",");
    if (!labelSelector) {
      throw new Error(`Deployment ${name} has no selector labels, so its pods cannot be confirmed terminated.`);
    }
    const response = await request(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods?labelSelector=${encodeURIComponent(labelSelector)}`,
    );
    if (!Array.isArray(response.items)) {
      throw new Error(`Kubernetes pod list for ${name} did not return items.`);
    }
    return response.items.filter((pod) => !isFinishedPod(pod)).length;
  }

  function scalePath(name) {
    return `${deploymentPath(name)}/scale`;
  }

  function scaledObjectPath(name) {
    return `/apis/keda.sh/v1alpha1/namespaces/${encodeURIComponent(namespace)}/scaledobjects/${encodeURIComponent(name)}`;
  }

  async function patchScaledObjectPausedReplicas(name, pausedReplicas, owner = null) {
    try {
      await request("PATCH", scaledObjectPath(name), {
        metadata: {
          annotations: {
            [kedaPausedReplicasAnnotation]: pausedReplicas,
            [quiesceOwnerAnnotation]: owner,
          },
        },
      });
      return true;
    } catch (error) {
      if (isKubernetesNotFound(error)) {
        return false;
      }
      throw error;
    }
  }

  return {
    async readScale(name) {
      const response = await request("GET", scalePath(name));
      return { specReplicas: Number(response.spec?.replicas ?? 0) };
    },
    async scaleDeployment(name, replicas) {
      await request("PATCH", scalePath(name), { spec: { replicas } });
    },
    async pauseScaledObject(name, owner) {
      return patchScaledObjectPausedReplicas(name, "0", owner);
    },
    async resumeScaledObject(name) {
      return patchScaledObjectPausedReplicas(name, null);
    },
    async waitForReplicas(name, replicas, waitOptions) {
      const deadline = Date.now() + waitOptions.timeoutMs;
      while (Date.now() <= deadline) {
        const deployment = await request("GET", deploymentPath(name));
        const status = deployment.status ?? {};
        const ready =
          replicas === 0
            ? Number(status.replicas ?? 0) === 0 && Number(status.availableReplicas ?? 0) === 0
            : Number(status.readyReplicas ?? 0) >= replicas;

        if (ready) {
          return;
        }

        await sleep(waitOptions.pollIntervalMs);
      }
      throw new Error(`Timed out waiting for ${name} to reach ${replicas} replicas.`);
    },
    // A Deployment's status stops counting a pod once it is terminating, so only a list without an
    // unfinished pod proves that every process of the deployment has exited.
    async waitForNoPods(name, waitOptions) {
      const deadline = Date.now() + waitOptions.timeoutMs;
      const deployment = await request("GET", deploymentPath(name));
      for (;;) {
        if ((await countPods(name, deployment.spec?.selector?.matchLabels)) === 0) {
          return true;
        }
        if (Date.now() >= deadline) {
          return false;
        }
        await sleep(waitOptions.pollIntervalMs);
      }
    },
  };
}

// An evicted pod stays listed until its ReplicaSet goes, many releases later. Whatever the status does not say
// counts as running.
function isFinishedPod(pod) {
  const { metadata, spec, status } = pod ?? {};
  const isOver = status?.phase === "Failed" || status?.phase === "Succeeded";
  if (!isOver || metadata?.deletionTimestamp || !Array.isArray(spec?.containers) || spec.containers.length === 0) {
    return false;
  }
  const containers = status.containerStatuses;
  if (!Array.isArray(containers) || containers.length !== spec.containers.length) {
    return false;
  }
  return [containers, status.initContainerStatuses ?? [], status.ephemeralContainerStatuses ?? []]
    .flat()
    .every((container) => Boolean(container?.state?.terminated));
}

export function spawnShellCommand(command, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-lc", command.join(" ")], {
      stdio: "inherit",
      detached: true,
      env: { ...process.env, ...options.env },
    });
    let timedOut = false;
    const killGroup = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    };
    const commandTimeout =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            void options.log?.(
              `Bootstrap command timed out after ${Math.round(options.timeoutMs / 1000)}s; terminating.`,
            );
            killGroup();
          }, options.timeoutMs)
        : null;
    child.on("error", (error) => {
      if (commandTimeout) {
        clearTimeout(commandTimeout);
      }
      reject(error);
    });
    child.on("exit", (code) => {
      if (commandTimeout) {
        clearTimeout(commandTimeout);
      }
      resolve(timedOut ? 124 : (code ?? 1));
    });
  });
}

function validateOptions(options) {
  if (!Array.isArray(options.deployments) || options.deployments.length === 0) {
    throw new Error("CHASE_SETS_QUIESCE_DEPLOYMENTS must include at least one deployment.");
  }
  if (!Array.isArray(options.command) || options.command.length === 0) {
    throw new Error("Bootstrap command is required after '--'.");
  }
  if (options.mode && options.mode !== "helm-hook") throw new Error("Unknown quiesce mode.");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isKubernetesNotFound(error) {
  return typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === 404;
}

export async function main({
  argv = process.argv,
  env = process.env,
  createClient = createKubernetesClient,
  run = runQuiescedBootstrap,
  spawn = spawnShellCommand,
  log = console.log,
  setExitCode = (code) => {
    process.exitCode = code;
  },
} = {}) {
  const parsed = parseQuiesceOptions(argv.slice(2), env);
  if (parsed.mode === "helm-hook" && !/^helm-hook:.+/.test(parsed.owner ?? "")) {
    throw new Error("Helm hook requires a helm-hook:<pod> owner.");
  }
  const exitCode = await run({
    ...parsed,
    kubernetes: createClient(parsed),
    spawnCommand: spawn,
    log: (message) => {
      log(`[bootstrap-quiesce] ${message}`);
    },
  });
  setExitCode(exitCode);
  return exitCode;
}

if (process.argv[1]?.endsWith("bootstrap-quiesce.mjs")) {
  main().catch((error) => {
    console.error(`[bootstrap-quiesce] ${error.stack ?? error.message}`);
    process.exitCode = 1;
  });
}
